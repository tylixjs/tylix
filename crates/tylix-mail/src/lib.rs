//! Mail for the Rust backend (`rfcs/0001-rust-backend.md`, step R5): the
//! same settings, views, messages and transports as `@tylix/mail`.
//!
//! ```ignore
//! let mailer = Mailer::from_env(&env, views);
//! mailer.send(Message::new()
//!     .to("ada@example.com")
//!     .subject("Welcome")
//!     .view("welcome", json!({ "name": "Ada" }))).await?;
//! ```
//!
//! | `MAIL_DRIVER` | Settings |
//! |---|---|
//! | `log` (default) | prints the message |
//! | `smtp` | `MAIL_HOST`, `MAIL_PORT` (587), `MAIL_USER`, `MAIL_PASSWORD`, `MAIL_SECURE` |
//! | `resend`, `sendgrid`, `postmark` | `MAIL_API_KEY` |
//! | `mailgun` | `MAIL_API_KEY`, `MAIL_DOMAIN`, `MAIL_REGION` (`us`/`eu`) |
//! | `ses` | `MAIL_REGION` (or `AWS_REGION`), `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` |
//! | `memory` | keeps messages in memory (tests) |
//!
//! `MAIL_FROM` is the sender (default `noreply@example.com`). Views are
//! `resources/mail/<view>.html` (and `.txt`), rendered by [`template`].

pub mod mime;
pub mod template;
mod transports;

use std::sync::{Arc, Mutex};

use serde_json::{Map, Value};
use tylix_core::Env;

pub use mime::{Address, Attachment, Mime, Normalized, build_mime, format_address, html_to_text};
pub use template::{TemplateError, escape_html, render_template};
pub use transports::Transport;

/// Why a message wasn't sent.
#[derive(Debug, Clone)]
pub enum MailError {
    /// The message itself can't be sent (no recipient, a bad address).
    Invalid(String),
    /// Its view failed to render.
    Template(String),
    /// The transport is misconfigured (a missing API key).
    Config(String),
    /// The provider or SMTP server refused it, or couldn't be reached.
    Transport(String),
}

impl std::fmt::Display for MailError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            MailError::Invalid(m) | MailError::Template(m) | MailError::Config(m) | MailError::Transport(m) => {
                f.write_str(m)
            }
        }
    }
}

impl std::error::Error for MailError {}

/// A message to send. `to`, `subject` and either a view or a body.
#[derive(Debug, Clone, Default)]
pub struct Message {
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub bcc: Vec<String>,
    pub from: Option<String>,
    pub reply_to: Vec<String>,
    pub subject: String,
    pub view: Option<String>,
    pub data: Value,
    pub html: Option<String>,
    pub text: Option<String>,
    pub headers: Vec<(String, String)>,
    pub attachments: Vec<Attachment>,
    pub tags: Map<String, Value>,
}

impl Message {
    pub fn new() -> Self {
        Self {
            data: Value::Object(Map::new()),
            ..Self::default()
        }
    }
    pub fn to(mut self, address: impl Into<String>) -> Self {
        self.to.push(address.into());
        self
    }
    pub fn cc(mut self, address: impl Into<String>) -> Self {
        self.cc.push(address.into());
        self
    }
    pub fn bcc(mut self, address: impl Into<String>) -> Self {
        self.bcc.push(address.into());
        self
    }
    pub fn from(mut self, address: impl Into<String>) -> Self {
        self.from = Some(address.into());
        self
    }
    pub fn reply_to(mut self, address: impl Into<String>) -> Self {
        self.reply_to.push(address.into());
        self
    }
    pub fn subject(mut self, subject: impl Into<String>) -> Self {
        self.subject = subject.into();
        self
    }
    /// `resources/mail/<view>.html` (and `.txt` when there is one).
    pub fn view(mut self, view: impl Into<String>, data: Value) -> Self {
        self.view = Some(view.into());
        self.data = data;
        self
    }
    pub fn html(mut self, html: impl Into<String>) -> Self {
        self.html = Some(html.into());
        self
    }
    pub fn text(mut self, text: impl Into<String>) -> Self {
        self.text = Some(text.into());
        self
    }
    pub fn header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }
    pub fn attach(mut self, attachment: Attachment) -> Self {
        self.attachments.push(attachment);
        self
    }
    pub fn tag(mut self, name: impl Into<String>, value: impl Into<Value>) -> Self {
        self.tags.insert(name.into(), value.into());
        self
    }
}

