//! Locale-prefixed page routes (contract/router/README.md, "Locale
//! prefixes"): `/fr/about` is the page `/about` in `fr`.

/// Whether the default locale has a prefix too.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocaleMode {
    /// `/about` (the default locale), `/fr/about`.
    ExceptDefault,
    /// `/en/about`, `/fr/about`.
    All,
}

/// The locales URLs may start with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalePrefix {
    pub locales: Vec<String>,
    pub default: String,
    pub mode: LocaleMode,
}

/// What a page request gets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Localized<P> {
    /// Serve the page (the matcher's answer) in this locale (`None`
    /// without locale settings).
    Page(P, Option<String>),
    /// Send the visitor here: status and Location.
    Redirect(u16, String),
}

impl LocalePrefix {
    /// `{ locale, rest }` when the path's first segment is one of the
    /// locales (exactly); `/fr` and `/fr/` give `/`.
    pub fn split<'a>(&'a self, raw_path: &'a str) -> Option<(&'a str, &'a str)> {
        let tail = raw_path.strip_prefix('/')?;
        let (first, rest) = match tail.find('/') {
            Some(at) => (&tail[..at], &tail[at..]),
            None => (tail, "/"),
        };
        self.locales
            .iter()
            .find(|l| l.as_str() == first)
            .map(|l| (l.as_str(), rest))
    }

    /// A path for `locale` (`/about` -> `/fr/about`, `/` -> `/fr`).
    pub fn localize(&self, path: &str, locale: &str) -> String {
        if !self.locales.iter().any(|l| l == locale)
            || (self.mode == LocaleMode::ExceptDefault && locale == self.default)
        {
            return path.to_string();
        }
        if path == "/" {
            format!("/{locale}")
        } else {
            format!("/{locale}{path}")
        }
    }
}

/// A Location from the request's own path, escaped as redirects escape one,
/// so a `\` that browsers read as `/` can never make it point off-site.
fn safe_location(path: &str, query: &str) -> String {
    let mut out = path
        .split('/')
        .map(|s| crate::text::encode_outside(s, false))
        .collect::<Vec<_>>()
        .join("/");
    if !query.is_empty() {
        out.push_str(&crate::text::encode_outside(query, true));
    }
    out
}

/// The answer for a page request, from `match_page` (the page matcher's
/// answer for a raw path). `None`: no page, the not-found lookup as before.
pub fn match_localized<P>(
    settings: Option<&LocalePrefix>,
    mut match_page: impl FnMut(&str) -> Option<P>,
    raw_path: &str,
    search: &str,
) -> Option<Localized<P>> {
    let query = if search.is_empty() || search == "?" {
        String::new()
    } else if search.starts_with('?') {
        search.to_string()
    } else {
        format!("?{search}")
    };
    let Some(settings) = settings else {
        return match_page(raw_path).map(|p| Localized::Page(p, None));
    };
    let split = settings.split(raw_path);
    if let Some((locale, rest)) = split
        && let Some(page) = match_page(rest)
    {
        if settings.mode == LocaleMode::ExceptDefault && locale == settings.default {
            return Some(Localized::Redirect(301, safe_location(rest, &query)));
        }
        return Some(Localized::Page(page, Some(locale.to_string())));
    }
    let page = match_page(raw_path)?;
    if split.is_none() && settings.mode == LocaleMode::All {
        let path = if raw_path == "/" { "" } else { raw_path };
        return Some(Localized::Redirect(
            302,
            safe_location(&format!("/{}{path}", settings.default), &query),
        ));
    }
    Some(Localized::Page(page, Some(settings.default.clone())))
}
