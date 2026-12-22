use crate::status_page_text::*;

/// Which icon and colour the built-in status page uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Success,
    Error,
    NotFound,
}

impl Tone {
    fn name(self) -> &'static str {
        match self {
            Tone::Success => "success",
            Tone::Error => "error",
            Tone::NotFound => "notfound",
        }
    }

    fn icon(self) -> &'static str {
        match self {
            Tone::Success => ICON_SUCCESS,
            Tone::Error => ICON_ERROR,
            Tone::NotFound => ICON_NOTFOUND,
        }
    }
}

/// The built-in page for a status a browser should see as a page: the
/// same document `renderStatusPage` in `@tylix/core` makes. It needs
/// nothing from the app, so it works when the app is what broke.
#[derive(Debug, Clone)]
pub struct StatusPage {
    pub title: String,
    pub message: String,
    pub tone: Tone,
    pub code: Option<String>,
    pub request_id: Option<String>,
    /// Buttons: (label, href). The first is the primary one.
    pub actions: Vec<(String, String)>,
    /// A button that posts, before the others: (label, action). For
    /// something opening the page must not do by itself.
    pub form: Option<(String, String)>,
}

impl StatusPage {
    pub fn new(title: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            title: title.into(),
            message: message.into(),
            tone: Tone::Error,
            code: None,
            request_id: None,
            actions: vec![("Go home".into(), "/".into())],
            form: None,
        }
    }

    pub fn render(&self) -> String {
        let mut buttons = String::new();
        if let Some((label, action)) = &self.form {
            buttons.push_str(&format!(
                "<form method=\"post\" action=\"{}\"><button class=\"btn btn-primary\" style=\"font-family:inherit;cursor:pointer\" type=\"submit\">{}</button></form>",
                esc(action),
                esc(label)
            ));
        }
        for (i, (label, href)) in self.actions.iter().enumerate() {
            buttons.push_str(&format!(
                "<a class=\"btn{}\" href=\"{}\">{}</a>",
                if i == 0 && self.form.is_none() {
                    " btn-primary"
                } else {
                    ""
                },
                esc(href),
                esc(label)
            ));
        }
        let code = match self.code.as_deref() {
            Some(code) if !code.is_empty() => format!("<p class=\"code\">{}</p>", esc(code)),
            _ => String::new(),
        };
        let reference = match self.request_id.as_deref() {
            Some(id) if !id.is_empty() => format!("<p class=\"ref\">Reference <code>{}</code></p>", esc(id)),
            _ => String::new(),
        };
        let title = esc(&self.title);
        [
            HEAD,
            &title,
            AFTER_TITLE,
            self.tone.name(),
            AFTER_TONE,
            self.tone.icon(),
            AFTER_ICON,
            &code,
            AFTER_CODE,
            &title,
            AFTER_H1,
            &esc(&self.message),
            AFTER_MESSAGE,
            &buttons,
            AFTER_BUTTONS,
            &reference,
            END,
        ]
        .concat()
    }
}

fn esc(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_and_omits_empty_parts() {
        let mut page = StatusPage::new("<b>", "a & b");
        page.tone = Tone::NotFound;
        let html = page.render();
        assert!(html.contains("<title>&lt;b&gt;</title>"));
        assert!(html.contains("<p class=\"msg\">a &amp; b</p>"));
        assert!(html.contains("tone-notfound"));
        assert!(!html.contains("class=\"code\""));
        assert!(!html.contains("Reference"));
        assert!(html.ends_with("</html>"));
    }
}
