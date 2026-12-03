use std::fmt;

use crate::status::status_text;

/// An error that already knows its HTTP status, like `HttpError` /
/// `abort()` in `@tylix/core`. Return it from a handler and the server
/// answers with that status: JSON (`{"error": ...}`) for API clients, the
/// app's error page (`app/pages/errors/<status>.tyx`) for browsers.
///
/// ```
/// use tylix_core::HttpError;
/// let err = HttpError::new(503).header("Retry-After", "120");
/// assert_eq!(err.status(), 503);
/// ```
///
/// 4xx messages are shown to the visitor, so keep secrets out of them. A
/// 5xx message is only shown when [`HttpError::expose`] is set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpError {
    status: u16,
    message: Option<String>,
    expose: bool,
    headers: Vec<(String, String)>,
}

impl HttpError {
    /// An error with this status. Anything that isn't 400-599 becomes 500.
    pub fn new(status: u16) -> Self {
        let status = if (400..=599).contains(&status) { status } else { 500 };
        Self {
            status,
            message: None,
            expose: status < 500,
            headers: Vec::new(),
        }
    }

    /// Sets the message (shown to the visitor for 4xx, see [`HttpError::expose`]).
    pub fn message(mut self, message: impl Into<String>) -> Self {
        self.message = Some(message.into());
        self
    }

    /// Whether the message may be shown to the visitor (default: 4xx only).
    pub fn expose(mut self, expose: bool) -> Self {
        self.expose = expose;
        self
    }

    /// Adds a response header (`Retry-After`, `WWW-Authenticate`, ...).
    pub fn header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    pub fn status(&self) -> u16 {
        self.status
    }

    pub fn headers(&self) -> &[(String, String)] {
        &self.headers
    }

    /// The message the visitor may see: the one given, when exposed.
    pub fn shown_message(&self) -> Option<&str> {
        if self.expose { self.message.as_deref() } else { None }
    }
}

impl fmt::Display for HttpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.message {
            Some(message) => f.write_str(message),
            None => f.write_str(status_text(self.status).unwrap_or("Error")),
        }
    }
}

impl std::error::Error for HttpError {}

/// `.or_abort(404)?`: a missing value as an [`HttpError`].
///
/// ```
/// use tylix_core::{HttpError, OrAbort};
/// fn find(id: i64) -> Option<&'static str> { (id == 1).then_some("post") }
/// fn show(id: i64) -> Result<&'static str, HttpError> {
///     find(id).or_abort(404)
/// }
/// assert_eq!(show(2).unwrap_err().status(), 404);
/// ```
pub trait OrAbort<T> {
    fn or_abort(self, status: u16) -> Result<T, HttpError>;
    fn or_abort_with(self, status: u16, message: &str) -> Result<T, HttpError>;
}

impl<T> OrAbort<T> for Option<T> {
    fn or_abort(self, status: u16) -> Result<T, HttpError> {
        self.ok_or_else(|| HttpError::new(status))
    }
    fn or_abort_with(self, status: u16, message: &str) -> Result<T, HttpError> {
        self.ok_or_else(|| HttpError::new(status).message(message))
    }
}

/// Returns early with an [`HttpError`]:
///
/// ```
/// # use tylix_core::{abort, HttpError};
/// fn show(found: bool) -> Result<(), HttpError> {
///     if !found {
///         abort!(404);
///     }
///     abort!(403, "This post isn't yours.");
/// }
/// assert_eq!(show(false).unwrap_err().status(), 404);
/// ```
#[macro_export]
macro_rules! abort {
    ($status:expr) => {
        return ::core::result::Result::Err($crate::HttpError::new($status).into())
    };
    ($status:expr, $message:expr) => {
        return ::core::result::Result::Err($crate::HttpError::new($status).message($message).into())
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn statuses_outside_errors_become_500() {
        assert_eq!(HttpError::new(200).status(), 500);
        assert_eq!(HttpError::new(404).status(), 404);
    }

    #[test]
    fn server_error_messages_are_hidden_unless_exposed() {
        assert_eq!(HttpError::new(403).message("no").shown_message(), Some("no"));
        assert_eq!(HttpError::new(500).message("db down").shown_message(), None);
        assert_eq!(
            HttpError::new(500).message("db down").expose(true).shown_message(),
            Some("db down")
        );
    }
}
