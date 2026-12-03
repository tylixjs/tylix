//! Where messages go: the transports of `@tylix/mail`, with the same
//! requests to each provider.

use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use hmac::{Hmac, Mac};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::mime::{Address, Normalized, build_mime, format_address};
use crate::{MailConfig, MailError};

static HTTP: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .user_agent("tylix-mail")
        .build()
        .expect("HTTP client")
});

/// A transport and its settings.
#[derive(Debug)]
pub enum Transport {
    /// Prints each message (the default).
    Log,
    /// Keeps each message (newest last).
    Memory(Mutex<Vec<Normalized>>),
    Smtp {
        host: String,
        port: u16,
        secure: bool,
        user: String,
        password: String,
    },
    Resend {
        api_key: String,
        endpoint: String,
    },
    SendGrid {
        api_key: String,
        endpoint: String,
    },
    Postmark {
        server_token: String,
        message_stream: Option<String>,
        endpoint: String,
    },
    Mailgun {
        api_key: String,
        domain: String,
        endpoint: String,
    },
    Ses {
        region: String,
        access_key_id: String,
        secret_access_key: String,
        session_token: Option<String>,
        configuration_set: Option<String>,
        endpoint: String,
    },
    /// A transport missing a setting: every send fails with this message.
    Unusable(&'static str, String),
}

fn need(value: &str, provider: &str, name: &str) -> Result<(), String> {
    if value.is_empty() {
        Err(format!("The {provider} mail transport needs `{name}`"))
    } else {
        Ok(())
    }
}

impl Transport {
    pub fn memory() -> Self {
        Transport::Memory(Mutex::new(Vec::new()))
    }

    /// `transportFromConfig`.
    pub fn from_config(c: &MailConfig) -> Self {
        let driver = c.driver.as_str();
        let checked = |name: &'static str, check: Result<(), String>, t: Transport| match check {
            Ok(()) => t,
            Err(message) => Transport::Unusable(name, message),
        };
        match driver {
            "log" => Transport::Log,
            "memory" => Transport::memory(),
            "smtp" => checked(
                "smtp",
                need(&c.host, "smtp", "host (MAIL_HOST)"),
                Transport::Smtp {
                    host: c.host.clone(),
                    port: c.port,
                    secure: c.secure,
                    user: c.user.clone(),
                    password: c.password.clone(),
                },
            ),
            "resend" => checked(
                "resend",
                need(&c.api_key, "resend", "apiKey (MAIL_API_KEY)"),
                Transport::Resend {
                    api_key: c.api_key.clone(),
                    endpoint: "https://api.resend.com".into(),
                },
            ),
            "sendgrid" => checked(
                "sendgrid",
                need(&c.api_key, "sendgrid", "apiKey (MAIL_API_KEY)"),
                Transport::SendGrid {
                    api_key: c.api_key.clone(),
                    endpoint: "https://api.sendgrid.com".into(),
                },
            ),
            "postmark" => checked(
                "postmark",
                need(&c.api_key, "postmark", "serverToken (MAIL_API_KEY)"),
                Transport::Postmark {
                    server_token: c.api_key.clone(),
                    message_stream: c.message_stream.clone(),
                    endpoint: "https://api.postmarkapp.com".into(),
                },
            ),
            "mailgun" => checked(
                "mailgun",
                need(&c.api_key, "mailgun", "apiKey (MAIL_API_KEY)")
                    .and_then(|_| need(&c.domain, "mailgun", "domain (MAIL_DOMAIN)")),
                Transport::Mailgun {
                    api_key: c.api_key.clone(),
                    domain: c.domain.clone(),
                    endpoint: if c.region == "eu" {
                        "https://api.eu.mailgun.net".into()
                    } else {
                        "https://api.mailgun.net".into()
                    },
                },
            ),
            "ses" => checked(
                "ses",
                need(&c.region, "ses", "region (or AWS_REGION)")
                    .and_then(|_| need(&c.aws_access_key_id, "ses", "accessKeyId (or AWS_ACCESS_KEY_ID)"))
                    .and_then(|_| {
                        need(
                            &c.aws_secret_access_key,
                            "ses",
                            "secretAccessKey (or AWS_SECRET_ACCESS_KEY)",
                        )
                    }),
                Transport::Ses {
                    region: c.region.clone(),
                    access_key_id: c.aws_access_key_id.clone(),
                    secret_access_key: c.aws_secret_access_key.clone(),
                    session_token: c.aws_session_token.clone(),
                    configuration_set: c.configuration_set.clone(),
                    endpoint: format!("https://email.{}.amazonaws.com", c.region),
                },
            ),
            other => Transport::Unusable(
                "unknown",
                format!(
                    "Unknown mail driver \"{other}\". Use log, smtp, resend, sendgrid, postmark, mailgun, ses or memory."
                ),
            ),
        }
    }

