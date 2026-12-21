use serde_json::{Map, Value};

/// The text at each page's props slot (`manifest.slot`).
pub const PROPS_SLOT: &str = "/*__TYLIX_PROPS__*/{}";

/// A page's props, in order (route params in route order; error pages'
/// `status, code, title, message, requestId, path`).
pub type Props = Map<String, Value>;

/// The props as they go into the slot: `JSON.stringify(props)`, then every
/// `<` becomes `\u003c`. The slot sits in a `<script type="application/json">`
/// element, so no prop can end it or open a comment there. Checked against
/// `contract/pages/props.json`.
pub fn serialize_props(props: &Props) -> String {
    let json = serde_json::to_string(props).unwrap_or_else(|_| "{}".to_string());
    if json.contains('<') {
        json.replace('<', "\\u003c")
    } else {
        json
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_every_less_than() {
        let mut props = Props::new();
        props.insert("a".into(), Value::String("</ScRiPt><!-- -->".into()));
        assert_eq!(serialize_props(&props), r#"{"a":"\u003c/ScRiPt>\u003c!-- -->"}"#);
    }
}
