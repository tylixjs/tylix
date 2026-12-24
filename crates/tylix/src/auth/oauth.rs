//! Social sign-in ("Continue with Google / GitHub"), as the generated
//! AuthController does it with `createOAuth` from `@tylix/auth`: the
//! authorization code flow with PKCE (S256), a random `state` kept in a
//! sealed, short-lived cookie (`auth.oauth`, `__Host-` over HTTPS), a
//! `nonce` for OpenID providers, the profile read server to server, and
//! accounts matched by email only when the provider says it's verified.
//! A flow started on one backend can finish on the other.
//!
//! A provider is on once its client id and secret are set
//! (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID` /
//! `GITHUB_CLIENT_SECRET`); its callback URL is
//! `<APP_URL>/api/auth/oauth/<provider>/callback`.

use std::sync::LazyLock;
use std::time::Duration;

use base64::Engine;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tylix_auth::cookies::{expire_cookie, set_cookie};
use tylix_auth::random_token;

use super::oidc;

const STATE_COOKIE: &str = "auth.oauth";
const STATE_TTL: i64 = 600;

pub(crate) static HTTP: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("HTTP client")
});

/// How a provider's profile is read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProfileKind {
    Google,
    GitHub,
    /// Any issuer; whether an address it doesn't vouch for is trusted.
    Oidc {
        trust_email: bool,
    },
    Apple,
}

/// One provider and its endpoints.
#[derive(Debug, Clone)]
pub(crate) struct Provider {
    pub id: &'static str,
    pub name: String,
    pub oidc: bool,
    pub authorization_url: String,
    pub token_url: String,
    pub api_base: String,
    pub scopes: &'static [&'static str],
    pub authorization_params: &'static [(&'static str, &'static str)],
    pub kind: ProfileKind,
    pub client_id: String,
    pub client_secret: String,
    pub redirect_uri: String,
    /// oidc and apple: the profile is in a checked ID token.
    pub discover: bool,
    pub issuer: String,
    pub jwks_url: String,
    pub userinfo_url: Option<String>,
    pub basic_auth: bool,
    /// Apple's team and key, which sign the client secret.
    pub signing: Option<(String, String)>,
}

/// A provider the app may offer: its name and its settings' names.
#[derive(Debug, Clone)]
pub(crate) struct Listed {
    pub id: &'static str,
    pub name: String,
    pub env: &'static str,
    pub secret: &'static str,
}

/// The providers the generated AuthController lists, in its order: Google
/// and GitHub always, OIDC and Apple once they are configured.
pub(crate) fn listed(env: &tylix_core::Env) -> Vec<Listed> {
    let entry = |id, name: &str, env, secret| Listed {
        id,
        name: name.to_string(),
        env,
        secret,
    };
    let mut list = vec![
        entry("google", "Google", "GOOGLE", "CLIENT_SECRET"),
        entry("github", "GitHub", "GITHUB", "CLIENT_SECRET"),
    ];
    if env.get_non_empty("OIDC_ISSUER").is_some() {
        let name = env
            .get_non_empty("OIDC_NAME")
            .unwrap_or_else(|| "Single sign-on".into());
        list.push(entry("oidc", &name, "OIDC", "CLIENT_SECRET"));
    }
    if env.get_non_empty("APPLE_CLIENT_ID").is_some() {
        list.push(entry("apple", "Apple", "APPLE", "PRIVATE_KEY"));
    }
    list
}

