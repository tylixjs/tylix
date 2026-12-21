//! Route rules' rate limits (`router.rules`) count through a shared
//! counter (the app's store) when one is given, so two servers count
//! together under the keys Node and Go use.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::Request;
use serde_json::json;
use tower::ServiceExt;
use tylix_core::{AppConfig, Env};
use tylix_http::App;

type Counts = Arc<Mutex<HashMap<String, i64>>>;

fn app(counts: Counts, fail: bool) -> axum::Router {
    let env = Env::from_map(HashMap::from([("LOG_LEVEL".to_string(), "silent".to_string())])).with_config(AppConfig {
        env: Vec::new(),
        tree: json!({ "router": { "rules": [
            { "path": "/api/limited", "rateLimit": { "max": 2, "windowMs": 60000 }, "index": 4 }
        ] } }),
    });
    App::with_env(env)
        .routes(|r| {
            r.get("/api/limited", || async { "ok" });
        })
        .shared_rule_counter(move |key, ttl| {
            let counts = counts.clone();
            async move {
                assert_eq!(ttl, 60_000);
                if fail {
                    return Err("store is down".to_string());
                }
                let mut counts = counts.lock().unwrap();
                let n = counts.entry(key).or_default();
                *n += 1;
                Ok(*n)
            }
        })
        .into_router()
        .unwrap()
}

async fn hit(router: &axum::Router) -> (u16, Option<String>) {
    let req = Request::builder().uri("/api/limited").body(Body::empty()).unwrap();
    let res = router.clone().oneshot(req).await.unwrap();
    let retry = res
        .headers()
        .get("retry-after")
        .map(|v| v.to_str().unwrap().to_string());
    (res.status().as_u16(), retry)
}

#[tokio::test]
async fn two_servers_count_a_rule_together() {
    let counts: Counts = Arc::default();
    let one = app(counts.clone(), false);
    let two = app(counts.clone(), false);
    assert_eq!(hit(&one).await.0, 200);
    assert_eq!(hit(&two).await.0, 200);
    let (status, retry) = hit(&one).await;
    assert_eq!(status, 429);
    let retry: u64 = retry.expect("Retry-After").parse().unwrap();
    assert!((1..=60).contains(&retry), "{retry}");
    let keys: Vec<String> = counts.lock().unwrap().keys().cloned().collect();
    assert_eq!(keys.len(), 1);
    assert!(keys[0].starts_with("ratelimit:rule:4:"), "{}", keys[0]);
    let start: u64 = keys[0].rsplit(':').next().unwrap().parse().unwrap();
    assert_eq!(start % 60_000, 0);
}

#[tokio::test]
async fn a_failing_counter_lets_requests_through() {
    let one = app(Arc::default(), true);
    for _ in 0..4 {
        assert_eq!(hit(&one).await.0, 200);
    }
}
