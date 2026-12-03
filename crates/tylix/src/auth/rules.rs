//! The auth forms' rules (the generated `app/validators/AuthValidator`)
//! and the password policy (`checkPasswordStrength` in `@tylix/auth`),
//! with the same messages, so a form shows the same errors whichever
//! backend answers.

use serde_json::{Map, Value, json};

pub const MIN_PASSWORD_LENGTH: usize = 8;
pub const MAX_PASSWORD_LENGTH: usize = 128;

// JavaScript's string length: UTF-16 code units.
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

// JavaScript's \s.
fn js_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

// /^[^\s@]+@[^\s@]+\.[^\s@]+$/
fn is_email(s: &str) -> bool {
    let Some((local, domain)) = s.split_once('@') else {
        return false;
    };
    let plain = |part: &str| !part.is_empty() && !part.chars().any(|c| js_space(c) || c == '@');
    if !plain(local) || !plain(domain) {
        return false;
    }
    let chars: Vec<char> = domain.chars().collect();
    chars
        .iter()
        .enumerate()
        .any(|(i, c)| *c == '.' && i > 0 && i + 1 < chars.len())
}

enum Rule {
    Required(&'static str),
    IsString,
    IsEmail(&'static str),
    MinLength(usize, String),
    MaxLength(usize, String),
}

fn blank(value: Option<&Value>) -> bool {
    matches!(value, None | Some(Value::Null)) || value == Some(&json!(""))
}

impl Rule {
    fn check(&self, value: Option<&Value>) -> Option<String> {
        let missing = matches!(value, None | Some(Value::Null));
        match self {
            Rule::Required(message) => {
                let empty = blank(value) || value.and_then(Value::as_array).is_some_and(Vec::is_empty);
                empty.then(|| message.to_string())
            }
            Rule::IsString => {
                (!missing && !value.is_some_and(Value::is_string)).then(|| "This field must be a string.".to_string())
            }
            Rule::IsEmail(message) => {
                if missing {
                    return None;
                }
                (!value.and_then(Value::as_str).is_some_and(is_email)).then(|| message.to_string())
            }
            Rule::MinLength(n, message) => {
                let len = value.and_then(Value::as_str).map(js_len);
                len.is_some_and(|l| l < *n).then(|| message.clone())
            }
            Rule::MaxLength(n, message) => {
                let len = value.and_then(Value::as_str).map(js_len);
                len.is_some_and(|l| l > *n).then(|| message.clone())
            }
        }
    }
}

type Schema = Vec<(&'static str, Vec<Rule>)>;

// validate() from @tylix/shared/validation: the first failing rule of each
// field, keyed by field, in schema order.
fn validate(data: &Value, schema: Schema) -> Result<(), Map<String, Value>> {
    let mut errors = Map::new();
    for (field, rules) in schema {
        let value = data.as_object().and_then(|o| o.get(field));
        let required = rules.iter().any(|r| matches!(r, Rule::Required(_)));
        if !required && blank(value) {
            continue;
        }
        if let Some(message) = rules.iter().find_map(|r| r.check(value)) {
            errors.insert(field.to_string(), json!([message]));
        }
    }
    if errors.is_empty() { Ok(()) } else { Err(errors) }
}

fn email() -> Vec<Rule> {
    vec![
        Rule::Required("Enter your email address."),
        Rule::IsString,
        Rule::IsEmail("Enter a valid email address."),
    ]
}

fn new_password() -> Vec<Rule> {
    vec![
        Rule::Required("Choose a password."),
        Rule::IsString,
        Rule::MinLength(
            MIN_PASSWORD_LENGTH,
            format!("Password must be at least {MIN_PASSWORD_LENGTH} characters."),
        ),
        Rule::MaxLength(
            MAX_PASSWORD_LENGTH,
            format!("Password must be at most {MAX_PASSWORD_LENGTH} characters."),
        ),
    ]
}

pub fn validate_register(data: &Value) -> Result<(), Map<String, Value>> {
    validate(
        data,
        vec![
            (
                "name",
                vec![
                    Rule::Required("Enter your name."),
                    Rule::IsString,
                    Rule::MaxLength(100, "This field must be at most 100 characters.".into()),
                ],
            ),
            ("email", email()),
            ("password", new_password()),
        ],
    )
}

pub fn validate_login(data: &Value) -> Result<(), Map<String, Value>> {
    validate(
        data,
        vec![
            ("email", email()),
            ("password", vec![Rule::Required("Enter your password."), Rule::IsString]),
        ],
    )
}

/// forgotPasswordSchema and resendVerificationSchema: just the email.
pub fn validate_email_only(data: &Value) -> Result<(), Map<String, Value>> {
    validate(data, vec![("email", email())])
}

pub fn validate_reset_password(data: &Value) -> Result<(), Map<String, Value>> {
    validate(
        data,
        vec![
            ("email", email()),
            (
                "token",
                vec![Rule::Required("This reset link is incomplete."), Rule::IsString],
            ),
            ("password", new_password()),
        ],
    )
}

pub fn validate_change_password(data: &Value) -> Result<(), Map<String, Value>> {
    validate(
        data,
        vec![
            (
                "currentPassword",
                vec![Rule::Required("Enter your current password."), Rule::IsString],
            ),
            ("password", new_password()),
        ],
    )
}

// ---- Password policy ---------------------------------------------------------

const COMMON: &str = "
123456 123456789 12345678 password qwerty123 qwerty 12345 1234567 111111 123123 abc123 password1 1234567890
000000 iloveyou 1q2w3e4r 1qaz2wsx qwertyuiop 654321 666666 987654321 121212 123321 7777777 112233
dragon monkey letmein football baseball welcome admin login master hello freedom whatever shadow
sunshine princess trustno1 starwars passw0rd password123 superman batman michael jennifer charlie
donald zaq12wsx asdfghjkl asdfgh qazwsx 1q2w3e 1q2w3e4r5t q1w2e3r4 aa123456 qwer1234 abcd1234 a123456
123qwe 123abc admin123 root toor changeme default secret letmein1 welcome1 welcome123 password! p@ssw0rd
p@ssword pa$$word passwort motdepasse contraseña senha 11111111 00000000 88888888 12341234 123654
1111111111 zxcvbnm zxcvbnm123 asdf1234 qwerty1 iloveyou1 princess1 football1 monkey123 dragon123
mustang access hunter2 ninja azerty solo loveme flower hottie lovely 696969 baseball1 jordan23
computer internet samsung google apple1 tylix tylix123 testtest test1234 test123 guest guest123
summer2024 winter2024 spring2024 autumn2024 summer2025 winter2025 summer2026 winter2026 spring2026
";

fn is_common(lower: &str) -> bool {
    let stripped = lower.trim_end_matches(['!', '@', '#', '$', '.']);
    COMMON.split_whitespace().any(|w| w == lower || w == stripped)
}

// Every UTF-16 unit one more (or one less) than the one before.
fn is_sequential(value: &str) -> bool {
    let units: Vec<u16> = value.encode_utf16().collect();
    if units.len() < 4 {
        return false;
    }
    let diffs = || units.windows(2).map(|w| i32::from(w[1]) - i32::from(w[0]));
    diffs().all(|d| d == 1) || diffs().all(|d| d == -1)
}

// /^(.)\1+$/: one character, repeated.
fn is_repeated(value: &str) -> bool {
    let units: Vec<u16> = value.encode_utf16().collect();
    units.len() >= 2 && units[0] != u16::from(b'\n') && units.iter().all(|u| *u == units[0])
}

fn contextual_parts(inputs: &[&str]) -> Vec<String> {
    let mut parts: Vec<String> = Vec::new();
    for input in inputs {
        let lower = input.to_lowercase();
        let local = lower.split('@').next().unwrap_or_default().to_string();
        let pieces =
            std::iter::once(local).chain(lower.split(|c: char| !c.is_ascii_alphanumeric()).map(str::to_string));
        for piece in pieces {
            if js_len(&piece) >= 4 && !parts.contains(&piece) {
                parts.push(piece);
            }
        }
    }
    parts
}

/// `checkPasswordStrength(password, { userInputs })`: the problems with a
/// new password, empty when it is fine. (The optional breach check,
/// `AUTH_CHECK_BREACHED_PASSWORDS`, is not available in Rust yet.)
pub fn password_problems(password: &str, user_inputs: &[&str]) -> Vec<String> {
    let mut errors = Vec::new();
    let length = password.chars().count();
    if length < MIN_PASSWORD_LENGTH {
        errors.push(format!("Password must be at least {MIN_PASSWORD_LENGTH} characters."));
    }
    if length > MAX_PASSWORD_LENGTH {
        errors.push(format!("Password must be at most {MAX_PASSWORD_LENGTH} characters."));
    }
    let lower = password.to_lowercase();
    if is_common(&lower) {
        errors.push("This password is too common. Choose something less predictable.".into());
    } else if is_repeated(password) || is_sequential(&lower) {
        errors.push("Avoid repeated or sequential characters.".into());
    }
    if contextual_parts(user_inputs)
        .iter()
        .any(|part| lower.contains(part.as_str()))
    {
        errors.push("Don't use your name or email address in your password.".into());
    }
    errors
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn register_errors_like_node() {
        let errors = validate_register(&json!({ "email": "nope", "password": "short", "name": 5 })).unwrap_err();
        assert_eq!(
            Value::Object(errors),
            json!({
                "name": ["This field must be a string."],
                "email": ["Enter a valid email address."],
                "password": ["Password must be at least 8 characters."],
            })
        );
        let errors = validate_register(&json!([])).unwrap_err();
        assert_eq!(errors["name"], json!(["Enter your name."]));
        assert!(validate_register(&json!({ "name": "Ann", "email": "a@b.co", "password": "x".repeat(8) })).is_ok());
    }

    #[test]
    fn emails() {
        for good in ["a@b.co", "a.b+c@d.e.f", "ü@ö.de"] {
            assert!(is_email(good), "{good}");
        }
        for bad in ["a@b", "a@.b", "a@b.", "a b@c.d", "a@b@c.d", "@b.c", "a@b.c\u{a0}"] {
            assert!(!is_email(bad), "{bad}");
        }
    }

    #[test]
    fn password_policy() {
        assert!(password_problems("correct horse battery", &["ann@x.io", "Ann"]).is_empty());
        assert_eq!(
            password_problems("Password1!", &[]),
            ["This password is too common. Choose something less predictable."]
        );
        assert_eq!(
            password_problems("abcdefgh", &[]),
            ["Avoid repeated or sequential characters."]
        );
        assert_eq!(
            password_problems("zzzzzzzz", &[]),
            ["Avoid repeated or sequential characters."]
        );
        assert_eq!(
            password_problems("annabelle-rocks", &["annabelle@x.io", "Annabelle"]),
            ["Don't use your name or email address in your password."]
        );
        assert_eq!(
            password_problems("short", &[])[0],
            "Password must be at least 8 characters."
        );
    }
}