/// Reads a view's file (`welcome.html`, `welcome.txt`): `Ok(None)` when
/// it doesn't exist.
pub type ViewLoader = Arc<dyn Fn(&str) -> std::io::Result<Option<String>> + Send + Sync>;

/// Views from a folder on disk (`resources/mail`).
pub fn views_from_dir(dir: impl Into<std::path::PathBuf>) -> ViewLoader {
    let dir = dir.into();
    Arc::new(move |file: &str| match std::fs::read_to_string(dir.join(file)) {
        Ok(text) => Ok(Some(text)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    })
}

/// The outcome of a send.
#[derive(Debug, Clone)]
pub struct Sent {
    /// `sent`, or `captured` for the log and memory drivers.
    pub status: String,
    /// The provider's message id.
    pub id: Option<String>,
    /// The transport's name (`log`, `smtp`, ...).
    pub transport: &'static str,
    pub message: Normalized,
}

/// Called (and awaited) after every send attempt, with the message, the
/// transport's name and the status or error: the app records `mail_logs`
/// rows with it, as Node's `onSent`/`onError` do.
pub type SendHook = Arc<
    dyn Fn(
            Normalized,
            &'static str,
            Result<String, String>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
        + Send
        + Sync,
>;

/// The mail settings `.env` and `tylix.config` describe.
#[derive(Debug, Clone, Default)]
pub struct MailConfig {
    pub driver: String,
    pub from: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    pub secure: bool,
    pub api_key: String,
    pub domain: String,
    pub region: String,
    pub message_stream: Option<String>,
    pub configuration_set: Option<String>,
    pub aws_access_key_id: String,
    pub aws_secret_access_key: String,
    pub aws_session_token: Option<String>,
}

impl MailConfig {
    /// `MAIL_*` (and the standard `AWS_*` variables for SES), with
    /// `loadConfig`'s defaults.
    pub fn from_env(env: &Env) -> Self {
        let get = |k: &str| env.get_non_empty(k).unwrap_or_default();
        Self {
            driver: env.get_non_empty("MAIL_DRIVER").unwrap_or_else(|| "log".into()),
            from: env
                .get_non_empty("MAIL_FROM")
                .unwrap_or_else(|| "noreply@example.com".into()),
            host: get("MAIL_HOST"),
            port: env
                .get_non_empty("MAIL_PORT")
                .and_then(|p| p.trim().parse().ok())
                .unwrap_or(587),
            user: get("MAIL_USER"),
            password: env.get("MAIL_PASSWORD").unwrap_or_default(),
            secure: matches!(env.get_non_empty("MAIL_SECURE").as_deref(), Some("true" | "1")),
            api_key: get("MAIL_API_KEY"),
            domain: get("MAIL_DOMAIN"),
            region: env
                .get_non_empty("MAIL_REGION")
                .or_else(|| env.get_non_empty("AWS_REGION"))
                .or_else(|| env.get_non_empty("AWS_DEFAULT_REGION"))
                .unwrap_or_default(),
            message_stream: env.get_non_empty("MAIL_MESSAGE_STREAM"),
            configuration_set: env.get_non_empty("MAIL_CONFIGURATION_SET"),
            aws_access_key_id: get("AWS_ACCESS_KEY_ID"),
            aws_secret_access_key: get("AWS_SECRET_ACCESS_KEY"),
            aws_session_token: env.get_non_empty("AWS_SESSION_TOKEN"),
        }
    }
}

/// Sends mail. Cheap to clone.
#[derive(Clone)]
pub struct Mailer {
    transport: Arc<Transport>,
    from: String,
    views: Option<ViewLoader>,
    on_send: Option<SendHook>,
    fake: Arc<Mutex<Option<Vec<Normalized>>>>,
}

impl std::fmt::Debug for Mailer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Mailer")
            .field("transport", &self.transport.name())
            .finish()
    }
}

