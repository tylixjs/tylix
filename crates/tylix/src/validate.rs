//! Request validation, as `@tylix/shared/validation` does it: the same
//! rules, the same messages, the same `422 { "errors": { field: [message] } }`
//! answer, so a form shows the same errors whichever backend checks it.
//!
//! ```ignore
//! #[derive(Deserialize, Validate, Api)]
//! pub struct NewPost {
//!     #[validate(max_length = 255, message = "Give the post a title.")]
//!     pub title: String,                 // required: it isn't an Option
//!     #[validate(one_of("draft", "published"))]
//!     pub status: Option<String>,        // optional
//!     #[validate(email)]
//!     pub contact: Option<String>,
//! }
//!
//! async fn store(ctx: Ctx, Valid(input): Valid<NewPost>) -> Result<Json<Post>, Error> { ... }
//! ```
//!
//! A field that isn't an `Option` (and has no `#[serde(default)]`) is
//! required, and its type adds a type rule (`String`: a string, integers:
//! a whole number, ...), so a body that passes always deserializes. Only
//! declared fields reach the handler: anything else the client sends is
//! dropped.

use std::sync::LazyLock;

use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::response::{IntoResponse, Response};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use tylix_http::{Error, JsonBody};

/// One rule. Each takes an optional custom message.
#[derive(Debug, Clone)]
pub enum Rule {
    Required,
    Nullable,
    IsString,
    IsBoolean,
    IsInteger,
    IsNumber,
    IsArray,
    IsEmail,
    IsUrl,
    IsDate,
    MinLength(f64),
    MaxLength(f64),
    Min(f64),
    Max(f64),
    OneOf(Vec<Value>),
    Matches(regex::Regex),
    /// Equal to another field (default `<field>_confirmation`).
    Confirmed(Option<String>),
}

/// A rule with its message.
#[derive(Debug, Clone)]
pub struct Check {
    pub rule: Rule,
    pub message: Option<String>,
}

impl From<Rule> for Check {
    fn from(rule: Rule) -> Self {
        Check { rule, message: None }
    }
}

/// A literal in `#[validate(one_of(...))]`.
#[doc(hidden)]
pub enum JsonLit {
    Str(&'static str),
    Num(f64),
    Bool(bool),
}

#[doc(hidden)]
pub fn json_value(lit: JsonLit) -> Value {
    match lit {
        JsonLit::Str(s) => Value::from(s),
        JsonLit::Num(n) if n.fract() == 0.0 && n.abs() < 9e15 => Value::from(n as i64),
        JsonLit::Num(n) => json!(n),
        JsonLit::Bool(b) => Value::from(b),
    }
}

/// A compiled `#[validate(matches = "...")]` pattern (compiled once).
#[doc(hidden)]
pub fn pattern(source: &'static str) -> regex::Regex {
    static CACHE: LazyLock<std::sync::Mutex<std::collections::HashMap<&'static str, regex::Regex>>> =
        LazyLock::new(Default::default);
    let mut cache = CACHE.lock().expect("pattern cache");
    cache
        .entry(source)
        .or_insert_with(|| regex::Regex::new(source).unwrap_or_else(|e| panic!("#[validate(matches)]: {e}")))
        .clone()
}

/// A type whose JSON form can be checked (`#[derive(Validate)]`).
pub trait Validate {
    /// The rules per field (dotted paths for nested fields), in order.
    fn rules() -> Vec<(&'static str, Vec<Check>)>;
}

// String(n) for a JavaScript number.
fn num(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{}", n as i64)
    } else {
        n.to_string()
    }
}

fn missing(v: Option<&Value>) -> bool {
    matches!(v, None | Some(Value::Null))
}

fn length_of(v: Option<&Value>) -> Option<usize> {
    match v {
        Some(Value::String(s)) => Some(s.encode_utf16().count()),
        Some(Value::Array(a)) => Some(a.len()),
        _ => None,
    }
}

static EMAIL: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").expect("email"));
// The shared rule's pattern, with each part captured: hour, minute,
// second, fraction, offset hour and minute.
static ISO_DATE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"^\d{4}-\d{2}-\d{2}(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(?:Z|[+-](\d{2}):?(\d{2}))?)?$")
        .expect("date")
});