    /// The name `mail_logs.driver` records.
    pub fn name(&self) -> &'static str {
        match self {
            Transport::Log => "log",
            Transport::Memory(_) => "memory",
            Transport::Smtp { .. } => "smtp",
            Transport::Resend { .. } => "resend",
            Transport::SendGrid { .. } => "sendgrid",
            Transport::Postmark { .. } => "postmark",
            Transport::Mailgun { .. } => "mailgun",
            Transport::Ses { .. } => "ses",
            Transport::Unusable(name, _) => name,
        }
    }

    /// Sends; returns `(status, provider id)`.
    pub(crate) async fn send(&self, msg: &Normalized) -> Result<(String, Option<String>), MailError> {
        match self {
            Transport::Log => {
                let to: Vec<String> = msg.recipients().map(format_address).collect();
                let files = if msg.attachments.is_empty() {
                    String::new()
                } else {
                    format!(
                        "\n   Attachments: {}",
                        msg.attachments
                            .iter()
                            .map(|a| a.filename.as_str())
                            .collect::<Vec<_>>()
                            .join(", ")
                    )
                };
                let body = if msg.html.is_empty() { &msg.text } else { &msg.html };
                println!(
                    "\n📧 [mail:log] To: {}\n   Subject: {}{files}\n{body}\n",
                    to.join(", "),
                    msg.subject
                );
                Ok(("captured".into(), None))
            }
            Transport::Memory(kept) => {
                let mut kept = kept.lock().expect("memory transport");
                kept.push(msg.clone());
                Ok(("captured".into(), Some(format!("memory-{}", kept.len()))))
            }
            Transport::Unusable(_, message) => Err(MailError::Config(message.clone())),
            Transport::Smtp {
                host,
                port,
                secure,
                user,
                password,
            } => smtp(host, *port, *secure, user, password, msg).await,
            Transport::Resend { api_key, endpoint } => resend(api_key, endpoint, msg).await,
            Transport::SendGrid { api_key, endpoint } => sendgrid(api_key, endpoint, msg).await,
            Transport::Postmark {
                server_token,
                message_stream,
                endpoint,
            } => postmark(server_token, message_stream.as_deref(), endpoint, msg).await,
            Transport::Mailgun {
                api_key,
                domain,
                endpoint,
            } => mailgun(api_key, domain, endpoint, msg).await,
            Transport::Ses {
                region,
                access_key_id,
                secret_access_key,
                session_token,
                configuration_set,
                endpoint,
            } => {
                ses(
                    SesKeys {
                        region,
                        access_key_id,
                        secret_access_key,
                        session_token: session_token.as_deref(),
                    },
                    configuration_set.as_deref(),
                    endpoint,
                    msg,
                )
                .await
            }
        }
    }
}

// ---- SMTP --------------------------------------------------------------------

async fn smtp(
    host: &str,
    port: u16,
    secure: bool,
    user: &str,
    password: &str,
    msg: &Normalized,
) -> Result<(String, Option<String>), MailError> {
    use lettre::AsyncTransport;
    use lettre::address::Envelope;
    use lettre::transport::smtp::authentication::Credentials;
    use lettre::transport::smtp::client::{Tls, TlsParameters};

    let built = build_mime(msg);
    let failed = |e: &dyn std::fmt::Display| MailError::Transport(format!("SMTP {host}:{port}: {e}"));
    let params = TlsParameters::new(host.to_string()).map_err(|e| failed(&e))?;
    // Implicit TLS with MAIL_SECURE; STARTTLS (required) on 587; other
    // ports plain, as local test servers expect (SmtpClient's rules).
    let tls = if secure {
        Tls::Wrapper(params)
    } else if port == 587 {
        Tls::Required(params)
    } else {
        Tls::None
    };
    let mut builder = lettre::AsyncSmtpTransport::<lettre::Tokio1Executor>::builder_dangerous(host)
        .port(port)
        .tls(tls)
        .timeout(Some(Duration::from_secs(30)));
    if !user.is_empty() {
        builder = builder.credentials(Credentials::new(user.to_string(), password.to_string()));
    }
    let parse = |a: &str| {
        a.parse::<lettre::Address>()
            .map_err(|e| MailError::Invalid(format!("{a}: {e}")))
    };
    let envelope = Envelope::new(
        Some(parse(&built.envelope_from)?),
        built
            .envelope_to
            .iter()
            .map(|a| parse(a))
            .collect::<Result<Vec<_>, _>>()?,
    )
    .map_err(|e| MailError::Invalid(e.to_string()))?;
    builder
        .build()
        .send_raw(&envelope, built.raw.as_bytes())
        .await
        .map_err(|e| failed(&e))?;
    Ok(("sent".into(), Some(built.message_id)))
}

