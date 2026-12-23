//! Splits a `multipart/form-data` body into its parts as it arrives.
//! Nothing but a part's headers and the few bytes that could be the start
//! of a boundary is kept. The same steps as Node's splitter
//! (`packages/core/src/http/multipart.js`).
use std::sync::LazyLock;

use regex::Regex;

const MAX_PART_HEADERS: usize = 16 * 1024;
const MAX_PARTS: usize = 1000;

#[derive(Debug, PartialEq)]
pub(crate) struct InvalidFormData;

#[derive(Debug, PartialEq)]
pub(crate) struct Part {
    pub name: String,
    pub filename: Option<String>,
    pub content_type: String,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Event {
    Part(Part),
    Data(Vec<u8>),
    End,
}

#[derive(Debug, PartialEq, Clone, Copy)]
enum State {
    Preamble,
    Boundary,
    Headers,
    Data,
    Done,
}

/// The boundary of a `multipart/form-data` content type: `None` for any
/// other type, empty when it is missing.
pub(crate) fn boundary(content_type: &str) -> Option<String> {
    static BOUNDARY: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i);\s*boundary\s*=\s*(?:"([^"]*)"|([^;\s]*))"#).expect("a valid pattern"));
    let kind = content_type.split(';').next().unwrap_or_default();
    if !kind.trim().eq_ignore_ascii_case("multipart/form-data") {
        return None;
    }
    let found = BOUNDARY
        .captures(content_type)
        .and_then(|c| c.get(1).or_else(|| c.get(2)))
        .map(|m| m.as_str())
        .filter(|b| b.len() <= 70)
        .unwrap_or_default();
    Some(found.into())
}

// The name and filename of a Content-Disposition header. Browsers write a
// quote in a name as %22 (kept as sent), curl as \".
fn disposition(value: &str) -> (Option<String>, Option<String>) {
    static PARAM: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#";\s*([^\s=;]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]*))"#).expect("a valid pattern")
    });
    static ESCAPED: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"\\([()<>@,;:\\"/\[\]?=])"#).expect("a valid pattern"));
    let (mut name, mut filename) = (None, None);
    let kind = value.split(';').next().unwrap_or_default();
    if !kind.trim().eq_ignore_ascii_case("form-data") {
        return (name, filename);
    }
    for param in PARAM.captures_iter(value) {
        let slot = match param[1].to_ascii_lowercase().as_str() {
            "name" => &mut name,
            "filename" => &mut filename,
            _ => continue,
        };
        slot.get_or_insert_with(|| match param.get(2) {
            Some(quoted) => ESCAPED.replace_all(quoted.as_str(), "$1").into_owned(),
            None => param[3].to_owned(),
        });
    }
    (name, filename)
}

fn headers(bytes: &[u8]) -> Result<Part, InvalidFormData> {
    let (mut content_type, mut disposed) = (String::new(), (None, None));
    for line in String::from_utf8_lossy(bytes).split("\r\n") {
        let (key, value) = line.split_once(':').ok_or(InvalidFormData)?;
        match key.trim().to_ascii_lowercase().as_str() {
            "" => return Err(InvalidFormData),
            "content-type" => content_type = value.trim().into(),
            "content-disposition" => disposed = disposition(value.trim()),
            _ => {}
        }
    }
    Ok(Part {
        name: disposed.0.ok_or(InvalidFormData)?,
        filename: disposed.1,
        content_type,
    })
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    // The first byte is rare in binary data: look for it first.
    let mut from = 0;
    while let Some(at) = haystack[from..].iter().position(|b| *b == needle[0]) {
        let at = from + at;
        if haystack[at..].starts_with(needle) {
            return Some(at);
        }
        from = at + 1;
    }
    None
}

pub(crate) struct Splitter {
    delimiter: Vec<u8>,
    buffer: Vec<u8>,
    state: State,
    parts: usize,
}

