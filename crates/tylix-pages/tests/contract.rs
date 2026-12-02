//! The page contract: contract/pages/props.json, generated from
//! `@tylix/compiler` by scripts/page-vectors.mjs. The props a server writes
//! into a page's slot must be the compiler's, byte for byte.

use serde_json::Value;
use tylix_pages::{PROPS_SLOT, Props, serialize_props};

fn vectors() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../contract/pages/props.json");
    let text = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("reading {path}: {e}"));
    serde_json::from_str(&text).expect("props.json is JSON")
}

#[test]
fn slot_marker() {
    assert_eq!(vectors()["slot"], PROPS_SLOT);
}

#[test]
fn props_serialize_like_the_compiler() {
    let vectors = vectors();
    let cases = vectors["cases"].as_array().expect("cases");
    assert!(cases.len() >= 10);
    for case in cases {
        let props: Props = serde_json::from_value(case["props"].clone()).expect("props object");
        assert_eq!(
            serialize_props(&props),
            case["serialized"].as_str().unwrap(),
            "{}",
            case["name"]
        );
    }
}