impl Provider {
    pub(crate) fn preset(
        id: &str,
        env: &tylix_core::Env,
        client_id: String,
        client_secret: String,
        redirect_uri: String,
    ) -> Option<Self> {
        let get = |key: &str| env.get_non_empty(key).unwrap_or_default();
        let base = Self {
            id: "",
            name: String::new(),
            oidc: true,
            authorization_url: String::new(),
            token_url: String::new(),
            api_base: String::new(),
            scopes: &["openid", "email", "profile"],
            authorization_params: &[],
            kind: ProfileKind::Google,
            client_id,
            client_secret,
            redirect_uri,
            discover: false,
            issuer: String::new(),
            jwks_url: String::new(),
            userinfo_url: None,
            basic_auth: false,
            signing: None,
        };
        Some(match id {
            "google" => Self {
                id: "google",
                name: "Google".into(),
                authorization_url: "https://accounts.google.com/o/oauth2/v2/auth".into(),
                token_url: "https://oauth2.googleapis.com/token".into(),
                api_base: "https://openidconnect.googleapis.com".into(),
                authorization_params: &[("prompt", "select_account")],
                ..base
            },
            "github" => Self {
                id: "github",
                name: "GitHub".into(),
                oidc: false,
                authorization_url: "https://github.com/login/oauth/authorize".into(),
                token_url: "https://github.com/login/oauth/access_token".into(),
                api_base: "https://api.github.com".into(),
                scopes: &["read:user", "user:email"],
                kind: ProfileKind::GitHub,
                ..base
            },
            "oidc" => Self {
                id: "oidc",
                name: env
                    .get_non_empty("OIDC_NAME")
                    .unwrap_or_else(|| "Single sign-on".into()),
                kind: ProfileKind::Oidc {
                    trust_email: get("OIDC_TRUST_EMAIL") == "true",
                },
                discover: true,
                issuer: get("OIDC_ISSUER"),
                ..base
            },
            "apple" => Self {
                id: "apple",
                name: "Apple".into(),
                authorization_url: format!("{}/auth/authorize", oidc::APPLE_ISSUER),
                token_url: format!("{}/auth/token", oidc::APPLE_ISSUER),
                jwks_url: format!("{}/auth/keys", oidc::APPLE_ISSUER),
                issuer: oidc::APPLE_ISSUER.into(),
                scopes: &["name", "email"],
                authorization_params: &[("response_mode", "form_post")],
                kind: ProfileKind::Apple,
                signing: Some((get("APPLE_TEAM_ID"), get("APPLE_KEY_ID"))),
                ..base
            },
            _ => return None,
        })
    }
}

/// A provider's profile, as `oauth.callback()` returns it.
#[derive(Debug, Clone)]
pub(crate) struct Profile {
    pub provider: String,
    pub id: String,
    pub email: Option<String>,
    pub email_verified: bool,
    pub name: Option<String>,
}

/// Why a flow failed (the `OAuthError` codes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OAuthError {
    pub code: &'static str,
    pub message: String,
}

pub(crate) fn fail(code: &'static str, message: impl Into<String>) -> OAuthError {
    OAuthError {
        code,
        message: message.into(),
    }
}

/// The state cookie's name and `Secure` flag for a request.
pub(crate) fn state_cookie(secure: bool) -> String {
    if secure {
        format!("__Host-{STATE_COOKIE}")
    } else {
        STATE_COOKIE.to_string()
    }
}

/// `safeRedirectPath`: only same-site paths (`/x?y#z`), normalized as the
/// URL parser does; anything else is `fallback`.
pub(crate) fn safe_redirect_path(value: &str, fallback: &str) -> String {
    if value.is_empty()
        || value.encode_utf16().count() > 2048
        || !value.starts_with('/')
        || value.starts_with("//")
        || value.starts_with("/\\")
        || value.chars().any(|c| c < '\u{20}' || c == '\u{7f}')
    {
        return fallback.to_string();
    }
    let Ok(base) = reqwest::Url::parse("http://localhost") else {
        return fallback.to_string();
    };
    match base.join(value) {
        // "/..//evil.example" is only "//evil.example" once its dots are
        // resolved, and a browser reads that as another site.
        Ok(url) if url.origin() == base.origin() && !url.path().starts_with("//") => {
            let mut out = url.path().to_string();
            if let Some(q) = url.query() {
                out.push('?');
                out.push_str(q);
            }
            if let Some(f) = url.fragment() {
                out.push('#');
                out.push_str(f);
            }
            out
        }
        _ => fallback.to_string(),
    }
}

/// `oauth.start()`: the provider's consent URL and the state cookie.
pub(crate) fn start(
    sealer: &tylix_auth::Sealer,
    provider: &Provider,
    secure: bool,
    return_to: &str,
) -> (String, String) {
    let state = random_token(32);
    let verifier = random_token(48);
    let nonce = provider.oidc.then(|| random_token(24));
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let mut url = reqwest::Url::parse(&provider.authorization_url).expect("a provider URL");
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("response_type", "code")
            .append_pair("client_id", &provider.client_id)
            .append_pair("redirect_uri", &provider.redirect_uri)
            .append_pair("scope", &provider.scopes.join(" "))
            .append_pair("state", &state)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256");
        if let Some(nonce) = &nonce {
            q.append_pair("nonce", nonce);
        }
        for (k, v) in provider.authorization_params {
            q.append_pair(k, v);
        }
    }
    let sealed = sealer.seal(
        &json!({ "p": provider.id, "s": state, "v": verifier, "n": nonce, "r": safe_redirect_path(return_to, "/") }),
        "oauth-state",
        Some(STATE_TTL),
    );
    let cookie = set_cookie(&state_cookie(secure), &sealed, "/", Some(STATE_TTL as u64), secure);
    (url.to_string(), cookie)
}

