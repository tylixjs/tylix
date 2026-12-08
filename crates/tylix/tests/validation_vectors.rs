//! `contract/validation/vectors.json`: every schema and input there, checked
//! with this crate's `validate`, must give what `@tylix/shared/validation`
//! gave (the data, or the same message per field). Written by
//! `node scripts/validation-vectors.mjs`.

use serde_json::{Map, Value, json};
use tylix::validate::{Check, Rule, validate};

fn rule(spec: &Value) -> Check {
    let name = spec["rule"].as_str().expect("rule name");
    let arg = &spec["arg"];
    let number = || arg.as_f64().expect("a number argument");
    let rule = match name {
        "required" => Rule::Required,
        "nullable" => Rule::Nullable,
        "isString" => Rule::IsString,
        "isBoolean" => Rule::IsBoolean,
        "isInteger" => Rule::IsInteger,
        "isNumber" => Rule::IsNumber,
        "isArray" => Rule::IsArray,
        "isEmail" => Rule::IsEmail,
        "isUrl" => Rule::IsUrl,
        "isDate" => Rule::IsDate,
        "minLength" => Rule::MinLength(number()),
        "maxLength" => Rule::MaxLength(number()),
        "min" => Rule::Min(number()),
        "max" => Rule::Max(number()),
        "oneOf" => Rule::OneOf(arg.as_array().expect("a list").clone()),
        "matches" => Rule::Matches(regex::Regex::new(arg.as_str().expect("a pattern")).expect("pattern")),
        "confirmed" => Rule::Confirmed(arg.as_str().map(str::to_string)),
        other => panic!("unknown rule {other}"),
    };
    Check {
        rule,
        message: spec.get("message").and_then(Value::as_str).map(str::to_string),
    }
}

#[test]
fn every_vector_matches_shared_validation() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../contract/validation/vectors.json");
    let file: Value = serde_json::from_str(&std::fs::read_to_string(path).expect("vectors.json")).expect("json");
    let cases = file["cases"].as_array().expect("cases");
    let mut failures = Vec::new();
    for case in cases {
        let fields: Vec<(String, Vec<Check>)> = case["schema"]
            .as_object()
            .expect("schema")
            .iter()
            .map(|(field, specs)| {
                (
                    field.clone(),
                    specs.as_array().expect("rules").iter().map(rule).collect(),
                )
            })
            .collect();
        let schema: Vec<(&str, Vec<Check>)> = fields.iter().map(|(f, c)| (f.as_str(), c.clone())).collect();
        let got = match validate(&case["input"], &schema) {
            Ok(data) => json!({ "data": data }),
            Err(errors) => json!({ "errors": Value::Object(errors) }),
        };
        let want = match case.get("data") {
            Some(data) => json!({ "data": data }),
            None => json!({ "errors": case.get("errors").cloned().unwrap_or(Value::Object(Map::new())) }),
        };
        if got != want {
            failures.push(format!(
                "schema {} input {}\n    got  {got}\n    want {want}",
                case["schema"], case["input"]
            ));
        }
    }
    assert!(
        failures.is_empty(),
        "{} of {} cases differ from @tylix/shared/validation:\n  {}",
        failures.len(),
        cases.len(),
        failures.join("\n  ")
    );
}
