use std::sync::Arc;

use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::response::{IntoResponse, Response};
use tylix_core::Env;
use tylix_db::Db;
use tylix_http::{Error, RequestInfo};

use crate::shared::Shared;
use crate::store::Store;

/// A handler's view of the app: its database, store and settings, and
/// what the server knows about the request.
///
/// ```ignore
/// async fn index(ctx: Ctx) -> Result<Json<Vec<Row>>, Error> {
///     Ok(Json(ctx.db()?.table("posts").get().await?))
/// }
/// ```
#[derive(Debug, Clone)]
pub struct Ctx {
    shared: Arc<Shared>,
    pub request: RequestInfo,
}

impl Ctx {
    /// The app's database (`500` when DATABASE_DRIVER isn't usable).
    pub fn db(&self) -> Result<&Db, Error> {
        self.shared.db.as_ref().map_err(|e| Error::internal(e.clone()))
    }

    /// The app's store (STORE_DRIVER): counters and values shared by every
    /// process.
    pub fn store(&self) -> Result<&Store, Error> {
        self.shared
            .store
            .as_ref()
            .ok_or_else(|| Error::internal("the app's store isn't available"))
    }

    /// The settings from `.env` and the environment.
    pub fn env(&self) -> &Env {
        &self.shared.env
    }

    /// The context of a request, for a hook.
    pub(crate) fn of_request(shared: Arc<Shared>, request: RequestInfo) -> Self {
        Self { shared, request }
    }

    /// A context outside any request (a queued job).
    pub(crate) fn for_worker(shared: Arc<Shared>) -> Self {
        Self {
            shared,
            request: RequestInfo {
                id: String::new(),
                method: axum::http::Method::GET,
                path: String::new(),
                url: String::new(),
                ip: "worker".into(),
                secure: false,
                wants_html: false,
            },
        }
    }

    /// Where the app keeps files: `public/uploads`, or a bucket
    /// (`STORAGE_DRIVER`, contract/http/uploads.md).
    pub fn storage(&self) -> Result<&crate::storage::Storage, Error> {
        self.shared
            .storage
            .get_or_init(|| crate::storage::Storage::new(&self.shared.base_dir, |name| self.shared.env.get(name)))
            .as_ref()
            .map_err(|e| Error::internal(e.to_string()))
    }

    /// The app cache (in the store, shared with Node).
    pub fn cache(&self) -> Result<&crate::cache::Cache, Error> {
        self.shared
            .cache
            .as_ref()
            .ok_or_else(|| Error::internal("the app's store isn't available"))
    }

    /// Sends `data` to everyone on `channel` (whichever channel server runs).
    pub async fn broadcast(&self, channel: &str, data: &serde_json::Value) -> Result<(), Error> {
        Ok(crate::channels::broadcast(self.store()?, channel, data).await?)
    }

    /// Queues a job (`dispatch`), run by a Node or Rust worker.
    pub async fn dispatch(&self, job: &str, payload: serde_json::Value) -> Result<tylix_db::Row, Error> {
        Ok(crate::queue::dispatch(self.db()?, job, payload, crate::queue::Delay::none()).await?)
    }

    /// The app's mailer (`MAIL_DRIVER`; views in `resources/mail`).
    pub fn mail(&self) -> &tylix_mail::Mailer {
        &self.shared.mailer
    }

    /// The app's PDF and workbook renderer (the Node worker, started on
    /// first use).
    pub fn documents(&self) -> &crate::documents::Renderer {
        &self.shared.documents
    }

    /// Renders `doc` (a [`Pdf`](crate::documents::Pdf) or a
    /// [`Workbook`](crate::documents::Workbook)) and answers with it as a
    /// file to download, as `res.download()` does:
    ///
    /// ```ignore
    /// ctx.download(&pdf, "invoice.pdf").await
    /// ```
    pub async fn download(&self, doc: &impl crate::documents::Document, filename: &str) -> Result<Response, Error> {
        self.download_with(doc, filename, crate::DownloadOptions::default())
            .await
    }

    /// [`Ctx::download`] with options (`inline: true` shows it in the
    /// browser).
    pub async fn download_with(
        &self,
        doc: &impl crate::documents::Document,
        filename: &str,
        options: crate::DownloadOptions,
    ) -> Result<Response, Error> {
        let data = self.shared.documents.render(doc).await?;
        Ok(crate::download(data, filename, options))
    }

    /// Renders `doc` as a mail attachment.
    pub async fn attachment(
        &self,
        doc: &impl crate::documents::Document,
        filename: &str,
    ) -> Result<crate::mail::Attachment, Error> {
        let data = self.shared.documents.render(doc).await?;
        Ok(crate::mail::Attachment::new(filename, data))
    }

    fn permissions(&self) -> Result<&crate::permissions::Permissions, Error> {
        self.shared
            .permissions
            .as_ref()
            .ok_or_else(|| Error::internal("roles and permissions aren't set up: run `tylix make:permissions`"))
    }

    /// The signed-in user's roles and permissions.
    pub async fn access(&self, user: &crate::AuthUser) -> Result<crate::permissions::Access, Error> {
        Ok(self.permissions()?.access(&user.subject(), None).await?)
    }

    /// Whether the user may do `permission` (`permissions.can`).
    pub async fn can(&self, user: &crate::AuthUser, permission: &str) -> Result<bool, Error> {
        Ok(self.permissions()?.can(&user.subject(), permission, None).await?)
    }

    /// [`Ctx::can`] for one resource, asking the permission's rule.
    pub async fn can_on(
        &self,
        user: &crate::AuthUser,
        permission: &str,
        resource: &serde_json::Value,
    ) -> Result<bool, Error> {
        Ok(self
            .permissions()?
            .can(&user.subject(), permission, Some(resource))
            .await?)
    }

    /// `403` unless the user may do `permission`.
    pub async fn authorize(&self, user: &crate::AuthUser, permission: &str) -> Result<(), Error> {
        if self.can(user, permission).await? {
            Ok(())
        } else {
            Err(forbidden(permission))
        }
    }

    /// [`Ctx::can`] in a team: the team's grants and the global ones
    /// (`permissions.can(user, permission, { team })`).
    pub async fn can_in(&self, user: &crate::AuthUser, team: &str, permission: &str) -> Result<bool, Error> {
        let access = self.permissions()?.access(&user.subject(), Some(team)).await?;
        Ok(access.super_admin || access.allows(permission))
    }

    /// [`Ctx::authorize`] in a team.
    pub async fn authorize_in(&self, user: &crate::AuthUser, team: &str, permission: &str) -> Result<(), Error> {
        if self.can_in(user, team, permission).await? {
            Ok(())
        } else {
            Err(forbidden(permission))
        }
    }
}

fn forbidden(permission: &str) -> Error {
    Error::json(
        403,
        serde_json::json!({ "error": "You do not have permission to do that.", "required": permission }),
    )
}

impl<S: Send + Sync> FromRequestParts<S> for Ctx {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let shared = parts
            .extensions
            .get::<Arc<Shared>>()
            .cloned()
            .ok_or_else(|| Error::internal("Ctx outside a tylix::App").into_response())?;
        let request = RequestInfo::from_request_parts(parts, state)
            .await
            .unwrap_or_else(|never| match never {});
        Ok(Self { shared, request })
    }
}