// ---- HTTP APIs ---------------------------------------------------------------

fn addr(a: &Address) -> String {
    format_address(a)
}

fn b64(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

// MailTransportError's message.
async fn request(
    provider: &str,
    req: reqwest::RequestBuilder,
) -> Result<(reqwest::header::HeaderMap, Value), MailError> {
    let res = req
        .send()
        .await
        .map_err(|e| MailError::Transport(format!("{provider} could not be reached: {e}")))?;
    let status = res.status();
    let headers = res.headers().clone();
    let raw = res.text().await.unwrap_or_default();
    let body = serde_json::from_str::<Value>(&raw).unwrap_or(Value::String(raw.clone()));
    if !status.is_success() {
        let detail = match &body {
            Value::Object(o) => o
                .get("message")
                .or_else(|| o.get("Message"))
                .or_else(|| o.get("errors").and_then(|e| e.get(0)).and_then(|e| e.get("message")))
                .or_else(|| o.get("error"))
                .map(|v| v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string()))
                .unwrap_or_default(),
            Value::String(s) => s.chars().take(300).collect(),
            _ => String::new(),
        };
        let detail = if detail.is_empty() {
            String::new()
        } else {
            format!(": {detail}")
        };
        return Err(MailError::Transport(format!(
            "{provider} rejected the message (HTTP {}){detail}",
            status.as_u16()
        )));
    }
    Ok((headers, body))
}

fn headers_map(msg: &Normalized) -> Map<String, Value> {
    msg.headers.iter().map(|(k, v)| (k.clone(), json!(v))).collect()
}

fn tag_text(v: &Value) -> String {
    v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string())
}

async fn resend(api_key: &str, endpoint: &str, msg: &Normalized) -> Result<(String, Option<String>), MailError> {
    let mut payload = Map::new();
    payload.insert("from".into(), json!(addr(&msg.from)));
    payload.insert("to".into(), json!(msg.to.iter().map(addr).collect::<Vec<_>>()));
    payload.insert("subject".into(), json!(msg.subject));
    if !msg.html.is_empty() {
        payload.insert("html".into(), json!(msg.html));
    }
    if !msg.text.is_empty() {
        payload.insert("text".into(), json!(msg.text));
    }
    if !msg.cc.is_empty() {
        payload.insert("cc".into(), json!(msg.cc.iter().map(addr).collect::<Vec<_>>()));
    }
    if !msg.bcc.is_empty() {
        payload.insert("bcc".into(), json!(msg.bcc.iter().map(addr).collect::<Vec<_>>()));
    }
    if !msg.reply_to.is_empty() {
        payload.insert(
            "reply_to".into(),
            json!(msg.reply_to.iter().map(addr).collect::<Vec<_>>()),
        );
    }
    if !msg.headers.is_empty() {
        payload.insert("headers".into(), Value::Object(headers_map(msg)));
    }
    if !msg.tags.is_empty() {
        let tags: Vec<Value> = msg
            .tags
            .iter()
            .map(|(name, value)| json!({ "name": name, "value": tag_text(value) }))
            .collect();
        payload.insert("tags".into(), json!(tags));
    }
    if !msg.attachments.is_empty() {
        let list: Vec<Value> = msg
            .attachments
            .iter()
            .map(|a| {
                let mut o =
                    json!({ "filename": a.filename, "content": b64(&a.content), "content_type": a.content_type });
                if let Some(cid) = &a.cid {
                    o["content_id"] = json!(cid);
                }
                o
            })
            .collect();
        payload.insert("attachments".into(), json!(list));
    }
    let (_, body) = request(
        "Resend",
        HTTP.post(format!("{endpoint}/emails"))
            .bearer_auth(api_key)
            .json(&Value::Object(payload)),
    )
    .await?;
    Ok((
        "sent".into(),
        body.get("id").and_then(Value::as_str).map(str::to_string),
    ))
}