// What the shared rule accepts: its pattern, a day that exists in the
// calendar, and a time and offset Date.parse takes (hours 0-23 or exactly
// 24:00, minutes and seconds 0-59, offsets up to 23:59).
fn valid_date(s: &str) -> bool {
    let Some(parts) = ISO_DATE.captures(s) else {
        return false;
    };
    let (y, m, d) = (&s[0..4], &s[5..7], &s[8..10]);
    let (Ok(y), Ok(m), Ok(d)) = (y.parse::<u32>(), m.parse::<u32>(), d.parse::<u32>()) else {
        return false;
    };
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let days = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if !((1..=12).contains(&m) && d >= 1 && d <= days[m as usize - 1]) {
        return false;
    }
    let part = |i: usize| parts.get(i).map(|p| p.as_str().parse::<u32>().unwrap_or(u32::MAX));
    let (hour, minute, second) = (part(1).unwrap_or(0), part(2).unwrap_or(0), part(3).unwrap_or(0));
    let fraction_is_zero = parts.get(4).is_none_or(|f| f.as_str()[1..].bytes().all(|b| b == b'0'));
    let end_of_day = hour == 24 && minute == 0 && second == 0 && fraction_is_zero;
    let time_ok = (hour < 24 || end_of_day) && minute < 60 && second < 60;
    let offset_ok = part(5).is_none_or(|h| h < 24) && part(6).is_none_or(|m| m < 60);
    time_ok && offset_ok
}

impl Check {
    fn run(&self, value: Option<&Value>, data: &Value, field: &str) -> Option<String> {
        let message = |default: String| Some(self.message.clone().unwrap_or(default));
        let gone = missing(value);
        match &self.rule {
            Rule::Required => {
                let empty =
                    gone || value == Some(&json!("")) || value.and_then(Value::as_array).is_some_and(Vec::is_empty);
                if empty {
                    message("This field is required.".into())
                } else {
                    None
                }
            }
            Rule::Nullable => None,
            Rule::IsString => (!gone && !value.is_some_and(Value::is_string))
                .then(|| message("This field must be a string.".into()))
                .flatten(),
            Rule::IsBoolean => (!gone && !value.is_some_and(Value::is_boolean))
                .then(|| message("This field must be true or false.".into()))
                .flatten(),
            Rule::IsInteger => {
                let ok = value.and_then(Value::as_f64).is_some_and(|f| f.fract() == 0.0);
                (!gone && !ok)
                    .then(|| message("This field must be a whole number.".into()))
                    .flatten()
            }
            Rule::IsNumber => {
                let ok = value.and_then(Value::as_f64).is_some_and(f64::is_finite);
                (!gone && !ok)
                    .then(|| message("This field must be a number.".into()))
                    .flatten()
            }
            Rule::IsArray => (!gone && !value.is_some_and(Value::is_array))
                .then(|| message("This field must be a list.".into()))
                .flatten(),
            Rule::IsEmail => {
                let ok = value.and_then(Value::as_str).is_some_and(|s| EMAIL.is_match(s));
                (!gone && !ok)
                    .then(|| message("This field must be a valid email address.".into()))
                    .flatten()
            }
            Rule::IsUrl => {
                let ok = value
                    .and_then(Value::as_str)
                    .and_then(|s| reqwest::Url::parse(s).ok())
                    .is_some_and(|u| matches!(u.scheme(), "http" | "https"));
                (!gone && !ok)
                    .then(|| message("This field must be a valid http(s) URL.".into()))
                    .flatten()
            }
            Rule::IsDate => {
                let ok = value.and_then(Value::as_str).is_some_and(valid_date);
                (!gone && !ok)
                    .then(|| message("This field must be a valid date (YYYY-MM-DD).".into()))
                    .flatten()
            }
            Rule::MinLength(n) => match length_of(value) {
                Some(len) if (len as f64) < *n => message(if value.is_some_and(Value::is_array) {
                    format!("Choose at least {}.", num(*n))
                } else {
                    format!("This field must be at least {} characters.", num(*n))
                }),
                _ => None,
            },
            Rule::MaxLength(n) => match length_of(value) {
                Some(len) if (len as f64) > *n => message(if value.is_some_and(Value::is_array) {
                    format!("Choose at most {}.", num(*n))
                } else {
                    format!("This field must be at most {} characters.", num(*n))
                }),
                _ => None,
            },
            Rule::Min(n) => match value.and_then(Value::as_f64) {
                Some(v) if v < *n => message(format!("This field must be at least {}.", num(*n))),
                _ => None,
            },
            Rule::Max(n) => match value.and_then(Value::as_f64) {
                Some(v) if v > *n => message(format!("This field must be at most {}.", num(*n))),
                _ => None,
            },
            Rule::OneOf(allowed) => {
                if gone || value.is_some_and(|v| allowed.contains(v)) {
                    None
                } else {
                    let list: Vec<String> = allowed
                        .iter()
                        .map(|v| v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string()))
                        .collect();
                    message(format!("This field must be one of: {}.", list.join(", ")))
                }
            }
            Rule::Matches(re) => {
                let ok = value.and_then(Value::as_str).is_some_and(|s| re.is_match(s));
                (!gone && !ok)
                    .then(|| message("This field has an invalid format.".into()))
                    .flatten()
            }
            Rule::Confirmed(other) => {
                if gone {
                    return None;
                }
                let other = other.clone().unwrap_or_else(|| format!("{field}_confirmation"));
                if data.get(&other) == value {
                    None
                } else {
                    message("The confirmation does not match.".into())
                }
            }
        }
    }
}

