// The titles and messages error pages show, as STATUS_TEXT and
// STATUS_MESSAGE in packages/core/src/http/HttpError.js.

/// The short title for a status ("Access denied"), if it has its own.
pub fn status_text(status: u16) -> Option<&'static str> {
    Some(match status {
        400 => "Bad request",
        401 => "Sign in required",
        402 => "Payment required",
        403 => "Access denied",
        404 => "Page not found",
        405 => "Method not allowed",
        408 => "Request timed out",
        409 => "Conflict",
        410 => "Gone",
        413 => "Upload too large",
        419 => "Page expired",
        422 => "Unprocessable request",
        429 => "Too many requests",
        500 => "Something went wrong",
        501 => "Not implemented",
        502 => "Bad gateway",
        503 => "Service unavailable",
        504 => "Gateway timeout",
        _ => return None,
    })
}

/// What to tell the visitor for a status, if it has its own message.
pub fn status_message(status: u16) -> Option<&'static str> {
    Some(match status {
        400 => "The request couldn't be understood. Check the link and try again.",
        401 => "Sign in to see this page.",
        402 => "This needs an active plan.",
        403 => "You don't have permission to see this page.",
        404 => "The page you're looking for doesn't exist or has been moved.",
        405 => "This address doesn't accept that kind of request.",
        408 => "The request took too long. Please try again.",
        409 => "Something changed while you were working. Reload and try again.",
        410 => "This page has been removed.",
        413 => "What you sent is too large.",
        419 => "This page expired. Reload it and try again.",
        422 => "Some of what you sent isn't valid.",
        429 => "You're going a little fast. Wait a moment and try again.",
        500 => "The server hit an unexpected error. Please try again in a moment.",
        501 => "This isn't available yet.",
        502 => "A service this page depends on did not answer properly.",
        503 => "We're down for maintenance or overloaded. Please try again shortly.",
        504 => "A service this page depends on took too long to answer.",
        _ => return None,
    })
}

/// The title and message for an error page, for any status: the status's
/// own, else its family's (400 or 500). `message` replaces the message.
pub fn describe_status(status: u16, message: Option<&str>) -> (String, String) {
    let family = if status >= 500 { 500 } else { 400 };
    let title = status_text(status).or_else(|| status_text(family)).unwrap_or_default();
    let message = match message {
        Some(m) => m,
        None => status_message(status)
            .or_else(|| status_message(family))
            .unwrap_or_default(),
    };
    (title.to_string(), message.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_and_family_fallback() {
        assert_eq!(describe_status(403, None).0, "Access denied");
        assert_eq!(describe_status(418, None).0, "Bad request");
        assert_eq!(describe_status(599, None).0, "Something went wrong");
        assert_eq!(describe_status(503, Some("Back soon")).1, "Back soon");
    }
}
