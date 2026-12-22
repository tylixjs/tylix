//! Any OpenID Connect provider from its issuer URL (Okta, Auth0, Keycloak,
//! Entra ID, ...), and Sign in with Apple: `oidc()` and `apple()` of
//! `@tylix/auth`, with the settings the generated AuthController reads:
//! `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_NAME`,
//! `OIDC_TRUST_EMAIL`, and `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`,
//! `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::extract::Path;
use axum::http::{HeaderValue, StatusCode, header};
use serde_json::{Map, Value, json};
use tylix_auth::id_token;
use tylix_http::RawBody;

use super::controller::{Reply, reply};
use super::oauth::{HTTP, OAuthError, Profile, Provider, fail};

pub(crate) const APPLE_ISSUER: &str = "https://appleid.apple.com";
const KEEP: Duration = Duration::from_secs(3600);
const REFETCH: Duration = Duration::from_secs(60);

type Kept = Mutex<HashMap<String, (Instant, Value)>>;
static DOCUMENTS: LazyLock<Kept> = LazyLock::new(Kept::default);
static KEYS: LazyLock<Kept> = LazyLock::new(Kept::default);

fn kept(cache: &Kept, key: &str) -> Option<(Duration, Value)> {
    let cache = cache.lock().unwrap_or_else(PoisonError::into_inner);
    cache.get(key).map(|(at, value)| (at.elapsed(), value.clone()))
}

fn keep(cache: &Kept, key: &str, value: &Value) {
    let mut cache = cache.lock().unwrap_or_else(PoisonError::into_inner);
    cache.insert(key.to_string(), (Instant::now(), value.clone()));
}

fn check_url(value: &str) -> Result<(), String> {
    let url = reqwest::Url::parse(value).map_err(|_| format!("not a URL: {value}"))?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.scheme() == "https" || (url.scheme() == "http" && local) {
        Ok(())
    } else {
        Err(format!("must use https: {value}"))
    }
}

async fn get(url: &str, bearer: Option<&str>) -> Result<Value, String> {
    let mut req = HTTP
        .get(url)
        .header("Accept", "application/json")
        .header("User-Agent", "@tylix/auth");
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    let res = req.send().await.map_err(|e| e.without_url().to_string())?;
    if !res.status().is_success() {
        return Err(format!("{url} answered {}", res.status().as_u16()));
    }
    match res.json::<Value>().await {
        Ok(value) if value.is_object() => Ok(value),
        _ => Err(format!("{url} did not answer a JSON object")),
    }
}

