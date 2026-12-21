//! With `APP_DEBUG`, a crash's JSON answer carries where it happened, the
//! shape Node's debug payload has (packages/core/src/http/debug), so the
//! dev server's error page and overlay show the file, the code and the stack
//! for a Rust backend too:
//!
//! ```text
//! { "error": "...", "debug": { "status": 500, "name": "...", "message": "...",
//!   "runtime": "Rust", "frames": [{ "fn", "file", "line", "column", "kind" }] } }
//! ```
//!
//! An error turned into [`crate::Error`] by `?` is placed at that `?`
//! (`#[track_caller]` on `From`), with the stack at that moment. A panic is
//! placed where it panicked, by a panic hook. Nothing is captured without
//! `APP_DEBUG`.

use std::backtrace::Backtrace;
use std::cell::RefCell;
use std::panic::Location;
use std::sync::Once;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Value, json};

static ENABLED: AtomicBool = AtomicBool::new(false);
static HOOK: Once = Once::new();

thread_local! {
    static LAST_PANIC: RefCell<Option<Trace>> = const { RefCell::new(None) };
}

#[derive(Debug, Clone)]
pub(crate) struct Frame {
    function: String,
    file: String,
    line: u32,
    column: u32,
    kind: &'static str,
}

/// Where a crash happened.
#[derive(Debug, Clone)]
pub(crate) struct Trace {
    name: String,
    frames: Vec<Frame>,
}

/// Turns tracing on (the server does, with `APP_DEBUG`), and installs the
/// panic hook that records where a panic happened. The hook keeps the
/// previous one, so panics are still printed.
pub(crate) fn enable() {
    ENABLED.store(true, Ordering::Relaxed);
    HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if ENABLED.load(Ordering::Relaxed) {
                let mut frames = Vec::new();
                if let Some(at) = info.location() {
                    frames.push(frame_at("", at));
                }
                frames.extend(stack(&Backtrace::force_capture(), true));
                LAST_PANIC.with(|slot| {
                    *slot.borrow_mut() = Some(Trace {
                        name: "panic".into(),
                        frames,
                    })
                });
            }
            previous(info);
        }));
    });
}

/// The trace of the panic this thread just caught, if any.
pub(crate) fn take_panic() -> Option<Trace> {
    LAST_PANIC.with(|slot| slot.borrow_mut().take())
}

/// A trace for an error of type `name`, made at `at` (the `?` that
/// converted it). None without `APP_DEBUG`.
pub(crate) fn here(name: &str, at: &'static Location<'static>) -> Option<Trace> {
    if !ENABLED.load(Ordering::Relaxed) {
        return None;
    }
    let mut frames = vec![frame_at("", at)];
    frames.extend(stack(&Backtrace::force_capture(), false));
    Some(Trace {
        name: name.to_string(),
        frames,
    })
}

fn frame_at(function: &str, at: &Location<'_>) -> Frame {
    let file = at.file().to_string();
    Frame {
        function: function.to_string(),
        kind: kind_of(function, &file),
        file,
        line: at.line(),
        column: at.column(),
    }
}

fn kind_of(function: &str, file: &str) -> &'static str {
    let internal = file.starts_with("/rustc/")
        || file.contains("/library/std/")
        || file.contains("/library/core/")
        || file.contains("/library/alloc/")
        || [
            "std::",
            "core::",
            "alloc::",
            "<core::",
            "<std::",
            "<alloc::",
            "__rust",
            "rust_begin_unwind",
        ]
        .iter()
        .any(|p| function.starts_with(p));
    if internal {
        return "internal";
    }
    let framework = file.contains("/.cargo/registry/")
        || file.contains("/.cargo/git/")
        || file.contains("/crates/tylix")
        || [
            "tylix",
            "<tylix",
            "tokio::",
            "<tokio::",
            "axum::",
            "<axum::",
            "hyper::",
            "<hyper::",
            "tower::",
            "<tower::",
            "futures_",
            "<futures_",
        ]
        .iter()
        .any(|p| function.starts_with(p));
    if framework { "framework" } else { "app" }
}

// std's Backtrace has no stable frame API: its Display output is
//
//    0: crate::module::function
//              at ./src/file.rs:12:5
//
// `skip_until_hook`: drop the frames of the panic machinery itself.
fn stack(backtrace: &Backtrace, skip_until_hook: bool) -> Vec<Frame> {
    let text = backtrace.to_string();
    let mut frames: Vec<Frame> = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim_start();
        if let Some(rest) = trimmed.strip_prefix("at ") {
            if let Some(last) = frames.last_mut()
                && last.file.is_empty()
            {
                let mut parts = rest.rsplitn(3, ':');
                let column = parts.next().and_then(|c| c.parse().ok());
                let line = parts.next().and_then(|l| l.parse().ok());
                if let (Some(column), Some(line), Some(file)) = (column, line, parts.next()) {
                    last.file = file.to_string();
                    last.line = line;
                    last.column = column;
                    last.kind = kind_of(&last.function, &last.file);
                }
            }
            continue;
        }
        if let Some((index, function)) = trimmed.split_once(": ")
            && index.chars().all(|c| c.is_ascii_digit())
        {
            frames.push(Frame {
                function: function.to_string(),
                file: String::new(),
                line: 0,
                column: 0,
                kind: kind_of(function, ""),
            });
        }
    }
    // The capture itself (this module, Backtrace) is never the answer.
    frames.retain(|f| !f.function.starts_with("tylix_http::trace::") && !f.function.starts_with("std::backtrace"));
    if skip_until_hook
        && let Some(i) = frames
            .iter()
            .position(|f| f.function.contains("rust_begin_unwind") || f.function.contains("begin_panic_handler"))
    {
        frames.drain(..=i);
    }
    frames.truncate(60);
    frames
}

impl Trace {
    pub(crate) fn payload(&self, message: &str) -> Value {
        let frames: Vec<Value> = self
            .frames
            .iter()
            .map(|f| json!({ "fn": f.function, "file": f.file, "line": f.line, "column": f.column, "kind": f.kind }))
            .collect();
        json!({ "status": 500, "name": self.name, "message": message, "runtime": "Rust", "frames": frames })
    }
}