impl Mailer {
    /// A mailer over `transport`, sending from `from` by default.
    pub fn new(transport: Transport, from: impl Into<String>) -> Self {
        Self {
            transport: Arc::new(transport),
            from: from.into(),
            views: None,
            on_send: None,
            fake: Arc::new(Mutex::new(None)),
        }
    }

    /// The mailer the settings describe (`MAIL_DRIVER`, ...). A transport
    /// that is missing a setting fails on send, with a message naming it.
    pub fn from_config(config: &MailConfig) -> Self {
        Self::new(Transport::from_config(config), config.from.clone())
    }

    pub fn from_env(env: &Env) -> Self {
        Self::from_config(&MailConfig::from_env(env))
    }

    /// Where views are read from.
    pub fn views(mut self, views: ViewLoader) -> Self {
        self.views = Some(views);
        self
    }

    /// Called after every send (sent or failed).
    pub fn on_send(mut self, hook: SendHook) -> Self {
        self.on_send = Some(hook);
        self
    }

    pub fn transport_name(&self) -> &'static str {
        self.transport.name()
    }

    /// `Mail.fake()`: from now on messages are kept, not sent. Read them
    /// with [`Mailer::sent`].
    pub fn fake(&self) {
        *self.fake.lock().expect("mail fake") = Some(Vec::new());
    }

    /// The messages kept since [`Mailer::fake`].
    pub fn sent(&self) -> Vec<Normalized> {
        self.fake.lock().expect("mail fake").clone().unwrap_or_default()
    }

    fn render(&self, view: &str, data: &Value) -> Result<(String, Option<String>), MailError> {
        if view.starts_with("..") || view.contains("/..") || view.contains("\\..") {
            return Err(MailError::Invalid(format!("Invalid mail view \"{view}\"")));
        }
        let Some(views) = &self.views else {
            return Err(MailError::Config(format!(
                "Message uses view \"{view}\" but the mailer has no views"
            )));
        };
        let read = |file: &str| views(file).map_err(|e| MailError::Template(format!("{file}: {e}")));
        let html_file = format!("{view}.html");
        let html = read(&html_file)?
            .ok_or_else(|| MailError::Template(format!("Mail view resources/mail/{html_file} doesn't exist.")))?;
        let html = render_template(&html, data, &html_file).map_err(|e| MailError::Template(e.0))?;
        let text_file = format!("{view}.txt");
        let text = match read(&text_file)? {
            Some(t) => Some(render_template(&t, data, &text_file).map_err(|e| MailError::Template(e.0))?),
            None => None,
        };
        Ok((html, text))
    }

    /// The message with its view rendered and defaults applied; nothing
    /// sent.
    pub fn prepare(&self, message: Message) -> Result<Normalized, MailError> {
        let (mut html, mut text) = (message.html, message.text);
        if let Some(view) = &message.view {
            let (h, t) = self.render(view, &message.data)?;
            html = html.or(Some(h));
            text = text.or(t);
        }
        let from = message.from.unwrap_or_else(|| self.from.clone());
        let mut normalized = Normalized::check(mime::Parts {
            from: &from,
            to: &message.to,
            cc: &message.cc,
            bcc: &message.bcc,
            reply_to: &message.reply_to,
            subject: &message.subject,
            html,
            text,
            headers: &message.headers,
        })?;
        normalized.attachments = message.attachments;
        normalized.tags = message.tags;
        normalized.data = message.view.is_some().then_some(message.data);
        normalized.view = message.view;
        Ok(normalized)
    }

    /// The complete `.eml` text of a message.
    pub fn preview(&self, message: Message) -> Result<(Normalized, String), MailError> {
        let normalized = self.prepare(message)?;
        let raw = build_mime(&normalized).raw;
        Ok((normalized, raw))
    }

    /// Sends a message.
    pub async fn send(&self, message: Message) -> Result<Sent, MailError> {
        let normalized = self.prepare(message)?;
        if let Some(kept) = self.fake.lock().expect("mail fake").as_mut() {
            kept.push(normalized.clone());
            return Ok(Sent {
                status: "captured".into(),
                id: Some(format!("fake-{}", kept.len())),
                transport: "fake",
                message: normalized,
            });
        }
        let name = self.transport.name();
        match self.transport.send(&normalized).await {
            Ok((status, id)) => {
                if let Some(hook) = &self.on_send {
                    hook(normalized.clone(), name, Ok(status.clone())).await;
                }
                Ok(Sent {
                    status,
                    id,
                    transport: name,
                    message: normalized,
                })
            }
            Err(err) => {
                if let Some(hook) = &self.on_send {
                    hook(normalized.clone(), name, Err(err.to_string())).await;
                }
                Err(err)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn views() -> ViewLoader {
        Arc::new(|file: &str| {
            Ok(match file {
                "welcome.html" => Some("<p>Hi {{ name }}, <a href=\"{{ url }}\">start</a></p>".to_string()),
                _ => None,
            })
        })
    }

    #[tokio::test]
    async fn views_defaults_and_the_memory_transport() {
        let mailer = Mailer::new(Transport::memory(), "App <app@example.com>").views(views());
        let sent = mailer
            .send(
                Message::new()
                    .to("Ada <ada@example.com>")
                    .subject("Welcome")
                    .view("welcome", json!({ "name": "Ada", "url": "https://x.io/?a=1&b=2" })),
            )
            .await
            .unwrap();
        assert_eq!(sent.status, "captured");
        assert_eq!(
            sent.message.html,
            "<p>Hi Ada, <a href=\"https://x.io/?a=1&amp;b=2\">start</a></p>"
        );
        assert_eq!(sent.message.text, "Hi Ada, start (https://x.io/?a=1&b=2)");
        assert_eq!(sent.message.from.address, "app@example.com");
        let Transport::Memory(kept) = &*mailer.transport else {
            panic!()
        };
        assert_eq!(kept.lock().unwrap().len(), 1);

        let err = mailer
            .send(Message::new().to("a@b.io").view("missing", json!({})))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("resources/mail/missing.html"), "{err}");
        assert!(mailer.send(Message::new().subject("x")).await.is_err(), "no recipient");

        mailer.fake();
        mailer.send(Message::new().to("b@b.io").html("<b>x</b>")).await.unwrap();
        assert_eq!(mailer.sent().len(), 1);
        assert_eq!(kept.lock().unwrap().len(), 1, "fake messages aren't sent");
    }

    #[test]
    fn mime_layout() {
        let mailer = Mailer::new(Transport::memory(), "app@example.com");
        let (_, raw) = mailer
            .preview(
                Message::new()
                    .to("a@x.io")
                    .bcc("hidden@x.io")
                    .subject("Café")
                    .html("<b>hi</b>")
                    .attach(Attachment::new("r.pdf", b"%PDF".to_vec())),
            )
            .unwrap();
        assert!(raw.starts_with("From: app@example.com\r\nTo: a@x.io\r\nSubject: =?UTF-8?B?Q2Fmw6k=?=\r\nDate: "));
        assert!(!raw.contains("hidden@x.io"), "bcc stays out of the headers");
        assert!(raw.contains("Content-Type: multipart/mixed; boundary=\"tylix-"));
        assert!(raw.contains("Content-Type: multipart/alternative; boundary=\"tylix-"));
        assert!(raw.contains("Content-Disposition: attachment; filename=\"r.pdf\""));
        assert!(raw.ends_with("--\r\n"));
    }
}