/// The cookie that clears the state (sent with every callback answer).
pub(crate) fn clear_state(secure: bool) -> String {
    expire_cookie(&state_cookie(secure), "/", secure)
}

fn constant_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && bool::from(subtle::ConstantTimeEq::ct_eq(a.as_bytes(), b.as_bytes()))
}

/// What a successful callback gives.
pub(crate) struct Callback {
    pub profile: Profile,
    pub return_to: String,
}

/// `oauth.callback()`: checks the state, exchanges the code (with the
/// PKCE verifier) and reads the profile.
pub(crate) async fn callback(
    sealer: &tylix_auth::Sealer,
    provider: &Provider,
    query: &std::collections::HashMap<String, String>,
    state_cookie_value: Option<&str>,
) -> Result<Callback, OAuthError> {
    if let Some(error) = query.get("error").filter(|e| !e.is_empty()) {
        return Err(fail(
            "provider_error",
            format!("The provider refused the sign-in ({error})."),
        ));
    }
    let code = query.get("code").filter(|c| !c.is_empty());
    let state = query.get("state").filter(|s| !s.is_empty());
    let (Some(code), Some(state)) = (code, state) else {
        return Err(fail("missing_params", "The sign-in response is incomplete."));
    };
    let stored = state_cookie_value.and_then(|v| sealer.unseal(v, "oauth-state"));
    let matches = stored.as_ref().is_some_and(|s| {
        s.get("p").and_then(Value::as_str) == Some(provider.id)
            && s.get("s")
                .and_then(Value::as_str)
                .is_some_and(|s| constant_eq(s, state))
    });
    let Some(stored) = stored.filter(|_| matches) else {
        return Err(fail(
            "state_mismatch",
            "This sign-in link is invalid or has expired. Please try again.",
        ));
    };
    let verifier = stored.get("v").and_then(Value::as_str).unwrap_or_default();
    let mut form = vec![
        ("grant_type", "authorization_code"),
        ("code", code.as_str()),
        ("redirect_uri", provider.redirect_uri.as_str()),
        ("code_verifier", verifier),
        ("client_id", provider.client_id.as_str()),
    ];
    let secret = match &provider.signing {
        Some((team_id, key_id)) => oidc::apple_secret(provider, team_id, key_id)?,
        None => provider.client_secret.clone(),
    };
    let mut request = HTTP.post(&provider.token_url).header("Accept", "application/json");
    if provider.basic_auth {
        let encode = tylix_mail::mime::encode_uri_component;
        request = request.basic_auth(encode(&provider.client_id), Some(encode(&secret)));
    } else if !secret.is_empty() {
        form.push(("client_secret", secret.as_str()));
    }
    let exchange_failed = |detail: String| fail("token_exchange_failed", detail);
    let res = request
        .form(&form)
        .send()
        .await
        .map_err(|_| exchange_failed("Could not reach the sign-in provider.".into()))?;
    let ok = res.status().is_success();
    let tokens: Value = res
        .json()
        .await
        .map_err(|_| exchange_failed("Could not reach the sign-in provider.".into()))?;
    let access_token = tokens.get("access_token").and_then(Value::as_str);
    let error = tokens.get("error").filter(|e| !e.is_null());
    if !ok || error.is_some() || access_token.is_none() {
        let detail = error
            .map(|e| format!(" ({})", e.as_str().map(str::to_string).unwrap_or_else(|| e.to_string())))
            .unwrap_or_default();
        return Err(exchange_failed(format!("The provider did not issue a token{detail}.")));
    }
    if let Some(kind) = tokens.get("token_type").and_then(Value::as_str)
        && !kind.eq_ignore_ascii_case("bearer")
    {
        return Err(exchange_failed("Unexpected token type.".into()));
    }
    let token = access_token.unwrap_or_default();
    let profile_failed = || fail("profile_failed", "Could not load your profile from the provider.");
    let get = |path: &str| {
        HTTP.get(format!("{}{path}", provider.api_base))
            .bearer_auth(token)
            .header("Accept", "application/json")
            .header("User-Agent", "@tylix/auth")
            .send()
    };
    let read = |res: reqwest::Response| async move {
        if !res.status().is_success() {
            return Err(profile_failed());
        }
        res.json::<Value>().await.map_err(|_| profile_failed())
    };
    let string = |v: Option<&Value>| match v {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    };
    let claims = if provider.jwks_url.is_empty() {
        serde_json::Map::new()
    } else {
        let text = |v: Option<&Value>| v.and_then(Value::as_str).unwrap_or_default().to_string();
        oidc::id_token_claims(provider, &text(tokens.get("id_token")), &text(stored.get("n"))).await?
    };
    let profile = match provider.kind {
        ProfileKind::Oidc { trust_email } => oidc::oidc_profile(provider, &claims, token, trust_email).await?,
        ProfileKind::Apple => oidc::apple_profile(provider, &claims),
        ProfileKind::Google => {
            let u = read(get("/v1/userinfo").await.map_err(|_| profile_failed())?).await?;
            Profile {
                provider: provider.id.into(),
                id: string(u.get("sub")).unwrap_or_default(),
                email: string(u.get("email")),
                email_verified: u.get("email_verified") == Some(&Value::Bool(true)),
                name: string(u.get("name")),
            }
        }
        ProfileKind::GitHub => {
            let u = read(get("/user").await.map_err(|_| profile_failed())?).await?;
            // The public profile email may be unverified; the emails API says.
            let (mut email, mut verified) = (None, false);
            if let Ok(res) = get("/user/emails").await
                && let Ok(Value::Array(emails)) = read(res).await
                && let Some(primary) = emails.iter().find(|e| e.get("primary") == Some(&Value::Bool(true)))
            {
                email = string(primary.get("email"));
                verified = primary.get("verified") == Some(&Value::Bool(true));
            }
            Profile {
                provider: provider.id.into(),
                id: string(u.get("id")).unwrap_or_default(),
                email,
                email_verified: verified,
                name: string(u.get("name")).or_else(|| string(u.get("login"))),
            }
        }
    };
    if profile.id.is_empty() {
        return Err(fail("profile_failed", "The provider returned no account id."));
    }
    Ok(Callback {
        profile,
        return_to: safe_redirect_path(stored.get("r").and_then(Value::as_str).unwrap_or("/"), "/"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redirect_paths_stay_on_site() {
        assert_eq!(safe_redirect_path("/dashboard?x=1#y", "/"), "/dashboard?x=1#y");
        assert_eq!(safe_redirect_path("/a/../b c", "/"), "/b%20c");
        assert_eq!(safe_redirect_path("/a/../b//c", "/"), "/b//c");
        for bad in [
            "https://evil.example",
            "//evil.example",
            "/\\evil.example",
            "javascript:alert(1)",
            "",
            "/\nx",
            "/..//evil.example",
            "/.//evil.example",
            "/a/..//evil.example",
            "/%2e%2e//evil.example",
            "/.\\/evil.example",
            "/..\\\\evil.example",
        ] {
            assert_eq!(safe_redirect_path(bad, "/"), "/", "{bad:?}");
        }
    }

    #[test]
    fn start_builds_the_consent_url_and_cookie() {
        let sealer =
            tylix_auth::Sealer::new(tylix_auth::Keyring::new(["a-secret-for-the-oauth-test-0123456789"]).unwrap());
        let p = Provider::preset(
            "google",
            &tylix_core::Env::load_with_shell(std::path::Path::new("/nonexistent"), "test", Default::default())
                .unwrap(),
            "cid".into(),
            "cs".into(),
            "http://app.test/api/auth/oauth/google/callback".into(),
        )
        .unwrap();
        let (url, cookie) = start(&sealer, &p, false, "/settings");
        assert!(url.starts_with("https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=cid&redirect_uri=http%3A%2F%2Fapp.test%2Fapi%2Fauth%2Foauth%2Fgoogle%2Fcallback&scope=openid+email+profile&state="));
        assert!(url.contains("&code_challenge_method=S256&nonce=") && url.ends_with("&prompt=select_account"));
        let sealed = cookie.strip_prefix("auth.oauth=").unwrap().split(';').next().unwrap();
        let stored = sealer.unseal(sealed, "oauth-state").unwrap();
        assert_eq!(stored["p"], "google");
        assert_eq!(stored["r"], "/settings");
        assert!(cookie.ends_with("; Max-Age=600; Path=/; HttpOnly; SameSite=Lax"));
        assert!(start(&sealer, &p, true, "/").1.starts_with("__Host-auth.oauth="));
    }
}
