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
