//! The render worker pool against @tylix/cli's real render worker
//! (contract/frontend/render.md). Skipped without Node.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use tylix_http::render::{LoadFuture, RenderOptions, RenderOutcome, RenderPermissions, RenderPool};

const ENTRY: &str = r#"
export async function render({ url, session, load, error }) {
  if (url === '/throw') throw new Error('boom')
  if (url === '/go') return { redirect: '/elsewhere' }
  if (url === '/slow') return new Promise(() => {})
  if (url === '/pid') return { html: String(process.pid), data: {} }
  if (url === '/hang') for (;;) {}
  if (url === '/sandbox') {
    const fs = await import('node:fs')
    const { spawnSync } = await import('node:child_process')
    const code = (fn) => { try { fn(); return 'allowed' } catch (err) { return err.code } }
    return { html: [
      code(() => fs.readFileSync(new URL('../../.env', import.meta.url))),
      code(() => fs.readFileSync('/proc/' + process.ppid + '/environ')),
      code(() => fs.writeFileSync(new URL('./x', import.meta.url), '')),
      code(() => spawnSync('node', ['--version'])),
      code(() => fs.readFileSync(new URL('../../content/a.md', import.meta.url))),
    ].join(' '), data: {} }
  }
  if (url === '/env') (await import('node:fs')).readFileSync(new URL('../../.env', import.meta.url))
  if (error) return { html: 'error ' + error.status, data: {} }
  const [a, b] = await Promise.all([load('/api/a'), load('/api/b?x=1')])
  return { html: '<p>' + a.data.n + b.data.n + '</p>', head: '<title>t</title>', status: 201,
    data: { a: a.data, user: session && session.user, tag: '</script>' } }
}
"#;

fn pool(build: Option<&str>, timeout: Duration) -> Option<(Arc<RenderPool>, tempdir::Dir)> {
    pool_with(build, |opts| opts.timeout = timeout)
}

fn worker_script() -> Option<String> {
    if std::process::Command::new("node").arg("--version").output().is_err() {
        eprintln!("no node on PATH: skipped");
        return None;
    }
    let worker = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/cli/src/frontend/renderWorker.js");
    worker.is_file().then(|| worker.to_string_lossy().to_string())
}

