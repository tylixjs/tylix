use serde_json::{Map, Value};

/// The text at each page's props slot (`manifest.slot`).
pub const PROPS_SLOT: &str = "/*__TYLIX_PROPS__*/{}";

/// A page's props, in order (route params in route order; error pages'
/// `status, code, title, message, requestId, path`).
pub type Props = Map<String, Value>;

/// The props as they go into the slot: `JSON.stringify(props)`, then every
/// `</script` (any case) becomes `<\/script` and every `<!--` becomes
/// `<\!--`, so a prop can't end the inline script. Checked against
/// `contract/pages/props.json`.
pub fn serialize_props(props: &Props) -> String {
    let json = serde_json::to_string(props).unwrap_or_else(|_| "{}".to_string());
    escape_inline_script(&json)
}

fn escape_inline_script(code: &str) -> String {
    let bytes = code.as_bytes();
    let mut out = String::with_capacity(code.len());
    let mut last = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            let rest = &bytes[i + 1..];
            if rest.len() >= 7 && rest[0] == b'/' && rest[1..7].eq_ignore_ascii_case(b"script") {
                out.push_str(&code[last..i]);
                out.push_str("<\\/");
                last = i + 2; // keep "script" in its own case
                i += 8;
                continue;
            }
            if rest.starts_with(b"!--") {
                out.push_str(&code[last..i]);
                out.push_str("<\\!--");
                last = i + 4;
                i += 4;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&code[last..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_script_ends_and_comments() {
        let mut props = Props::new();
        props.insert("a".into(), Value::String("</ScRiPt><!-- -->".into()));
        assert_eq!(serialize_props(&props), r#"{"a":"<\/ScRiPt><\!-- -->"}"#);
    }
}
