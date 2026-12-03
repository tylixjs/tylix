//! STORE_DRIVER=redis (`createRedisStore`): Redis at `REDIS_URL`, with
//! Node's values (JSON text), expiry (`PX`), counter script and pub/sub.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use redis::AsyncCommands;
use redis::aio::{ConnectionManager, PubSubSink};
use serde_json::Value;
use tokio::sync::{Mutex, OnceCell};

use super::{Hub, StoreError, Subscription};

// INCRBY, and set the expiry only when the key has none yet, atomically.
const INCREMENT: &str = "
local value = redis.call('INCRBY', KEYS[1], ARGV[1])
if tonumber(ARGV[2]) > 0 and redis.call('PTTL', KEYS[1]) < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return value";

fn failed(err: redis::RedisError) -> StoreError {
    StoreError(format!("Redis: {err}"))
}

#[derive(Debug, Default)]
struct PubSubState {
    sink: Option<PubSubSink>,
    channels: HashSet<String>,
    running: bool,
}

pub(crate) struct RedisStore {
    client: redis::Client,
    connection: OnceCell<ConnectionManager>,
    script: redis::Script,
    hub: Arc<Hub>,
    pubsub: Arc<Mutex<PubSubState>>,
}

impl std::fmt::Debug for RedisStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RedisStore").finish_non_exhaustive()
    }
}

impl RedisStore {
    pub(crate) fn new(url: &str) -> Result<Self, String> {
        let client = redis::Client::open(url).map_err(|e| format!("REDIS_URL isn't usable: {e}"))?;
        Ok(Self {
            client,
            connection: OnceCell::new(),
            script: redis::Script::new(INCREMENT),
            hub: Arc::new(Hub::default()),
            pubsub: Arc::new(Mutex::new(PubSubState::default())),
        })
    }

    // One multiplexed connection, reconnected by the manager when it drops.
    async fn connection(&self) -> Result<ConnectionManager, StoreError> {
        self.connection
            .get_or_try_init(|| async { self.client.get_connection_manager().await.map_err(failed) })
            .await
            .cloned()
    }

    pub(crate) async fn get(&self, key: &str) -> Result<Option<Value>, StoreError> {
        let raw: Option<String> = self.connection().await?.get(key).await.map_err(failed)?;
        Ok(raw.and_then(|r| serde_json::from_str(&r).ok()))
    }

    pub(crate) async fn set(&self, key: &str, value: &Value, ttl_ms: Option<i64>) -> Result<(), StoreError> {
        let mut con = self.connection().await?;
        let text = value.to_string();
        match ttl_ms {
            Some(ms) => {
                let _: () = redis::cmd("SET")
                    .arg(key)
                    .arg(text)
                    .arg("PX")
                    .arg(ms)
                    .query_async(&mut con)
                    .await
                    .map_err(failed)?;
            }
            None => {
                let _: () = con.set(key, text).await.map_err(failed)?;
            }
        }
        Ok(())
    }

    pub(crate) async fn delete(&self, key: &str) -> Result<(), StoreError> {
        let _: i64 = self.connection().await?.del(key).await.map_err(failed)?;
        Ok(())
    }

    pub(crate) async fn delete_prefix(&self, prefix: &str) -> Result<u64, StoreError> {
        let mut con = self.connection().await?;
        let mut escaped = String::new();
        for c in prefix.chars() {
            if matches!(c, '*' | '?' | '[' | ']' | '\\') {
                escaped.push('\\');
            }
            escaped.push(c);
        }
        escaped.push('*');
        let mut cursor: u64 = 0;
        let mut count = 0u64;
        loop {
            let (next, keys): (u64, Vec<String>) = redis::cmd("SCAN")
                .arg(cursor)
                .arg("MATCH")
                .arg(&escaped)
                .arg("COUNT")
                .arg(500)
                .query_async(&mut con)
                .await
                .map_err(failed)?;
            if !keys.is_empty() {
                let removed: u64 = con.del(&keys).await.map_err(failed)?;
                count += removed;
            }
            if next == 0 {
                return Ok(count);
            }
            cursor = next;
        }
    }

    pub(crate) async fn increment(&self, key: &str, by: i64, ttl_ms: Option<i64>) -> Result<i64, StoreError> {
        let mut con = self.connection().await?;
        self.script
            .key(key)
            .arg(by.to_string())
            .arg(ttl_ms.unwrap_or(0).to_string())
            .invoke_async(&mut con)
            .await
            .map_err(failed)
    }

    pub(crate) async fn publish(&self, channel: &str, message: &Value) -> Result<(), StoreError> {
        let _: i64 = self
            .connection()
            .await?
            .publish(channel, message.to_string())
            .await
            .map_err(failed)?;
        Ok(())
    }

    pub(crate) async fn subscribe(&self, channel: &str) -> Result<Subscription, StoreError> {
        let subscription = self.hub.add(channel);
        let mut state = self.pubsub.lock().await;
        let new = state.channels.insert(channel.to_string());
        if !state.running {
            state.running = true;
            // The first subscription connects, and its SUBSCRIBE is done
            // before this returns (no message published after it is lost).
            let (sink, stream) = self.client.get_async_pubsub().await.map_err(failed)?.split();
            let mut sink_for_first = sink.clone();
            sink_for_first.subscribe(channel).await.map_err(failed)?;
            state.sink = Some(sink);
            drop(state);
            tokio::spawn(listen(
                self.client.clone(),
                Arc::downgrade(&self.hub),
                self.pubsub.clone(),
                stream,
            ));
            return Ok(subscription);
        }
        if new && let Some(sink) = state.sink.as_mut() {
            // A failed SUBSCRIBE (connection lost) is redone on reconnect.
            let _ = sink.subscribe(channel).await;
        }
        Ok(subscription)
    }
}

// Delivers messages; reconnects and subscribes again when Redis goes away.
async fn listen(
    client: redis::Client,
    hub: std::sync::Weak<Hub>,
    state: Arc<Mutex<PubSubState>>,
    mut stream: redis::aio::PubSubStream,
) {
    loop {
        while let Some(message) = stream.next().await {
            let Some(hub) = hub.upgrade() else { return };
            let channel = message.get_channel_name().to_string();
            if let Ok(text) = message.get_payload::<String>()
                && let Ok(value) = serde_json::from_str::<Value>(&text)
            {
                hub.deliver(&channel, &value);
            }
        }
        // The connection ended: reconnect with a short pause.
        let mut delay = Duration::from_millis(200);
        loop {
            if hub.strong_count() == 0 {
                return;
            }
            tokio::time::sleep(delay).await;
            if let Ok(pubsub) = client.get_async_pubsub().await {
                let (mut sink, next) = pubsub.split();
                let channels: Vec<String> = state.lock().await.channels.iter().cloned().collect();
                let mut ok = true;
                for channel in &channels {
                    ok &= sink.subscribe(channel).await.is_ok();
                }
                if ok {
                    state.lock().await.sink = Some(sink);
                    stream = next;
                    tracing::info!("[store] Reconnected to Redis.");
                    break;
                }
            }
            delay = (delay * 2).min(Duration::from_secs(5));
        }
    }
}
