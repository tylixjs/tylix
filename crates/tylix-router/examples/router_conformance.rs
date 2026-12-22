//! Rust's answers to contract/router/vectors.json, for contract/router/run.mjs:
//!
//!     router_conformance <vectors.json>
//!
//! prints `{ "matching": [[answer, ...], ...], "building": [...], ... }`,
//! each answer in the shape of the vector's `expect`.

use serde_json::{Map, Value, json};
use tylix_router::{
    LocaleMode, LocalePrefix, Localized, Match, RateLimit, Redirect, Redirects, RouteDef, RouteRule, RouteRules,
    Router, Search, ServerCache, build_path, match_localized, page_route, page_route_id, parse_location, rank_pages,
    validate_routes,
};

fn js_string(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        other => Some(other.to_string()),
    }
}

fn query_json(query: &[(String, Vec<String>)]) -> Value {
    let mut out = Map::new();
    for (key, values) in query {
        let value = if values.len() == 1 {
            json!(values[0])
        } else {
            json!(values)
        };
        out.insert(key.clone(), value);
    }
    Value::Object(out)
}

pub fn answers(vectors: &Value) -> Value {
    let list = |key: &str| vectors[key].as_array().cloned().unwrap_or_default();

    let matching: Vec<Value> = list("matching")
        .iter()
        .map(|group| {
            let routes: Vec<String> = group["routes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r.as_str().unwrap().to_string())
                .collect();
            let router = Router::new(routes).expect("a valid table");
            let cases = group["cases"].as_array().unwrap();
            Value::Array(
                cases
                    .iter()
                    .map(|case| match router.find(case["path"].as_str().unwrap()) {
                        None => Value::Null,
                        Some(Match::BadEscape { index }) => json!({ "route": index, "error": "bad-escape" }),
                        Some(Match::Found { index, params }) => {
                            let params: Map<String, Value> = params.into_iter().map(|(k, v)| (k, json!(v))).collect();
                            json!({ "route": index, "params": params })
                        }
                    })
                    .collect(),
            )
        })
        .collect();

    let building: Vec<Value> = list("building")
        .iter()
        .map(|case| {
            let params: Vec<(String, String)> = case["params"]
                .as_object()
                .unwrap()
                .iter()
                .filter_map(|(k, v)| js_string(v).map(|v| (k.clone(), v)))
                .collect();
            let params: Vec<(&str, &str)> = params.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
            let pairs: Vec<(String, String)> = match &case["search"] {
                Value::Object(map) => map
                    .iter()
                    .flat_map(|(k, v)| match v {
                        Value::Array(items) => items
                            .iter()
                            .filter_map(js_string)
                            .map(|s| (k.clone(), s))
                            .collect::<Vec<_>>(),
                        other => js_string(other).map(|s| (k.clone(), s)).into_iter().collect(),
                    })
                    .collect(),
                _ => vec![],
            };
            let search = match &case["search"] {
                Value::String(text) => Some(Search::Text(text)),
                Value::Object(_) => Some(Search::Pairs(
                    pairs.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect(),
                )),
                _ => None,
            };
            match build_path(case["pattern"].as_str().unwrap(), &params, search) {
                Ok(path) => json!({ "path": path }),
                Err(_) => json!({ "error": true }),
            }
        })
        .collect();

    let location: Vec<Value> = list("location")
        .iter()
        .map(|case| {
            let l = parse_location(case["target"].as_str().unwrap());
            json!({ "pathname": l.pathname, "search": l.search, "hash": l.hash, "query": query_json(&l.query) })
        })
        .collect();

    let pages: Vec<Value> = list("pages")
        .iter()
        .map(|case| {
            let file = case["file"].as_str().unwrap();
            json!({ "route": page_route(file), "id": page_route_id(file) })
        })
        .collect();

    let ranking: Vec<Value> = list("ranking")
        .iter()
        .map(|case| {
            let found: Vec<&str> = case["discovered"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| p.as_str().unwrap())
                .collect();
            json!(rank_pages(&found).into_iter().map(|i| found[i]).collect::<Vec<_>>())
        })
        .collect();

    let validation: Vec<Value> = list("validation")
        .iter()
        .map(|case| {
            let routes: Vec<RouteDef> = case["routes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| RouteDef {
                    path: r["path"].as_str().map(String::from),
                    id: r["id"].as_str().map(String::from),
                })
                .collect();
            json!(
                validate_routes(&routes)
                    .into_iter()
                    .map(|p| json!({ "index": p.index, "code": p.code }))
                    .collect::<Vec<_>>()
            )
        })
        .collect();

    let redirects: Vec<Value> = list("redirects")
        .iter()
        .map(|group| {
            let table = Redirects::new(
                group["redirects"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|r| Redirect {
                        from: r["from"].as_str().unwrap().to_string(),
                        to: r["to"].as_str().unwrap().to_string(),
                        status: r["status"]
                            .as_u64()
                            .map_or(tylix_router::DEFAULT_REDIRECT_STATUS, |s| s as u16),
                    })
                    .collect(),
            );
            Value::Array(
                group["cases"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|case| {
                        let target = case["target"].as_str().unwrap();
                        let (path, search) = target.split_at(target.find('?').unwrap_or(target.len()));
                        match table.find(path, search) {
                            Some((status, location)) => json!({ "status": status, "location": location }),
                            None => Value::Null,
                        }
                    })
                    .collect(),
            )
        })
        .collect();

    let rules: Vec<Value> = list("rules")
        .iter()
        .map(|group| {
            let table = RouteRules::new(
                group["rules"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|r| RouteRule {
                        path: r["path"].as_str().unwrap().to_string(),
                        methods: r["methods"]
                            .as_array()
                            .map(|m| m.iter().map(|x| x.as_str().unwrap().to_string()).collect()),
                        cache: r["cache"].as_str().map(String::from),
                        server_cache: r["serverCache"].as_object().map(|o| ServerCache {
                            ttl_ms: o["ttlMs"].as_u64().unwrap(),
                            stale_ms: o["staleMs"].as_u64().unwrap(),
                        }),
                        rate_limit: r["rateLimit"].as_object().map(|o| RateLimit {
                            max: o["max"].as_u64().unwrap(),
                            window_ms: o["windowMs"].as_u64().unwrap(),
                        }),
                        body_limit: r["bodyLimit"].as_u64(),
                        index: r["index"].as_u64().unwrap() as usize,
                    })
                    .collect(),
            );
            Value::Array(
                group["cases"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|case| {
                        let got = table.find(case["method"].as_str().unwrap(), case["target"].as_str().unwrap());
                        let mut out = Map::new();
                        if let Some(cache) = got.cache {
                            out.insert("cache".into(), json!(cache));
                        }
                        if let Some(c) = got.server_cache {
                            out.insert(
                                "serverCache".into(),
                                json!({ "ttlMs": c.ttl_ms, "staleMs": c.stale_ms }),
                            );
                        }
                        if let Some((rate, index)) = got.rate_limit {
                            out.insert(
                                "rateLimit".into(),
                                json!({ "max": rate.max, "windowMs": rate.window_ms, "index": index }),
                            );
                        }
                        if let Some(bytes) = got.body_limit {
                            out.insert("bodyLimit".into(), json!(bytes));
                        }
                        Value::Object(out)
                    })
                    .collect(),
            )
        })
        .collect();

    let locales: Vec<Value> = list("locales")
        .iter()
        .map(|group| {
            let routes: Vec<String> = group["routes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r.as_str().unwrap().to_string())
                .collect();
            let router = Router::new(routes).expect("a valid table");
            let settings = group["settings"].as_object().map(|s| LocalePrefix {
                locales: s["locales"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|l| l.as_str().unwrap().to_string())
                    .collect(),
                default: s["default"].as_str().unwrap().to_string(),
                mode: if s["mode"] == "all" {
                    LocaleMode::All
                } else {
                    LocaleMode::ExceptDefault
                },
            });
            Value::Array(
                group["cases"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|case| {
                        let target = case["target"].as_str().unwrap();
                        let (path, search) = target.split_at(target.find('?').unwrap_or(target.len()));
                        match match_localized(settings.as_ref(), |p| router.find(p), path, search) {
                            None => Value::Null,
                            Some(Localized::Redirect(status, location)) => {
                                json!({ "redirect": { "status": status, "location": location } })
                            }
                            Some(Localized::Page(Match::BadEscape { index }, locale)) => {
                                json!({ "route": index, "error": "bad-escape", "locale": locale })
                            }
                            Some(Localized::Page(Match::Found { index, params }, locale)) => {
                                let params: Map<String, Value> =
                                    params.into_iter().map(|(k, v)| (k, json!(v))).collect();
                                json!({ "route": index, "params": params, "locale": locale })
                            }
                        }
                    })
                    .collect(),
            )
        })
        .collect();

    json!({
        "locales": locales,
        "rules": rules,
        "matching": matching,
        "building": building,
        "location": location,
        "pages": pages,
        "ranking": ranking,
        "validation": validation,
        "redirects": redirects,
    })
}

#[allow(dead_code)]
fn main() {
    let file = std::env::args()
        .nth(1)
        .expect("usage: router_conformance <vectors.json>");
    let text = std::fs::read_to_string(&file).expect("read the vectors");
    let vectors: Value = serde_json::from_str(&text).expect("vectors are JSON");
    println!("{}", answers(&vectors));
}