fn read_path<'a>(data: &'a Value, field: &str) -> Option<&'a Value> {
    let mut current = data;
    for key in field.split('.') {
        current = current.as_object()?.get(key)?;
    }
    Some(current)
}

fn write_path(target: &mut Map<String, Value>, field: &str, value: Value) {
    let keys: Vec<&str> = field.split('.').collect();
    let mut current = target;
    for key in &keys[..keys.len() - 1] {
        let slot = current
            .entry((*key).to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        if !slot.is_object() {
            *slot = Value::Object(Map::new());
        }
        current = slot.as_object_mut().expect("an object");
    }
    current.insert(keys[keys.len() - 1].to_string(), value);
}

/// `validate(data, schema)`: `Ok(data)` with only the declared fields, or
/// the errors (the first failing rule per field).
pub fn validate(data: &Value, schema: &[(&str, Vec<Check>)]) -> Result<Value, Map<String, Value>> {
    let mut errors = Map::new();
    let mut clean = Map::new();
    for (field, checks) in schema {
        let value = read_path(data, field);
        let nullable = checks.iter().any(|c| matches!(c.rule, Rule::Nullable));
        let required = checks.iter().any(|c| matches!(c.rule, Rule::Required));
        let blank = missing(value) || value == Some(&json!(""));
        let skip = (nullable && value == Some(&Value::Null)) || (!required && blank);
        let error = if skip {
            None
        } else {
            checks.iter().find_map(|c| c.run(value, data, field))
        };
        match error {
            Some(message) => {
                errors.insert((*field).to_string(), json!([message]));
            }
            None => {
                if let Some(v) = value {
                    write_path(&mut clean, field, v.clone());
                }
            }
        }
    }
    if errors.is_empty() {
        Ok(Value::Object(clean))
    } else {
        Err(errors)
    }
}

/// A JSON body that passed `T`'s rules, as `T`. Invalid bodies get `422`
/// with the field errors; the handler never runs.
#[derive(Debug, Clone)]
pub struct Valid<T>(pub T);

impl<S: Send + Sync, T: Validate + DeserializeOwned> FromRequestParts<S> for Valid<T> {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let JsonBody(body) = JsonBody::from_request_parts(parts, state)
            .await
            .unwrap_or_else(|never| match never {});
        let clean = validate(&body, &T::rules())
            .map_err(|errors| Error::json(422, json!({ "errors": errors })).into_response())?;
        serde_json::from_value(clean).map(Valid).map_err(|err| {
            Error::json(
                422,
                json!({ "errors": { "body": [format!("The request body doesn't fit: {err}")] } }),
            )
            .into_response()
        })
    }
}

impl<T: crate::api::TsType + Validate> crate::api::ApiArg for Valid<T> {
    fn describe(signature: &mut crate::api::Signature, defs: &mut crate::api::Definitions) {
        signature.body = Some(T::ts(defs));
        signature.validation = Some(describe_rules(&T::rules()));
    }
}

/// The rules as JSON, the form every backend prints for a route's body
/// (contract/describe, a route's `validation`), so a .tyx form can take
/// its fields from the route (`form signup from POST /api/signup`):
/// `[{ "field": "email", "rules": [{ "rule": "required" }, { "rule": "isEmail" }] }]`.
/// A pattern's leading `(?i)` (or `s`, `m`) becomes its `flags`.
pub fn describe_rules(schema: &[(&str, Vec<Check>)]) -> Value {
    let number = |n: f64| -> Value {
        if n.fract() == 0.0 && n.abs() < 9e15 {
            Value::from(n as i64)
        } else {
            json!(n)
        }
    };
    let fields: Vec<Value> = schema
        .iter()
        .map(|(field, checks)| {
            let rules: Vec<Value> = checks
                .iter()
                .map(|check| {
                    let (name, value, flags) = match &check.rule {
                        Rule::Required => ("required", None, None),
                        Rule::Nullable => ("nullable", None, None),
                        Rule::IsString => ("isString", None, None),
                        Rule::IsBoolean => ("isBoolean", None, None),
                        Rule::IsInteger => ("isInteger", None, None),
                        Rule::IsNumber => ("isNumber", None, None),
                        Rule::IsArray => ("isArray", None, None),
                        Rule::IsEmail => ("isEmail", None, None),
                        Rule::IsUrl => ("isUrl", None, None),
                        Rule::IsDate => ("isDate", None, None),
                        Rule::MinLength(n) => ("minLength", Some(number(*n)), None),
                        Rule::MaxLength(n) => ("maxLength", Some(number(*n)), None),
                        Rule::Min(n) => ("min", Some(number(*n)), None),
                        Rule::Max(n) => ("max", Some(number(*n)), None),
                        Rule::OneOf(values) => ("oneOf", Some(Value::Array(values.clone())), None),
                        Rule::Matches(re) => {
                            let (source, flags) = split_flags(re.as_str());
                            ("matches", Some(Value::from(source)), flags)
                        }
                        Rule::Confirmed(other) => ("confirmed", other.as_ref().map(|o| Value::from(o.as_str())), None),
                    };
                    let mut entry = Map::new();
                    entry.insert("rule".into(), Value::from(name));
                    if let Some(value) = value {
                        entry.insert("value".into(), value);
                    }
                    if let Some(flags) = flags {
                        entry.insert("flags".into(), Value::from(flags));
                    }
                    if let Some(message) = &check.message {
                        entry.insert("message".into(), Value::from(message.as_str()));
                    }
                    Value::Object(entry)
                })
                .collect();
            json!({ "field": field, "rules": rules })
        })
        .collect();
    Value::Array(fields)
}