fn person(a: &Address) -> Value {
    if a.name.is_empty() {
        json!({ "email": a.address })
    } else {
        json!({ "email": a.address, "name": a.name })
    }
}

async fn sendgrid(api_key: &str, endpoint: &str, msg: &Normalized) -> Result<(String, Option<String>), MailError> {
    let mut personalization = Map::new();
    for (key, list) in [("to", &msg.to), ("cc", &msg.cc), ("bcc", &msg.bcc)] {
        if !list.is_empty() {
            personalization.insert(key.into(), json!(list.iter().map(person).collect::<Vec<_>>()));
        }
    }
    let mut content = Vec::new();
    if !msg.text.is_empty() {
        content.push(json!({ "type": "text/plain", "value": msg.text }));
    }
    if !msg.html.is_empty() {
        content.push(json!({ "type": "text/html", "value": msg.html }));
    }
    let mut payload = json!({
        "personalizations": [personalization],
        "from": person(&msg.from),
        "subject": msg.subject,
        "content": content,
    });
    if !msg.reply_to.is_empty() {
        payload["reply_to_list"] = json!(msg.reply_to.iter().map(person).collect::<Vec<_>>());
    }
    if !msg.headers.is_empty() {
        payload["headers"] = Value::Object(headers_map(msg));
    }
    if !msg.tags.is_empty() {
        let args: Map<String, Value> = msg.tags.iter().map(|(k, v)| (k.clone(), json!(tag_text(v)))).collect();
        payload["custom_args"] = Value::Object(args);
    }
    if !msg.attachments.is_empty() {
        payload["attachments"] = json!(
            msg.attachments
                .iter()
                .map(|a| {
                    let mut o = json!({
                        "content": b64(&a.content),
                        "filename": a.filename,
                        "type": a.content_type,
                        "disposition": if a.cid.is_some() { "inline" } else { "attachment" },
                    });
                    if let Some(cid) = &a.cid {
                        o["content_id"] = json!(cid);
                    }
                    o
                })
                .collect::<Vec<_>>()
        );
    }
    let (headers, _) = request(
        "SendGrid",
        HTTP.post(format!("{endpoint}/v3/mail/send"))
            .bearer_auth(api_key)
            .json(&payload),
    )
    .await?;
    let id = headers
        .get("x-message-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    Ok(("sent".into(), id))
}

async fn postmark(
    token: &str,
    stream: Option<&str>,
    endpoint: &str,
    msg: &Normalized,
) -> Result<(String, Option<String>), MailError> {
    let list = |xs: &[Address]| -> Value {
        if xs.is_empty() {
            Value::Null
        } else {
            json!(xs.iter().map(addr).collect::<Vec<_>>().join(", "))
        }
    };
    let mut payload = Map::new();
    payload.insert("From".into(), json!(addr(&msg.from)));
    for (key, value) in [
        ("To", list(&msg.to)),
        ("Cc", list(&msg.cc)),
        ("Bcc", list(&msg.bcc)),
        ("ReplyTo", list(&msg.reply_to)),
    ] {
        if !value.is_null() {
            payload.insert(key.into(), value);
        }
    }
    payload.insert("Subject".into(), json!(msg.subject));
    if !msg.html.is_empty() {
        payload.insert("HtmlBody".into(), json!(msg.html));
    }
    if !msg.text.is_empty() {
        payload.insert("TextBody".into(), json!(msg.text));
    }
    if let Some(stream) = stream {
        payload.insert("MessageStream".into(), json!(stream));
    }
    if !msg.headers.is_empty() {
        payload.insert(
            "Headers".into(),
            json!(
                msg.headers
                    .iter()
                    .map(|(k, v)| json!({ "Name": k, "Value": v }))
                    .collect::<Vec<_>>()
            ),
        );
    }
    if let Some(tag) = msg.tags.get("tag") {
        payload.insert("Tag".into(), json!(tag_text(tag)));
    }
    let metadata: Map<String, Value> = msg
        .tags
        .iter()
        .filter(|(k, _)| *k != "tag")
        .map(|(k, v)| (k.clone(), json!(tag_text(v))))
        .collect();
    if !metadata.is_empty() {
        payload.insert("Metadata".into(), Value::Object(metadata));
    }
    if !msg.attachments.is_empty() {
        payload.insert(
            "Attachments".into(),
            json!(
                msg.attachments
                    .iter()
                    .map(|a| {
                        let mut o =
                            json!({ "Name": a.filename, "Content": b64(&a.content), "ContentType": a.content_type });
                        if let Some(cid) = &a.cid {
                            o["ContentID"] = json!(format!("cid:{cid}"));
                        }
                        o
                    })
                    .collect::<Vec<_>>()
            ),
        );
    }
    let (_, body) = request(
        "Postmark",
        HTTP.post(format!("{endpoint}/email"))
            .header("X-Postmark-Server-Token", token)
            .header("Accept", "application/json")
            .json(&Value::Object(payload)),
    )
    .await?;
    Ok((
        "sent".into(),
        body.get("MessageID").and_then(Value::as_str).map(str::to_string),
    ))
}

async fn mailgun(
    api_key: &str,
    domain: &str,
    endpoint: &str,
    msg: &Normalized,
) -> Result<(String, Option<String>), MailError> {
    use reqwest::multipart::{Form, Part};
    let mut form = Form::new().text("from", addr(&msg.from));
    for a in &msg.to {
        form = form.text("to", addr(a));
    }
    for a in &msg.cc {
        form = form.text("cc", addr(a));
    }
    for a in &msg.bcc {
        form = form.text("bcc", addr(a));
    }
    form = form.text("subject", msg.subject.clone());
    if !msg.text.is_empty() {
        form = form.text("text", msg.text.clone());
    }
    if !msg.html.is_empty() {
        form = form.text("html", msg.html.clone());
    }
    if !msg.reply_to.is_empty() {
        form = form.text(
            "h:Reply-To",
            msg.reply_to.iter().map(addr).collect::<Vec<_>>().join(", "),
        );
    }
    for (k, v) in &msg.headers {
        form = form.text(format!("h:{k}"), v.clone());
    }
    for (k, v) in &msg.tags {
        let name = if k == "tag" {
            "o:tag".to_string()
        } else {
            format!("v:{k}")
        };
        form = form.text(name, tag_text(v));
    }
    for a in &msg.attachments {
        let (field, name) = match &a.cid {
            // Inline images are matched by filename: <img src="cid:NAME">.
            Some(cid) => ("inline", cid.clone()),
            None => ("attachment", a.filename.clone()),
        };
        let part = Part::bytes(a.content.clone())
            .file_name(name)
            .mime_str(&a.content_type)
            .map_err(|e| MailError::Invalid(e.to_string()))?;
        form = form.part(field, part);
    }
    let url = format!("{endpoint}/v3/{}/messages", crate::mime::encode_uri_component(domain));
    let (_, body) = request(
        "Mailgun",
        HTTP.post(url).basic_auth("api", Some(api_key)).multipart(form),
    )
    .await?;
    Ok((
        "sent".into(),
        body.get("id").and_then(Value::as_str).map(str::to_string),
    ))
}

// ---- Amazon SES (API v2, raw MIME, Signature Version 4) ----------------------

struct SesKeys<'a> {
    region: &'a str,
    access_key_id: &'a str,
    secret_access_key: &'a str,
    session_token: Option<&'a str>,
}