impl Splitter {
    pub fn new(boundary: &str) -> Result<Self, InvalidFormData> {
        if boundary.is_empty() {
            return Err(InvalidFormData);
        }
        Ok(Self {
            delimiter: format!("\r\n--{boundary}").into_bytes(),
            // The first boundary has no line break before it.
            buffer: b"\r\n".to_vec(),
            state: State::Preamble,
            parts: 0,
        })
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<Event>, InvalidFormData> {
        let mut events = Vec::new();
        self.buffer.extend_from_slice(chunk);
        loop {
            match self.state {
                State::Done => {
                    self.buffer.clear();
                    return Ok(events);
                }
                State::Preamble | State::Data => {
                    let found = find(&self.buffer, &self.delimiter);
                    let keep = found.unwrap_or((self.buffer.len() + 1).saturating_sub(self.delimiter.len()));
                    let data: Vec<u8> = self.buffer.drain(..keep).collect();
                    if self.state == State::Data && !data.is_empty() {
                        events.push(Event::Data(data));
                    }
                    if found.is_none() {
                        return Ok(events);
                    }
                    self.buffer.drain(..self.delimiter.len());
                    if self.state == State::Data {
                        events.push(Event::End);
                    }
                    self.state = State::Boundary;
                }
                State::Boundary => {
                    // Spaces may follow a boundary, then the end of its
                    // line, or "--" after the last one.
                    if self.buffer.len() < 2 {
                        return Ok(events);
                    }
                    if self.buffer.starts_with(b"--") {
                        self.state = State::Done;
                        continue;
                    }
                    let spaces = self.buffer.iter().take_while(|b| matches!(b, b' ' | b'\t')).count();
                    if spaces > MAX_PART_HEADERS {
                        return Err(InvalidFormData);
                    }
                    if self.buffer.len() < spaces + 2 {
                        return Ok(events);
                    }
                    if !self.buffer[spaces..].starts_with(b"\r\n") {
                        return Err(InvalidFormData);
                    }
                    self.buffer.drain(..spaces + 2);
                    self.state = State::Headers;
                }
                State::Headers => {
                    let found = find(&self.buffer, b"\r\n\r\n");
                    if found.unwrap_or(self.buffer.len()) > MAX_PART_HEADERS {
                        return Err(InvalidFormData);
                    }
                    let Some(end) = found else {
                        return Ok(events);
                    };
                    self.parts += 1;
                    if self.parts > MAX_PARTS {
                        return Err(InvalidFormData);
                    }
                    events.push(Event::Part(headers(&self.buffer[..end])?));
                    self.buffer.drain(..end + 4);
                    self.state = State::Data;
                }
            }
        }
    }

    /// Whether the last boundary has come.
    pub fn finish(&self) -> Result<(), InvalidFormData> {
        if self.state == State::Done {
            Ok(())
        } else {
            Err(InvalidFormData)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn split(body: &[u8], size: usize) -> Result<Vec<(Part, String, bool)>, InvalidFormData> {
        let mut splitter = Splitter::new("b1")?;
        let mut parts: Vec<(Part, String, bool)> = Vec::new();
        for chunk in body.chunks(size) {
            for event in splitter.push(chunk)? {
                match event {
                    Event::Part(part) => parts.push((part, String::new(), false)),
                    Event::Data(data) => parts.last_mut().unwrap().1 += &String::from_utf8(data).unwrap(),
                    Event::End => parts.last_mut().unwrap().2 = true,
                }
            }
        }
        splitter.finish().map(|()| parts)
    }

    #[test]
    fn the_same_parts_whatever_the_chunks_are() {
        let body = b"ignored\r\n--b1\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\nHi\r\n--b\r\n--not\r\n--b1  \r\ncontent-disposition: form-data; name=\"f\"; filename=\"a\\\"b.txt\"\r\nContent-Type: text/plain\r\n\r\n\r\n--b1--\r\nafter";
        let part = |name: &str, filename: Option<&str>, content_type: &str| Part {
            name: name.into(),
            filename: filename.map(Into::into),
            content_type: content_type.into(),
        };
        let expected = vec![
            (part("title", None, ""), "Hi\r\n--b\r\n--not".to_owned(), true),
            (part("f", Some("a\"b.txt"), "text/plain"), String::new(), true),
        ];
        for size in [1, 2, 3, 7, 50, 1000] {
            assert_eq!(split(body, size).as_ref(), Ok(&expected), "chunks of {size}");
        }
        assert_eq!(split(&body[..120], 50), Err(InvalidFormData));
        assert_eq!(split(b"--b1\r\nX: y\r\n\r\nz\r\n--b1--", 50), Err(InvalidFormData));
    }

    #[test]
    fn boundaries() {
        assert_eq!(boundary("application/json"), None);
        assert_eq!(boundary("multipart/form-data"), Some(String::new()));
        assert_eq!(
            boundary("Multipart/Form-Data; charset=x; boundary=\"a b\""),
            Some("a b".into())
        );
    }
}