// "(?i)^[a-z]+$" -> ("^[a-z]+$", Some("i")): JavaScript takes the flags
// apart from the pattern.
fn split_flags(source: &str) -> (&str, Option<String>) {
    if let Some(rest) = source.strip_prefix("(?") {
        if let Some(end) = rest.find(')') {
            let flags = &rest[..end];
            if !flags.is_empty() && flags.chars().all(|c| matches!(c, 'i' | 's' | 'm')) {
                return (&rest[end + 1..], Some(flags.to_string()));
            }
        }
    }
    (source, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn describes_rules_as_every_backend_does() {
        let schema = vec![
            (
                "password",
                vec![
                    Rule::Required.into(),
                    Rule::MinLength(8.0).into(),
                    Check {
                        rule: Rule::Confirmed(None),
                        message: Some("Type it twice.".into()),
                    },
                ],
            ),
            (
                "code",
                vec![Rule::Matches(regex::Regex::new("(?i)^[a-z]+$").unwrap()).into()],
            ),
            (
                "role",
                vec![
                    Rule::OneOf(vec![json!("admin"), json!(2)]).into(),
                    Rule::Max(1.5).into(),
                ],
            ),
        ];
        assert_eq!(
            describe_rules(&schema),
            json!([
                { "field": "password", "rules": [{ "rule": "required" }, { "rule": "minLength", "value": 8 }, { "rule": "confirmed", "message": "Type it twice." }] },
                { "field": "code", "rules": [{ "rule": "matches", "value": "^[a-z]+$", "flags": "i" }] },
                { "field": "role", "rules": [{ "rule": "oneOf", "value": ["admin", 2] }, { "rule": "max", "value": 1.5 }] },
            ])
        );
    }

    fn schema() -> Vec<(&'static str, Vec<Check>)> {
        vec![
            (
                "name",
                vec![
                    Rule::Required.into(),
                    Rule::IsString.into(),
                    Rule::MaxLength(5.0).into(),
                ],
            ),
            ("email", vec![Rule::IsEmail.into()]),
            ("age", vec![Rule::IsInteger.into(), Rule::Min(18.0).into()]),
            ("tags", vec![Rule::IsArray.into(), Rule::MinLength(1.0).into()]),
            ("status", vec![Rule::OneOf(vec![json!("draft"), json!("live")]).into()]),
            ("password", vec![Rule::Confirmed(None).into()]),
            ("note", vec![Rule::Nullable.into(), Rule::IsString.into()]),
            (
                "address.city",
                vec![Check {
                    rule: Rule::Required,
                    message: Some("Where?".into()),
                }],
            ),
        ]
    }

    #[test]
    fn messages_like_shared_validation() {
        let errors = validate(
            &json!({ "name": "Toolong", "email": "x", "age": 17.5, "tags": [], "status": "gone", "password": "a", "password_confirmation": "b", "note": null }),
            &schema(),
        )
        .unwrap_err();
        assert_eq!(
            Value::Object(errors),
            json!({
                "name": ["This field must be at most 5 characters."],
                "email": ["This field must be a valid email address."],
                "age": ["This field must be a whole number."],
                "tags": ["Choose at least 1."],
                "status": ["This field must be one of: draft, live."],
                "password": ["The confirmation does not match."],
                "address.city": ["Where?"],
            })
        );
        let ok = validate(
            &json!({ "name": "Ann", "email": "", "extra": 1, "address": { "city": "Nairobi", "zip": 1 } }),
            &schema(),
        )
        .unwrap();
        assert_eq!(
            ok,
            json!({ "name": "Ann", "email": "", "address": { "city": "Nairobi" } }),
            "only declared fields"
        );
        assert!(valid_date("2024-02-29") && !valid_date("2023-02-29") && !valid_date("2026-13-01"));
    }
}
