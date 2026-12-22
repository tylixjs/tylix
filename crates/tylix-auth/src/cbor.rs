//! The CBOR that WebAuthn uses (CTAP2's canonical form): definite lengths,
//! no tags, no floats. Anything else is `None`. As `core/cbor.js`.

const MAX_DEPTH: usize = 6;

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Cbor {
    Int(i64),
    Bytes(Vec<u8>),
    Text(String),
    List(Vec<Cbor>),
    Map(Vec<(Cbor, Cbor)>),
    Bool(bool),
    Null,
}

impl Cbor {
    fn get(&self, key: &Cbor) -> Option<&Cbor> {
        match self {
            Cbor::Map(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub(crate) fn text(&self, key: &str) -> Option<&Cbor> {
        self.get(&Cbor::Text(key.into()))
    }

    pub(crate) fn int_at(&self, key: i64) -> Option<i64> {
        match self.get(&Cbor::Int(key)) {
            Some(Cbor::Int(n)) => Some(*n),
            _ => None,
        }
    }

    pub(crate) fn bytes_at(&self, key: i64) -> Option<&[u8]> {
        match self.get(&Cbor::Int(key)) {
            Some(Cbor::Bytes(b)) => Some(b),
            _ => None,
        }
    }
}

/// Decodes the one item at `offset`, and says where it ends.
pub(crate) fn decode(bytes: &[u8], offset: usize) -> Option<(Cbor, usize)> {
    item(bytes, offset, 0)
}

fn item(bytes: &[u8], mut offset: usize, depth: usize) -> Option<(Cbor, usize)> {
    if depth > MAX_DEPTH {
        return None;
    }
    let first = *bytes.get(offset)?;
    offset += 1;
    let (major, info) = (first >> 5, first & 31);
    let mut length = usize::from(info);
    if info >= 24 {
        let size = match info {
            24 => 1,
            25 => 2,
            26 => 4,
            _ => return None,
        };
        length = bytes
            .get(offset..offset + size)?
            .iter()
            .fold(0, |n, b| (n << 8) | usize::from(*b));
        offset += size;
    }
    Some(match major {
        0 => (Cbor::Int(length as i64), offset),
        1 => (Cbor::Int(-1 - length as i64), offset),
        2 | 3 => {
            let end = offset.checked_add(length)?;
            let data = bytes.get(offset..end)?.to_vec();
            let value = if major == 2 {
                Cbor::Bytes(data)
            } else {
                Cbor::Text(String::from_utf8(data).ok()?)
            };
            (value, end)
        }
        4 => {
            // Not with_capacity: the length is the sender's word.
            let mut list = Vec::new();
            for _ in 0..length {
                let (value, end) = item(bytes, offset, depth + 1)?;
                list.push(value);
                offset = end;
            }
            (Cbor::List(list), offset)
        }
        5 => {
            let mut entries: Vec<(Cbor, Cbor)> = Vec::new();
            for _ in 0..length {
                let (key, end) = item(bytes, offset, depth + 1)?;
                if !matches!(key, Cbor::Int(_) | Cbor::Text(_)) || entries.iter().any(|(k, _)| *k == key) {
                    return None;
                }
                let (value, end) = item(bytes, end, depth + 1)?;
                entries.push((key, value));
                offset = end;
            }
            (Cbor::Map(entries), offset)
        }
        7 => match info {
            20 => (Cbor::Bool(false), offset),
            21 => (Cbor::Bool(true), offset),
            22 => (Cbor::Null, offset),
            _ => return None,
        },
        _ => return None,
    })
}
