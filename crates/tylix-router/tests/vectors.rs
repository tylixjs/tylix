//! Every answer in contract/router/vectors.json, from the Rust matcher.

#[path = "../examples/router_conformance.rs"]
#[allow(dead_code)]
mod conformance;

use serde_json::Value;

fn expected(vectors: &Value) -> Value {
    let list = |key: &str| vectors[key].as_array().cloned().unwrap_or_default();
    let cases = |group: &Value| {
        Value::Array(
            group["cases"]
                .as_array()
                .unwrap()
                .iter()
                .map(|c| c["expect"].clone())
                .collect(),
        )
    };
    serde_json::json!({
        "matching": list("matching").iter().map(cases).collect::<Vec<_>>(),
        "building": list("building").iter().map(|c| c["expect"].clone()).collect::<Vec<_>>(),
        "location": list("location").iter().map(|c| c["expect"].clone()).collect::<Vec<_>>(),
        "pages": list("pages").iter().map(|c| serde_json::json!({ "route": c["route"], "id": c["id"] })).collect::<Vec<_>>(),
        "ranking": list("ranking").iter().map(|c| c["ranked"].clone()).collect::<Vec<_>>(),
        "validation": list("validation").iter().map(|c| c["expect"].clone()).collect::<Vec<_>>(),
        "redirects": list("redirects").iter().map(cases).collect::<Vec<_>>(),
        "rules": list("rules").iter().map(cases).collect::<Vec<_>>(),
        "locales": list("locales").iter().map(cases).collect::<Vec<_>>(),
    })
}

#[test]
fn gives_every_contract_answer() {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../contract/router/vectors.json");
    let vectors: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    let got = conformance::answers(&vectors);
    let want = expected(&vectors);
    let mut failures = Vec::new();
    for (module, cases) in want.as_object().unwrap() {
        for (i, w) in cases.as_array().unwrap().iter().enumerate() {
            let g = &got[module][i];
            if g != w {
                failures.push(format!("{module}[{i}]\n    got  {g}\n    want {w}"));
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} disagreement(s):\n  {}",
        failures.len(),
        failures.join("\n  ")
    );
}