fn hmac(key: &[u8], data: &str) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("any key length");
    mac.update(data.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

fn sha256_hex(data: &str) -> String {
    hex::encode(Sha256::digest(data.as_bytes()))
}

/// `signAwsRequest`: the headers (Authorization included) of a signed AWS
/// JSON request. `amz_date` is `20261202T093000Z`.
pub(crate) fn sign_aws(
    url: &reqwest::Url,
    body: &str,
    region: &str,
    service: &str,
    keys: (&str, &str, Option<&str>),
    amz_date: &str,
) -> Vec<(String, String)> {
    let (access_key_id, secret, token) = keys;
    let date = &amz_date[..8];
    let host = match url.port() {
        Some(p) => format!("{}:{p}", url.host_str().unwrap_or_default()),
        None => url.host_str().unwrap_or_default().to_string(),
    };
    let mut headers = vec![
        ("content-type".to_string(), "application/json".to_string()),
        ("host".to_string(), host),
        ("x-amz-date".to_string(), amz_date.to_string()),
    ];
    if let Some(token) = token {
        headers.push(("x-amz-security-token".into(), token.into()));
    }
    headers.sort();
    let names: Vec<&str> = headers.iter().map(|(n, _)| n.as_str()).collect();
    let canonical = [
        "POST".to_string(),
        url.path().to_string(),
        url.query().unwrap_or_default().to_string(),
        headers.iter().map(|(n, v)| format!("{n}:{v}\n")).collect::<String>(),
        names.join(";"),
        sha256_hex(body),
    ]
    .join("\n");
    let scope = format!("{date}/{region}/{service}/aws4_request");
    let to_sign = ["AWS4-HMAC-SHA256", amz_date, &scope, &sha256_hex(&canonical)].join("\n");
    let key = hmac(
        &hmac(&hmac(&hmac(format!("AWS4{secret}").as_bytes(), date), region), service),
        "aws4_request",
    );
    let signature = hex::encode(hmac(&key, &to_sign));
    headers.push((
        "authorization".into(),
        format!(
            "AWS4-HMAC-SHA256 Credential={access_key_id}/{scope}, SignedHeaders={}, Signature={signature}",
            names.join(";")
        ),
    ));
    headers.retain(|(n, _)| n != "host");
    headers
}

async fn ses(
    keys: SesKeys<'_>,
    configuration_set: Option<&str>,
    endpoint: &str,
    msg: &Normalized,
) -> Result<(String, Option<String>), MailError> {
    let built = build_mime(msg);
    let mut payload = json!({
        "Content": { "Raw": { "Data": b64(built.raw.as_bytes()) } },
        // Explicit destinations, so Bcc (not in the headers) is delivered.
        "Destination": {
            "ToAddresses": msg.to.iter().map(|a| a.address.clone()).collect::<Vec<_>>(),
            "CcAddresses": msg.cc.iter().map(|a| a.address.clone()).collect::<Vec<_>>(),
            "BccAddresses": msg.bcc.iter().map(|a| a.address.clone()).collect::<Vec<_>>(),
        },
    });
    if let Some(set) = configuration_set {
        payload["ConfigurationSetName"] = json!(set);
    }
    if !msg.tags.is_empty() {
        payload["EmailTags"] = json!(
            msg.tags
                .iter()
                .map(|(k, v)| json!({ "Name": k, "Value": tag_text(v) }))
                .collect::<Vec<_>>()
        );
    }
    let body = payload.to_string();
    let url = reqwest::Url::parse(&format!("{endpoint}/v2/email/outbound-emails"))
        .map_err(|e| MailError::Config(e.to_string()))?;
    let iso = tylix_core::time::now_iso();
    let amz_date = format!(
        "{}{}{}T{}{}{}Z",
        &iso[0..4],
        &iso[5..7],
        &iso[8..10],
        &iso[11..13],
        &iso[14..16],
        &iso[17..19]
    );
    let headers = sign_aws(
        &url,
        &body,
        keys.region,
        "ses",
        (keys.access_key_id, keys.secret_access_key, keys.session_token),
        &amz_date,
    );
    let mut req = HTTP.post(url).body(body);
    for (name, value) in headers {
        req = req.header(name, value);
    }
    let (_, res) = request("Amazon SES", req).await?;
    Ok((
        "sent".into(),
        res.get("MessageId").and_then(Value::as_str).map(str::to_string),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    // The same signature @tylix/mail's signAwsRequest computes for these
    // inputs (checked against the JS implementation).
    #[test]
    fn sigv4_matches_node() {
        let url = reqwest::Url::parse("https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails").unwrap();
        let headers = sign_aws(
            &url,
            "{}",
            "eu-west-1",
            "ses",
            ("AKIDEXAMPLE", "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", None),
            "20261202T093000Z",
        );
        let auth = &headers.iter().find(|(n, _)| n == "authorization").unwrap().1;
        assert_eq!(
            auth,
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261202/eu-west-1/ses/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=b6de4234d2c44eed504019b5618c268fc539efcf94213884e1b1c170e50f43cf"
        );
    }
}