fn pool_with(build: Option<&str>, tweak: impl FnOnce(&mut RenderOptions)) -> Option<(Arc<RenderPool>, tempdir::Dir)> {
    let worker = worker_script()?;
    let dir = tempdir::Dir::new();
    std::fs::create_dir_all(dir.0.join("dist/server")).unwrap();
    std::fs::write(dir.0.join("dist/server/entry-server.js"), ENTRY).unwrap();
    std::fs::create_dir_all(dir.0.join("content")).unwrap();
    std::fs::write(dir.0.join("content/a.md"), "# A").unwrap();
    std::fs::write(dir.0.join(".env"), "APP_KEY=secret").unwrap();
    let mut opts = RenderOptions::new(&dir.0, build.map(String::from), |key| match key {
        "TYLIX_SSR_WORKER" => Some(worker.clone()),
        "TYLIX_RENDER_WORKERS" => Some("2".into()),
        _ => None,
    });
    tweak(&mut opts);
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
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn renders_with_loads_redirects_and_failures() {
    let Some((pool, _dir)) = pool(None, Duration::from_secs(10)) else {
        return;
    };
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
    assert_eq!(
        pool.render("/go", Value::Null, None, &load).await,
        RenderOutcome::Redirect("/elsewhere".into())
    );
    match pool.render("/throw", Value::Null, None, &load).await {
        RenderOutcome::Failed { error, quiet: false } => assert!(error.contains("boom"), "{error}"),
        other => panic!("throw: {other:?}"),
    }
    match pool
        .render("/x", Value::Null, Some(json!({ "status": 403 })), &load)
        .await
    {
        RenderOutcome::Page { html, .. } => assert_eq!(html, "error 403"),
        other => panic!("error render: {other:?}"),
    }
}

// Page code can't read the app's files, write, or start a process, unless
// the settings say so.
#[tokio::test(flavor = "multi_thread")]
async fn limits_what_page_code_touches() {
    const NO: &str = "ERR_ACCESS_DENIED";
    let pages = |permissions: RenderPermissions| {
        pool_with(None, |opts| {
            opts.timeout = Duration::from_secs(10);
            opts.permissions = permissions;
        })
    };
    let html = |out: RenderOutcome| match out {
        RenderOutcome::Page { html, .. } => html,
        other => panic!("{other:?}"),
    };
    let Some((pool, _dir)) = pages(RenderPermissions::default()) else {
        return;
    };
    let out = html(pool.render("/sandbox", Value::Null, None, &load).await);
    assert_eq!(out, [NO; 5].join(" "));
    match pool.render("/env", Value::Null, None, &load).await {
        RenderOutcome::Failed { error, .. } => assert!(error.contains("TYLIX_RENDER_ALLOW_READ"), "{error}"),
        other => panic!("reads .env: {other:?}"),
    }
    let (pool, _dir) = pages(RenderPermissions {
        allow_read: vec!["content".into()],
        ..Default::default()
    })
    .unwrap();
    let out = html(pool.render("/sandbox", Value::Null, None, &load).await);
    assert_eq!(out, [NO, NO, NO, NO, "allowed"].join(" "));
    let (pool, _dir) = pages(RenderPermissions {
        off: true,
        ..Default::default()
    })
    .unwrap();
    let out = html(pool.render("/sandbox", Value::Null, None, &load).await);
    assert!(
        out.starts_with("allowed ") && out.ends_with(" allowed allowed allowed"),
        "{out}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn falls_back_on_a_timeout_and_another_build() {
    let Some((fresh, _dir)) = pool(None, Duration::from_secs(10)) else {
        return;
    };
    assert!(matches!(
        fresh.render("/posts", Value::Null, None, &load).await,
        RenderOutcome::Page { .. }
    ));
    let Some((slow, _dir2)) = pool_with_timeout(Duration::from_millis(300)) else {
        return;
    };
    // Ready first, so the timeout is the render's.
    let _ = slow.render("/posts", Value::Null, None, &load).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    match slow.render("/slow", Value::Null, None, &load).await {
        RenderOutcome::Failed { error, .. } => assert!(error.contains("longer than 300 ms"), "{error}"),
        other => panic!("timeout: {other:?}"),
    }
    // The worker still answers the next render.
    assert!(matches!(
        slow.render("/posts", Value::Null, None, &load).await,
        RenderOutcome::Page { .. }
    ));

    let Some((other, _dir3)) = pool(Some("not-this-build"), Duration::from_secs(10)) else {
        return;
    };
    match other.render("/posts", Value::Null, None, &load).await {
        RenderOutcome::Failed { error, .. } => assert!(error.contains("different dist/server"), "{error}"),
        other => panic!("another build: {other:?}"),
    }
}

fn pool_with_timeout(timeout: Duration) -> Option<(Arc<RenderPool>, tempdir::Dir)> {
    pool(None, timeout)
}

async fn pid(pool: &RenderPool) -> String {
    match pool.render("/pid", Value::Null, None, &load).await {
        RenderOutcome::Page { html, .. } => html,
        other => panic!("/pid: {other:?}"),
    }
}

fn metric(text: &str, name: &str) -> u64 {
    text.lines()
        .find_map(|line| line.strip_prefix(name)?.strip_prefix(' ')?.parse().ok())
        .unwrap_or_else(|| panic!("no {name} in\n{text}"))
}

#[test]
fn reads_memory_sizes() {
    use tylix_http::render::parse_size;
    assert_eq!(parse_size("1048576"), Some(1 << 20));
    assert_eq!(parse_size("512M"), Some(512 << 20));
    assert_eq!(parse_size("512mb"), Some(512 << 20));
    assert_eq!(parse_size("2G"), Some(2 << 30));
    assert_eq!(parse_size("64k"), Some(64 << 10));
    assert_eq!(parse_size("lots"), None);
    assert_eq!(parse_size(""), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn recycles_a_worker_after_its_renders() {
    let Some((pool, _dir)) = pool_with(None, |opts| {
        opts.workers = 1;
        opts.max_renders = 2;
        opts.timeout = Duration::from_secs(10);
    }) else {
        return;
    };
    let first = pid(&pool).await;
    assert_eq!(pid(&pool).await, first);
    // The third render goes to a new worker; the old one is let go.
    let second = pid(&pool).await;
    assert_ne!(second, first);
    assert_eq!(pid(&pool).await, second);
    let text = pool.metrics();
    assert_eq!(
        metric(&text, "tylix_ssr_workers_replaced_total{reason=\"max_renders\"}"),
        1
    );
    assert_eq!(metric(&text, "tylix_ssr_renders_total{result=\"ok\"}"), 4);
    assert_eq!(metric(&text, "tylix_ssr_render_duration_seconds_count"), 4);
    // The old worker exits once nothing holds it.
    let old: u32 = first.parse().unwrap();
    let mut gone = false;
    for _ in 0..50 {
        if !std::path::Path::new(&format!("/proc/{old}")).exists() || cfg!(not(target_os = "linux")) {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(gone, "worker {old} is still running");
}

#[tokio::test(flavor = "multi_thread")]
async fn replaces_a_worker_that_stops_answering() {
    let Some((pool, _dir)) = pool_with(None, |opts| {
        opts.workers = 1;
        opts.timeout = Duration::from_millis(400);
        opts.ping_every = Duration::from_millis(150);
        opts.ping_timeout = Duration::from_millis(300);
    }) else {
        return;
    };
    pool.warm();
    // The 400 ms render timeout counts the worker's start too, which a
    // busy machine can take longer than: wait until it is up.
    for _ in 0..100 {
        if pool.ready_workers() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let before = pid(&pool).await;
    assert_eq!(pool.ready_workers(), 1);
    // A render that blocks the event loop: the render times out, the next
    // ping goes unanswered, and a new worker takes over.
    assert!(matches!(
        pool.render("/hang", Value::Null, None, &load).await,
        RenderOutcome::Failed { .. }
    ));
    let mut after = None;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if let RenderOutcome::Page { html, .. } = pool.render("/pid", Value::Null, None, &load).await
            && html != before
        {
            after = Some(html);
            break;
        }
    }
    assert!(after.is_some(), "the hung worker was not replaced");
    let text = pool.metrics();
    assert_eq!(
        metric(&text, "tylix_ssr_workers_replaced_total{reason=\"unresponsive\"}"),
        1
    );
    assert!(metric(&text, "tylix_ssr_renders_total{result=\"fallback\"}") >= 1);
    assert_eq!(metric(&text, "tylix_ssr_workers_ready"), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn recycles_a_worker_above_its_memory_limit() {
    let Some((pool, _dir)) = pool_with(None, |opts| {
        opts.workers = 1;
        opts.timeout = Duration::from_secs(10);
        opts.max_rss = 1; // any worker is above a byte
        opts.ping_every = Duration::from_secs(3600);
    }) else {
        return;
    };
    let first = pid(&pool).await;
    // A health check records the memory and recycles the worker.
    pool.check().await;
    assert_ne!(pid(&pool).await, first);
    assert_eq!(
        metric(&pool.metrics(), "tylix_ssr_workers_replaced_total{reason=\"max_rss\"}"),
        1
    );
}

// A hosted frontend with SSR, served by the real server: /ready is
// "degraded" (still 200) with no worker, and /metrics counts the fallback.
#[tokio::test(flavor = "multi_thread")]
async fn ready_is_degraded_and_metrics_count_without_node() {
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    let dir = tempdir::Dir::new();
    let frontend = dir.0.join(".tylix/frontend");
    std::fs::create_dir_all(&frontend).unwrap();
    let shell = "<!DOCTYPE html>\n<html>\n<head>\n</head>\n<body>\n<div id=\"root\"><!--ssr-outlet--></div>\n</body>\n</html>\n";
    std::fs::write(frontend.join("index.html"), shell).unwrap();
    let at = |s: &str| shell.find(s).unwrap();
    let manifest = json!({
        "version": 1, "driver": "react", "shell": "index.html",
        "head": at("<head>") + 6, "headEnd": at("</head>"), "body": at("<body>") + 6, "outlet": at("<!--ssr-outlet-->"),
        "fallback": "", "ssr": true, "serverBuild": "x", "protected": [], "login": "/login",
        "errors": false, "channelsPort": null, "loadingScreen": null, "extraHead": ""
    });
    std::fs::write(frontend.join("manifest.json"), serde_json::to_vec(&manifest).unwrap()).unwrap();
    let env: std::collections::HashMap<String, String> = [
        ("TYLIX_NODE", "/nonexistent/node"),
        ("TYLIX_SSR_WORKER", "/nonexistent/renderWorker.js"),
        ("METRICS", "true"),
        ("METRICS_TOKEN", "s3cret"),
        ("NODE_ENV", "production"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    let router = tylix_http::App::load(&dir.0, Some(env))
        .app_dir(&dir.0)
        .routes(|r| {
            r.get("/api/hello", || async { "hi" });
        })
        .into_router()
        .unwrap();
    let get = |path: &str, auth: Option<&str>, html: bool| {
        let mut req = Request::get(path);
        if let Some(token) = auth {
            req = req.header("authorization", format!("Bearer {token}"));
        }
        if html {
            req = req.header("accept", "text/html");
        }
        let router = router.clone();
        let req = req.body(Body::empty()).unwrap();
        async move {
            let res = router.oneshot(req).await.unwrap();
            let status = res.status().as_u16();
            let body = res.into_body().collect().await.unwrap().to_bytes();
            (status, String::from_utf8_lossy(&body).to_string())
        }
    };

    let (status, body) = get("/ready", None, false).await;
    assert_eq!(status, 200, "{body}");
    let ready: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(ready["status"], "degraded", "{body}");
    assert_eq!(ready["checks"]["ssr"]["ok"], false);
    assert!(
        ready["checks"]["ssr"]["error"]
            .as_str()
            .unwrap()
            .contains("client-rendered"),
        "{body}"
    );

    let (status, page) = get("/posts", None, true).await;
    assert_eq!(status, 200);
    assert!(page.contains("<div id=\"root\"></div>"), "{page}");

    assert_eq!(get("/metrics", None, false).await.0, 403);
    assert_eq!(get("/metrics", Some("wrong"), false).await.0, 403);
    let (status, text) = get("/metrics", Some("s3cret"), false).await;
    assert_eq!(status, 200, "{text}");
    assert_eq!(metric(&text, "tylix_ssr_renders_total{result=\"fallback\"}"), 1);
    assert_eq!(metric(&text, "tylix_ssr_renders_total{result=\"ok\"}"), 0);
    assert_eq!(metric(&text, "tylix_ssr_workers_ready"), 0);
}
