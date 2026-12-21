use std::fmt;
use std::panic::Location;

use crate::trace::{self, Trace};

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use tylix_core::HttpError;

/// What went wrong in a request. The server turns it into the final
/// response (JSON or the app's error page) once the handler returns, since
/// only it knows whether a browser is asking.
#[derive(Debug, Clone)]
pub(crate) enum Failure {
    /// `abort(403)` and friends: a chosen status.
    Http(HttpError),
    /// A URL with a bad `%` escape in a route param: `400`.
    BadRequest,
    /// A crash (an error or a panic): `500`, logged. With `APP_DEBUG`, where
    /// it happened (crate::trace).
    Internal(String, Option<Box<Trace>>),
    /// A JSON answer chosen by the handler (`422` validation errors).
    Json(u16, serde_json::Value),
}

/// The error type handlers return: an [`HttpError`] keeps its status;
/// anything else is a `500` whose details are logged, not shown.
///
/// ```ignore
/// async fn show(Path(id): Path<i64>) -> Result<Json<Post>, Error> {
///     let post = find(id).await?;            // any error: 500
///     let post = post.ok_or(HttpError::new(404))?;
///     Ok(Json(post))
/// }
/// ```
pub struct Error(pub(crate) Failure);

impl fmt::Debug for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.0 {
            Failure::Http(err) => write!(f, "{} {err}", err.status()),
            Failure::BadRequest => f.write_str("400 Bad request"),
            Failure::Internal(message, _) => f.write_str(message),
            Failure::Json(status, body) => write!(f, "{status} {body}"),
        }
    }
}

impl<E: std::error::Error + Send + Sync + 'static> From<E> for Error {
    // The caller is the `?` that converted the error: where it is placed.
    #[track_caller]
    fn from(err: E) -> Self {
        let at = Location::caller();
        let boxed: Box<dyn std::error::Error + Send + Sync> = Box::new(err);
        match boxed.downcast::<HttpError>() {
            Ok(http) => Error(Failure::Http(*http)),
            Err(other) => Error(Failure::Internal(
                other.to_string(),
                trace::here(std::any::type_name::<E>(), at).map(Box::new),
            )),
        }
    }
}

impl Error {
    /// A crash with this message (logged; shown only with `APP_DEBUG`).
    #[track_caller]
    pub fn internal(message: impl Into<String>) -> Self {
        Error(Failure::Internal(
            message.into(),
            trace::here("Error", Location::caller()).map(Box::new),
        ))
    }

    /// Answers `status` with this JSON body, as
    /// `res.status(status).json(body)` does in a Node controller.
    pub fn json(status: u16, body: serde_json::Value) -> Self {
        Error(Failure::Json(status, body))
    }

    /// `422 { "errors": { field: [message] } }`, the shape forms read:
    /// `Error::validation([("title", "Give the post a title.")])`.
    pub fn validation<'a>(errors: impl IntoIterator<Item = (&'a str, &'a str)>) -> Self {
        let mut map = serde_json::Map::new();
        for (field, message) in errors {
            map.insert(field.to_string(), serde_json::json!([message]));
        }
        Self::json(422, serde_json::json!({ "errors": map }))
    }
}

pub(crate) fn failure_response(failure: Failure) -> Response {
    let status = match &failure {
        Failure::Http(e) => StatusCode::from_u16(e.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        Failure::BadRequest => StatusCode::BAD_REQUEST,
        Failure::Internal(..) => StatusCode::INTERNAL_SERVER_ERROR,
        Failure::Json(status, _) => StatusCode::from_u16(*status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
    };
    let mut res = status.into_response();
    res.extensions_mut().insert(failure);
    res
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        failure_response(self.0)
    }
}
