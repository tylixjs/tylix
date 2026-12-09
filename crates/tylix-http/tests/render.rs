//! The render worker pool against @tylix/cli's real render worker
//! (contract/frontend/render.md). Skipped without Node.

use std::path::PathBuf;
use std::time::Duration;

use serde_json::{Value, json};
use tylix_http::render::{LoadFuture, RenderOptions, RenderOutcome, RenderPool};

const ENTRY: &str = r#"
export async function render({ url, session, load, error }) {
  if (url === '/throw') throw new Error('boom')
  if (url === '/go') return { redirect: '/elsewhere' }
  if (url === '/slow') return new Promise(() => {})
  if (error) return { html: 'error ' + error.status, data: {} }
  const [a, b] = await Promise.all([load('/api/a'), load('/api/b?x=1')])
  return { html: '<p>' + a.data.n + b.data.n + '</p>', head: '<title>t</title>', status: 201,
    data: { a: a.data, user: session && session.user, tag: '</script>' } }
}
"#;

fn pool(build: Option<&str>, timeout: Duration) -> Option<(RenderPool, tempdir::Dir)> {
    if std::process::Command::new("node").arg("--version").output().is_err() {
        eprintln!("no node on PATH: skipped");
        return None;
    }
    let worker = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/cli/src/frontend/renderWorker.js");
    if !worker.is_file() {
        return None;
    }
    let dir = tempdir::Dir::new();
    std::fs::create_dir_all(dir.0.join("dist/server")).unwrap();
    std::fs::write(dir.0.join("dist/server/entry-server.js"), ENTRY).unwrap();
    let worker = worker.to_string_lossy().to_string();
    let mut opts = RenderOptions::new(&dir.0, build.map(String::from), |key| match key {
        "TYLIX_SSR_WORKER" => Some(worker.clone()),
        "TYLIX_RENDER_WORKERS" => Some("2".into()),
        _ => None,
    });
    opts.timeout = timeout;
    Some((RenderPool::new(opts), dir))
}

fn load(url: String) -> LoadFuture {
    Box::pin(async move {
        match url.as_str() {
            "/api/a" => (200, br#"{"n":1}"#.to_vec()),
            "/api/b?x=1" => (200, br#"{"n":2}"#.to_vec()),
            _ => (404, br#"{"error":"Not found"}"#.to_vec()),
        }
    })
}

mod tempdir {
    pub struct Dir(pub std::path::PathBuf);
    impl Dir {
        pub fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("tylix-render-{}-{}", std::process::id(), uuid_like()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn uuid_like() -> u128 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn renders_with_loads_redirects_and_failures() {
    let Some((pool, _dir)) = pool(None, Duration::from_secs(10)) else { return };
    let session = json!({ "user": { "id": 1 } });
    let out = pool.render("/posts", session, None, &load).await;
    assert_eq!(
        out,
        RenderOutcome::Page {
            status: 201,
            html: "<p>12</p>".into(),
            head: "<title>t</title>".into(),
            data: r#"{"a":{"n":1},"user":{"id":1},"tag":"\u003c/script\u003e"}"#.into(),
        }
    );
    assert_eq!(pool.render("/go", Value::Null, None, &load).await, RenderOutcome::Redirect("/elsewhere".into()));
    match pool.render("/throw", Value::Null, None, &load).await {
        RenderOutcome::Failed { error, quiet: false } => assert!(error.contains("boom"), "{error}"),
        other => panic!("throw: {other:?}"),
    }
    match pool.render("/x", Value::Null, Some(json!({ "status": 403 })), &load).await {
        RenderOutcome::Page { html, .. } => assert_eq!(html, "error 403"),
        other => panic!("error render: {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn falls_back_on_a_timeout_and_another_build() {
    let Some((fresh, _dir)) = pool(None, Duration::from_secs(10)) else { return };
    assert!(matches!(fresh.render("/posts", Value::Null, None, &load).await, RenderOutcome::Page { .. }));
    let Some((slow, _dir2)) = pool_with_timeout(Duration::from_millis(300)) else { return };
    // Ready first, so the timeout is the render's.
    let _ = slow.render("/posts", Value::Null, None, &load).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    match slow.render("/slow", Value::Null, None, &load).await {
        RenderOutcome::Failed { error, .. } => assert!(error.contains("longer than 300 ms"), "{error}"),
        other => panic!("timeout: {other:?}"),
    }
    // The worker still answers the next render.
    assert!(matches!(slow.render("/posts", Value::Null, None, &load).await, RenderOutcome::Page { .. }));

    let Some((other, _dir3)) = pool(Some("not-this-build"), Duration::from_secs(10)) else { return };
    match other.render("/posts", Value::Null, None, &load).await {
        RenderOutcome::Failed { error, .. } => assert!(error.contains("different dist/server"), "{error}"),
        other => panic!("another build: {other:?}"),
    }
}

fn pool_with_timeout(timeout: Duration) -> Option<(RenderPool, tempdir::Dir)> {
    pool(None, timeout)
}
