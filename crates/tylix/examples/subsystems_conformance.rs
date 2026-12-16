//! The subsystems conformance fixture (contract/subsystems/fixture) served
//! by Rust: the same routes, jobs and channels as its Node files, on the
//! same database and store.
//!
//!   subsystems_conformance --app <dir>                 the server
//!   subsystems_conformance queue:work --app <dir>      the queue worker
//!   subsystems_conformance channels:work --app <dir>   the channel server

use std::path::PathBuf;

use tylix::core::{AppConfig, Env};
use tylix::prelude::*;

// Valid<Named>, as Go's PostJSON: the description lists its rules
// (`validation`), for `form … from` in .tyx pages.
#[derive(Deserialize, Validate, Api)]
struct Named {
    name: String,
    value: Option<Value>,
    ttl: Option<u64>,
    at: Option<Value>,
}

async fn cache_set(ctx: Ctx, Valid(b): Valid<Named>) -> Result<Json<Value>, Error> {
    ctx.cache()?
        .set(&b.name, &b.value.unwrap_or(Value::Null), b.ttl)
        .await?;
    Ok(Json(json!({ "ok": true })))
}

async fn cache_get(ctx: Ctx, Valid(b): Valid<Named>) -> Result<Json<Value>, Error> {
    let cache = ctx.cache()?;
    Ok(Json(
        json!({ "value": cache.get_value(&b.name).await?, "has": cache.has(&b.name).await? }),
    ))
}

async fn cache_forget(ctx: Ctx, Valid(b): Valid<Named>) -> Result<Json<Value>, Error> {
    ctx.cache()?.forget(&b.name).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn cache_clear(ctx: Ctx, JsonBody(b): JsonBody) -> Result<Json<Value>, Error> {
    let prefix = b["prefix"].as_str().unwrap_or_default();
    Ok(Json(json!({ "cleared": ctx.cache()?.clear(prefix).await? })))
}

async fn cache_remember(ctx: Ctx, Valid(b): Valid<Named>) -> Result<Json<Value>, Error> {
    let at = b.at.clone().unwrap_or(Value::Null);
    let value: Value = ctx
        .cache()?
        .remember(&b.name, b.ttl, || async move {
            Ok::<_, Error>(json!({ "computedBy": "rust", "at": at }))
        })
        .await?;
    Ok(Json(json!({ "value": value })))
}

async fn store_increment(ctx: Ctx, JsonBody(b): JsonBody) -> Result<Json<Value>, Error> {
    let key = b["key"].as_str().unwrap_or_default();
    let by = b["by"].as_i64().unwrap_or(1);
    let ttl = b["ttlMs"].as_i64();
    Ok(Json(json!({ "value": ctx.store()?.increment(key, by, ttl).await? })))
}

async fn dispatch(ctx: Ctx, JsonBody(b): JsonBody) -> Result<Json<Value>, Error> {
    let job = b["job"].as_str().unwrap_or_default();
    let delay = Delay::seconds(b["delay"].as_u64().unwrap_or(0));
    let row = tylix::queue::dispatch(ctx.db()?, job, b["payload"].clone(), delay).await?;
    Ok(Json(json!({ "id": row["id"] })))
}

async fn mail(ctx: Ctx, JsonBody(b): JsonBody) -> Result<Json<Value>, Error> {
    let sent = ctx
        .mail()
        .send(
            Message::new()
                .to(b["to"].as_str().unwrap_or_default())
                .subject(b["subject"].as_str().unwrap_or_default())
                .view(b["view"].as_str().unwrap_or_default(), b["data"].clone()),
        )
        .await
        .map_err(|e| Error::internal(e.to_string()))?;
    Ok(Json(json!({ "status": sent.status, "transport": sent.transport })))
}

async fn broadcast(ctx: Ctx, JsonBody(b): JsonBody) -> Result<Json<Value>, Error> {
    ctx.broadcast(b["channel"].as_str().unwrap_or_default(), &b["data"])
        .await?;
    Ok(Json(json!({ "ok": true })))
}

async fn seeded(ctx: Ctx, name: &'static str) -> Result<(), TaskError> {
    ctx.db()?
        .table("job_results")
        .create(row! { "worker" => "rust-seeder", "job" => name, "payload" => "{}", "attempt" => 1 })
        .await?;
    Ok(())
}

async fn record(job: &Job) -> Result<(), JobError> {
    job.ctx
        .db()
        .map_err(|e| JobError::from(format!("{e:?}")))?
        .table("job_results")
        .create(row! {
            "worker" => "rust",
            "job" => job.name.clone(),
            "payload" => job.payload.to_string(),
            "attempt" => job.attempt,
        })
        .await?;
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let app_dir = args
        .windows(2)
        .find(|w| w[0] == "--app")
        .map(|w| PathBuf::from(&w[1]))
        .unwrap_or_else(|| {
            eprintln!("usage: subsystems_conformance [queue:work|channels:work] --app <dir>");
            std::process::exit(2);
        });
    let mut env = Env::load(&app_dir, "production").unwrap_or_else(|err| panic!("reading .env: {err}"));
    if let Some(config) = AppConfig::load(&app_dir) {
        env = env.with_config(config.unwrap_or_else(|err| panic!("{err}")));
    }
    tylix::App::with_env(env, &app_dir)
        .app_dir(&app_dir)
        .routes(|r| {
            r.post("/api/cache/set", cache_set);
            r.post("/api/cache/get", cache_get);
            r.post("/api/cache/forget", cache_forget);
            r.post("/api/cache/clear", cache_clear);
            r.post("/api/cache/remember", cache_remember);
            r.post("/api/store/increment", store_increment);
            r.post("/api/dispatch", dispatch);
            r.post("/api/mail", mail);
            r.post("/api/broadcast", broadcast);
        })
        .jobs(|q| {
            q.job("RustEcho", |job: Job| async move { record(&job).await });
            q.job("RustFlaky", |job: Job| async move {
                record(&job).await?;
                if job.attempt == 1 {
                    return Err("first attempt fails".into());
                }
                Ok(())
            })
            .tries(3)
            .backoff(Backoff::Fixed(0.0));
            q.job("RustFails", |job: Job| async move {
                record(&job).await?;
                if job.attempt == 2 {
                    return Err(JobError::permanent("gave up"));
                }
                Err("always fails".into())
            })
            .tries(5)
            .backoff(Backoff::Fixed(0.0));
        })
        .channels(|c| {
            c.channel("chat").relay();
        })
        // db:seed: each seeder records itself, so the order shows.
        .seeders(|s| {
            s.seeder("First", |ctx: Ctx| seeded(ctx, "First"));
            s.seeder("Second", |ctx: Ctx| seeded(ctx, "Second"));
        })
        .run();
}