/// Learns an oidc provider's endpoints from its discovery document, kept
/// for an hour.
pub(crate) async fn ready(p: &mut Provider) -> Result<(), OAuthError> {
    if !p.discover {
        return Ok(());
    }
    let document = discover(&p.issuer).await.map_err(|err| {
        fail(
            "discovery_failed",
            format!("Could not read the sign-in provider's settings ({err})."),
        )
    })?;
    let string = |key: &str| {
        document
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    p.authorization_url = string("authorization_endpoint");
    p.token_url = string("token_endpoint");
    p.jwks_url = string("jwks_uri");
    p.userinfo_url = Some(string("userinfo_endpoint")).filter(|u| check_url(u).is_ok());
    // client_secret_post unless the provider only lists basic.
    if let Some(methods) = document
        .get("token_endpoint_auth_methods_supported")
        .and_then(Value::as_array)
    {
        let has = |name: &str| methods.iter().any(|m| m == name);
        p.basic_auth = !has("client_secret_post") && has("client_secret_basic");
    }
    Ok(())
}

async fn discover(issuer: &str) -> Result<Value, String> {
    check_url(issuer)?;
    if let Some((age, document)) = kept(&DOCUMENTS, issuer)
        && age < KEEP
    {
        return Ok(document);
    }
    let url = format!(
        "{}/.well-known/openid-configuration",
        issuer.strip_suffix('/').unwrap_or(issuer)
    );
    let document = get(&url, None).await?;
    let string = |key: &str| document.get(key).and_then(Value::as_str).unwrap_or_default();
    if string("issuer") != issuer {
        return Err(format!(
            "the discovery document is for {}, not {issuer}",
            string("issuer")
        ));
    }
    for key in ["authorization_endpoint", "token_endpoint", "jwks_uri"] {
        check_url(string(key))?;
    }
    keep(&DOCUMENTS, issuer, &document);
    Ok(document)
}

/// The checked claims of an ID token. The provider's keys are fetched again
/// (at most once a minute) when it names one we don't have.
pub(crate) async fn id_token_claims(p: &Provider, token: &str, nonce: &str) -> Result<Map<String, Value>, OAuthError> {
    let list = |v: &Value| v.get("keys").and_then(Value::as_array).cloned().unwrap_or_default();
    let keys = match kept(&KEYS, &p.jwks_url) {
        Some((age, value)) if age < KEEP && (age < REFETCH || id_token::key_for(&list(&value), token).is_some()) => {
            list(&value)
        }
        _ => {
            let value = get(&p.jwks_url, None)
                .await
                .map_err(|_| fail("keys_failed", "Could not load the sign-in provider's keys."))?;
            keep(&KEYS, &p.jwks_url, &value);
            list(&value)
        }
    };
    id_token::verify(
        token,
        &keys,
        &id_token::Expected {
            issuer: &p.issuer,
            client_id: &p.client_id,
            nonce,
            now: tylix_auth::now_seconds(),
        },
    )
    .map_err(|err| {
        fail(
            "invalid_id_token",
            format!("The provider's ID token was refused ({err})."),
        )
    })
}

fn string(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}

/// The profile in an oidc provider's claims.
pub(crate) async fn oidc_profile(
    p: &Provider,
    claims: &Map<String, Value>,
    access_token: &str,
    trust_email: bool,
) -> Result<Profile, OAuthError> {
    let mut all = claims.clone();
    // Some providers leave the address out of the ID token.
    if string(claims.get("email")).is_none()
        && let Some(url) = &p.userinfo_url
    {
        let info = get(url, Some(access_token))
            .await
            .map_err(|_| fail("profile_failed", "Could not load your profile from the provider."))?;
        if let Value::Object(info) = info
            && info.get("sub") == claims.get("sub")
        {
            for (key, value) in info {
                all.entry(key).or_insert(value);
            }
        }
    }
    let email = string(all.get("email"));
    let verified = all.get("email_verified");
    Ok(Profile {
        provider: p.id.into(),
        id: string(claims.get("sub")).unwrap_or_default(),
        email_verified: verified == Some(&Value::Bool(true))
            || (trust_email && email.is_some() && verified != Some(&Value::Bool(false))),
        email,
        name: string(all.get("name")).or_else(|| string(all.get("preferred_username"))),
    })
}

/// The profile in Apple's claims.
pub(crate) fn apple_profile(p: &Provider, claims: &Map<String, Value>) -> Profile {
    Profile {
        provider: p.id.into(),
        id: string(claims.get("sub")).unwrap_or_default(),
        email: string(claims.get("email")),
        // Apple writes it as a boolean or a string.
        email_verified: claims
            .get("email_verified")
            .is_some_and(|v| *v == json!(true) || *v == json!("true")),
        name: None,
    }
}

/// Apple's client secret: a short-lived token signed with the app's key.
pub(crate) fn apple_secret(p: &Provider, team_id: &str, key_id: &str) -> Result<String, OAuthError> {
    let now = tylix_auth::now_seconds();
    let claims = json!({ "iss": team_id, "iat": now, "exp": now + 300, "aud": APPLE_ISSUER, "sub": p.client_id });
    id_token::sign_es256(&claims, &p.client_secret, key_id)
        .ok_or_else(|| fail("bad_private_key", "The private key could not be read."))
}

/// Apple answers with a form. The browser is sent on to the callback with a
/// GET, which brings the state cookie (`SameSite=Lax` cookies aren't sent
/// with another site's POST).
pub(super) async fn oauth_form_callback(Path(provider): Path<String>, RawBody(raw): RawBody) -> Reply {
    let mut to = reqwest::Url::parse("http://localhost").expect("a URL");
    to.set_path(&format!(
        "/api/auth/oauth/{}/callback",
        tylix_mail::mime::encode_uri_component(&provider)
    ));
    let raw = String::from_utf8_lossy(&raw[..raw.len().min(16384)]).into_owned();
    let mut form = reqwest::Url::parse("http://localhost").expect("a URL");
    form.set_query(Some(&raw));
    for key in ["code", "state", "error"] {
        if let Some((_, value)) = form.query_pairs().find(|(k, v)| k == key && !v.is_empty()) {
            to.query_pairs_mut().append_pair(key, &value);
        }
    }
    let location = format!("{}?{}", to.path(), to.query().unwrap_or_default());
    let mut res = reply(StatusCode::SEE_OTHER, None, Vec::new());
    if let Ok(value) = HeaderValue::from_str(&location) {
        res.headers_mut().insert(header::LOCATION, value);
    }
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(res)
}
