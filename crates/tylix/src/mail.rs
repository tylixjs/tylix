//! Mail from a Tylix app (`rfcs/0001-rust-backend.md`, step R5), as
//! `Mail.send()` sends it in Node: `MAIL_DRIVER` and friends pick the
//! transport (see [`tylix_mail`]), views are `resources/mail/<view>.html`
//! (embedded in a release binary), and every send is recorded in the
//! `mail_logs` table that `/dev/mail` and `tylix tinker` read.
//!
//! ```ignore
//! async fn invite(ctx: Ctx, Body(body): Body<Invite>) -> Result<StatusCode, Error> {
//!     ctx.mail()?
//!         .send(Message::new().to(&body.email).subject("You're invited").view("invite", json!({ "url": url })))
//!         .await?;
//!     Ok(StatusCode::NO_CONTENT)
//! }
//! ```

use std::sync::Arc;

use serde_json::Value;
use tylix_core::Env;
use tylix_db::{Db, row};
use tylix_mail::{Mailer, Normalized, SendHook, ViewLoader};
use tylix_pages::Pack;

pub use tylix_mail::{Attachment, MailConfig, MailError, Message, Sent, Transport};

// The views `tylix make:auth` writes, for an app that has none of its own.
const BUILT_IN: &[(&str, &str)] = &[
    ("verify-email.html", include_str!("auth/views/verify-email.html")),
    ("reset-password.html", include_str!("auth/views/reset-password.html")),
    ("magic-link.html", include_str!("auth/views/magic-link.html")),
    ("security-notice.html", include_str!("auth/views/security-notice.html")),
];

/// Views: the release binary's pack, else `resources/mail` on disk, else
/// the built-in auth views.
pub(crate) fn views(pack: Option<Arc<Pack>>, base_dir: std::path::PathBuf) -> ViewLoader {
    let disk = tylix_mail::views_from_dir(base_dir.join("resources").join("mail"));
    Arc::new(move |file: &str| {
        if let Some(pack) = &pack
            && let Some(bytes) = pack.read(&format!("mail/{file}"))?
        {
            return Ok(Some(String::from_utf8_lossy(&bytes).into_owned()));
        }
        if let Some(text) = disk(file)? {
            return Ok(Some(text));
        }
        Ok(BUILT_IN
            .iter()
            .find(|(name, _)| *name == file)
            .map(|(_, t)| t.to_string()))
    })
}

// Mail.js's record(): a mail_logs row per send, sent or failed. A logging
// failure (no mail_logs table yet) never changes the send's outcome.
fn record(db: Db) -> SendHook {
    Arc::new(
        move |msg: Normalized, driver: &'static str, outcome: Result<String, String>| {
            let db = db.clone();
            Box::pin(async move {
                let recipient = msg
                    .recipients()
                    .map(|a| a.address.clone())
                    .collect::<Vec<_>>()
                    .join(", ");
                // The /dev/mail pages pick links out of this text, so "&" stays plain.
                let body = if msg.html.is_empty() { &msg.text } else { &msg.html }.replace("&amp;", "&");
                let (status, error) = match outcome {
                    Ok(status) => (status, Value::Null),
                    Err(err) => ("failed".to_string(), Value::from(err)),
                };
                let result = db
                    .table("mail_logs")
                    .create(row! {
                        "recipient" => recipient,
                        "subject" => msg.subject.clone(),
                        "body" => body,
                        "driver" => driver,
                        "status" => status,
                        "error" => error,
                    })
                    .await;
                if let Err(err) = result {
                    tracing::error!("[mail] could not write mail log: {}", err.message());
                }
            })
        },
    )
}

/// The app's mailer.
pub(crate) fn mailer(env: &Env, db: Option<&Db>, pack: Option<Arc<Pack>>, base_dir: std::path::PathBuf) -> Mailer {
    let mut mailer = Mailer::from_env(env).views(views(pack, base_dir));
    if let Some(db) = db {
        mailer = mailer.on_send(record(db.clone()));
    }
    mailer
}

#[cfg(test)]
mod tests {
    // The built-in views are copies of @tylix/auth's: they must not drift.
    #[test]
    fn built_in_views_match_make_auth() {
        let templates =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/auth/src/generators/templates");
        for (file, text) in super::BUILT_IN {
            let source = templates.join(file.replace(".html", "-view.html"));
            if let Ok(node) = std::fs::read_to_string(&source) {
                assert_eq!(
                    &node,
                    text,
                    "crates/tylix/src/auth/views/{file} differs from {}",
                    source.display()
                );
            }
        }
    }
}
