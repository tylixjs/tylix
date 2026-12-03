//! STORE_DRIVER=memory: one process only (`createMemoryStore`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::Value;
use tylix_core::time::now_ms;

use super::{Hub, Subscription};

const MAX_KEYS: usize = 100_000;

#[derive(Debug, Default)]
pub(crate) struct MemoryStore {
    values: Mutex<HashMap<String, (Value, Option<i64>)>>,
    hub: Arc<Hub>,
}

impl MemoryStore {
    fn live<'a>(map: &'a mut HashMap<String, (Value, Option<i64>)>, key: &str) -> Option<&'a mut (Value, Option<i64>)> {
        if map.get(key).is_some_and(|(_, exp)| exp.is_some_and(|e| e <= now_ms())) {
            map.remove(key);
        }
        map.get_mut(key)
    }

    fn sweep(map: &mut HashMap<String, (Value, Option<i64>)>) {
        if map.len() >= MAX_KEYS {
            let now = now_ms();
            map.retain(|_, (_, exp)| exp.is_none_or(|e| e > now));
        }
    }

    pub(crate) fn get(&self, key: &str) -> Option<Value> {
        let mut map = self.values.lock().expect("memory store");
        Self::live(&mut map, key).map(|(v, _)| v.clone())
    }

    pub(crate) fn set(&self, key: &str, value: Value, ttl_ms: Option<i64>) {
        let mut map = self.values.lock().expect("memory store");
        Self::sweep(&mut map);
        map.insert(key.to_string(), (value, ttl_ms.map(|t| now_ms() + t)));
    }

    pub(crate) fn delete(&self, key: &str) {
        self.values.lock().expect("memory store").remove(key);
    }

    pub(crate) fn delete_prefix(&self, prefix: &str) -> u64 {
        let mut map = self.values.lock().expect("memory store");
        let before = map.len();
        map.retain(|k, _| !k.starts_with(prefix));
        (before - map.len()) as u64
    }

    pub(crate) fn increment(&self, key: &str, by: i64, ttl_ms: Option<i64>) -> i64 {
        let mut map = self.values.lock().expect("memory store");
        if let Some((value, _)) = Self::live(&mut map, key) {
            let next = crate::db::as_i64(value).unwrap_or(0) + by;
            *value = Value::from(next);
            return next;
        }
        Self::sweep(&mut map);
        map.insert(key.to_string(), (Value::from(by), ttl_ms.map(|t| now_ms() + t)));
        by
    }

    // Delivered on the next turn, like Node's setImmediate, so code doesn't
    // come to rely on a subscriber running before publish returns.
    pub(crate) fn publish(&self, channel: &str, message: &Value) {
        let hub = self.hub.clone();
        let channel = channel.to_string();
        let message = message.clone();
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => {
                handle.spawn(async move { hub.deliver(&channel, &message) });
            }
            Err(_) => hub.deliver(&channel, &message),
        }
    }

    pub(crate) fn subscribe(&self, channel: &str) -> Subscription {
        self.hub.add(channel)
    }
}
