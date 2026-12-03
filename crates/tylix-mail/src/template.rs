//! Mail templates, as `@tylix/mail`'s `template.js` renders them:
//!
//! ```text
//! {{ name }}            value, HTML-escaped
//! {{ user.name }}       dotted paths
//! {{{ html }}}          value inserted as-is (trusted HTML only)
//! {{#if cond}}…{{#else}}…{{/if}}
//! {{#each items}}…{{ this.title }} {{ @index }}…{{/each}}
//! ```
//!
//! A placeholder whose value is missing throws, so a typo in a template
//! fails loudly instead of mailing "undefined" to a customer.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};

// \{\{\{\s*([\w$.@]+)\s*\}\}\}|\{\{\s*(#if|#each)\s+([\w$.@]+)\s*\}\}|\{\{\s*([\w$.@]+)\s*\}\}
static TAG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\{\{\{\s*([A-Za-z0-9_$.@]+)\s*\}\}\}|\{\{\s*(#if|#each)\s+([A-Za-z0-9_$.@]+)\s*\}\}|\{\{\s*([A-Za-z0-9_$.@]+)\s*\}\}")
        .expect("template tag pattern")
});
static ELSE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{\s*(#if\b|/if\s*\}\}|#else\s*\}\})").expect("else pattern"));
static CLOSE_IF: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{\{\s*(#if\b|/if\s*\}\})").expect("if pattern"));
static CLOSE_EACH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{\s*(#each\b|/each\s*\}\})").expect("each pattern"));

/// A template that can't be rendered (a missing variable, an unclosed
/// block).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TemplateError(pub String);

impl std::fmt::Display for TemplateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for TemplateError {}

/// `escapeHtml`: `& < > " '`.
pub fn escape_html(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

/// `String(value)` in JavaScript, for what a template prints.
pub fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() < 1e21 => format!("{}", f as i128),
            _ => n.to_string(),
        },
        Value::String(s) => s.clone(),
        // Array.prototype.toString: items joined by ",", null as "".
        Value::Array(items) => items
            .iter()
            .map(|v| if v.is_null() { String::new() } else { js_string(v) })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

// JavaScript truthiness.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(_) => true,
    }
}

// `key in value` and `value[key]` in JavaScript, for JSON values.
fn member(value: &Value, key: &str) -> Option<Value> {
    match value {
        Value::Object(map) => map.get(key).cloned(),
        Value::Array(items) => {
            if key == "length" {
                Some(Value::from(items.len()))
            } else {
                key.parse::<usize>().ok().and_then(|i| items.get(i).cloned())
            }
        }
        Value::String(s) if key == "length" => Some(Value::from(s.encode_utf16().count())),
        _ => None,
    }
}

// The value for a dotted path, or None (undefined). Missing intermediate
// values give undefined, as `dig` does.
fn dig(start: Option<Value>, parts: &[&str]) -> Option<Value> {
    let mut current = start;
    for part in parts {
        match current {
            None | Some(Value::Null) => return None,
            Some(v) => current = member(&v, part),
        }
    }
    current
}

fn lookup(scopes: &[Value], expr: &str, name: &str) -> Result<Option<Value>, TemplateError> {
    let parts: Vec<&str> = expr.split('.').collect();
    for scope in scopes {
        if !matches!(scope, Value::Object(_) | Value::Array(_)) {
            continue;
        }
        if parts[0] == "this" {
            return Ok(dig(member(scope, "this"), &parts[1..]));
        }
        if member(scope, parts[0]).is_some() {
            return Ok(dig(Some(scope.clone()), &parts));
        }
    }
    Err(missing(expr, name))
}

fn missing(expr: &str, name: &str) -> TemplateError {
    let at = if name.is_empty() {
        String::new()
    } else {
        format!(" ({name})")
    };
    TemplateError(format!(
        "Mail template variable \"{expr}\" was not provided in data{at}."
    ))
}

fn find_close(src: &str, kind: &str, from: usize) -> Result<(usize, usize), TemplateError> {
    let re = if kind == "if" { &*CLOSE_IF } else { &*CLOSE_EACH };
    let mut depth = 1;
    for m in re.captures_iter(&src[from..]) {
        let whole = m.get(0).expect("match");
        depth += if m[1].starts_with('#') { 1 } else { -1 };
        if depth == 0 {
            return Ok((from + whole.start(), from + whole.end()));
        }
    }
    Err(TemplateError(format!("Unclosed {{{{#{kind}}}}} in mail template")))
}

fn split_else(body: &str) -> (&str, &str) {
    let mut depth = 0;
    for m in ELSE.captures_iter(body) {
        let whole = m.get(0).expect("match");
        if m[1].starts_with("#if") {
            depth += 1;
        } else if m[1].starts_with("/if") {
            depth -= 1;
        } else if depth == 0 {
            return (&body[..whole.start()], &body[whole.end()..]);
        }
    }
    (body, "")
}

fn render_with(src: &str, scopes: &[Value], name: &str) -> Result<String, TemplateError> {
    let mut out = String::new();
    let mut i = 0;
    while let Some(m) = TAG.captures(&src[i..]) {
        let whole = m.get(0).expect("match");
        let at = i + whole.start();
        let after = i + whole.end();
        out.push_str(&src[i..at]);
        if let Some(expr) = m.get(1) {
            // {{{ raw }}}: String(value ?? '')
            match lookup(scopes, expr.as_str(), name)? {
                None | Some(Value::Null) => {}
                Some(v) => out.push_str(&js_string(&v)),
            }
            i = after;
        } else if let Some(kind) = m.get(2) {
            let kind = &kind.as_str()[1..];
            let (close_start, close_end) = find_close(src, kind, after)?;
            let body = &src[after..close_start];
            let value = lookup(scopes, &m[3], name)?;
            if kind == "if" {
                let (yes, no) = split_else(body);
                let pick = if value.as_ref().is_some_and(truthy) { yes } else { no };
                out.push_str(&render_with(pick, scopes, name)?);
            } else {
                // Array.from(value): items of a list, characters of text.
                let items: Vec<Value> = match value {
                    Some(Value::Array(items)) => items,
                    Some(Value::String(s)) => s.chars().map(|c| Value::from(c.to_string())).collect(),
                    _ => Vec::new(),
                };
                for (index, item) in items.into_iter().enumerate() {
                    let mut frame = Map::new();
                    frame.insert("this".into(), item.clone());
                    frame.insert("@index".into(), Value::from(index));
                    let mut inner = vec![Value::Object(frame), item];
                    inner.extend_from_slice(scopes);
                    out.push_str(&render_with(body, &inner, name)?);
                }
            }
            i = close_end;
        } else {
            let expr = &m[4];
            match lookup(scopes, expr, name)? {
                None => return Err(missing(expr, name)),
                Some(Value::Null) => {}
                Some(v) => out.push_str(&escape_html(&js_string(&v))),
            }
            i = after;
        }
    }
    out.push_str(&src[i..]);
    Ok(out)
}

/// Renders `template` with `data` (`name` names the file in errors).
pub fn render_template(template: &str, data: &Value, name: &str) -> Result<String, TemplateError> {
    render_with(template, std::slice::from_ref(data), name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn r(t: &str, d: Value) -> String {
        render_template(t, &d, "t.html").unwrap()
    }

    #[test]
    fn placeholders_blocks_and_errors() {
        assert_eq!(r("Hi {{ name }}!", json!({ "name": "<Ada>" })), "Hi &lt;Ada&gt;!");
        assert_eq!(r("{{{ html }}}", json!({ "html": "<b>x</b>" })), "<b>x</b>");
        assert_eq!(r("{{ user.name }}", json!({ "user": { "name": "Ann" } })), "Ann");
        assert_eq!(r("{{ n }} {{ x }}", json!({ "n": 3, "x": null })), "3 ");
        assert_eq!(
            r("{{#if a}}yes{{#else}}no{{/if}}", json!({ "a": [] })),
            "no",
            "an empty list is false"
        );
        assert_eq!(
            r(
                "{{#if a}}{{#if b}}ab{{#else}}a{{/if}}{{#else}}none{{/if}}",
                json!({ "a": 1, "b": 0 })
            ),
            "a"
        );
        assert_eq!(
            r(
                "{{#each items}}{{ @index }}:{{ this.t }}{{ t }},{{/each}}",
                json!({ "items": [{ "t": "x" }, { "t": "y" }] })
            ),
            "0:xx,1:yy,"
        );
        assert_eq!(r("{{#each s}}[{{ this }}]{{/each}}", json!({ "s": "ab" })), "[a][b]");
        assert_eq!(r("{{ list }}", json!({ "list": [1, null, "a"] })), "1,,a");
        assert_eq!(
            render_template("{{ nope }}", &json!({}), "welcome.html").unwrap_err().0,
            "Mail template variable \"nope\" was not provided in data (welcome.html)."
        );
        assert!(render_template("{{#if a}}x", &json!({ "a": 1 }), "").is_err());
        // Not tags: left as written.
        assert_eq!(r("{{/if}} {{#else}} { {x}", json!({})), "{{/if}} {{#else}} { {x}");
    }
}
