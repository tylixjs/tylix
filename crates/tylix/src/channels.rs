//! Channels (`rfcs/0001-rust-backend.md`, step R5): realtime messages to
//! browsers over WebSockets, as `@tylix/core`'s `broadcast()` and
//! `ChannelServer` (`tylix channels:work`) do them.
//!
//! - [`broadcast`] (or `ctx.broadcast(...)`) sends to everyone on a
//!   channel from anywhere: a route, a job. The message goes through the
//!   app's store (`channels` topic, `{ channel, data, from }`), so whichever
//!   channel server runs, Node or Rust, delivers it.
//! - A Rust app can run its own channel server: `./my-app channels:work`
//!   listens on `CHANNELS_PORT` (default 6001) with the same protocol
//!   (`ws://host:6001/<channel>`, JSON messages), so `useChannel()` in a
//!   page connects to it unchanged.
//!
//! ```ignore
//! App::new().channels(|c| {
//!     c.channel("chat")
//!         .on_message(|client, data, server| server.broadcast("chat", data));
//! })
//! ```

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::http::Uri;
use axum::response::Response;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::store::{Store, StoreError};

/// The store topic channel messages travel on (`CHANNEL_TOPIC`).
pub const TOPIC: &str = "channels";

/// Sends `data` to everyone on `channel`, through the app's store.
pub async fn broadcast(store: &Store, channel: &str, data: &Value) -> Result<(), StoreError> {
    store
        .publish(TOPIC, &json!({ "channel": channel, "data": data, "from": "app" }))
        .await
}

/// One connected browser.
#[derive(Debug, Clone)]
pub struct Client {
    pub id: u64,
    pub channel: String,
    tx: mpsc::UnboundedSender<Message>,
}

impl Client {
    /// Sends `data` (as JSON) to this client only.
    pub fn send(&self, data: &Value) {
        let _ = self.tx.send(Message::Text(data.to_string().into()));
    }
}

type Hook = Arc<dyn Fn(&Client, &ChannelServer) + Send + Sync>;
type MessageHook = Arc<dyn Fn(&Client, Value, &ChannelServer) + Send + Sync>;

#[derive(Default, Clone)]
struct Handlers {
    on_connect: Option<Hook>,
    on_message: Option<MessageHook>,
    on_disconnect: Option<Hook>,
}

/// The channels this app serves.
#[derive(Default)]
pub struct Channels {
    handlers: HashMap<String, Handlers>,
    last: Option<String>,
}

impl Channels {
    /// Registers `name` (served at `/<name>`). Chain `.on_connect()`,
    /// `.on_message()`, `.on_disconnect()`.
    pub fn channel(&mut self, name: &str) -> &mut Self {
        self.handlers.entry(name.to_string()).or_default();
        self.last = Some(name.to_string());
        self
    }

    fn last(&mut self) -> &mut Handlers {
        let name = self.last.clone().expect("call channel() first");
        self.handlers.get_mut(&name).expect("the last channel")
    }

    pub fn on_connect(&mut self, f: impl Fn(&Client, &ChannelServer) + Send + Sync + 'static) -> &mut Self {
        self.last().on_connect = Some(Arc::new(f));
        self
    }

    /// Called with each message a client sends (already parsed; malformed
    /// JSON is ignored).
    pub fn on_message(&mut self, f: impl Fn(&Client, Value, &ChannelServer) + Send + Sync + 'static) -> &mut Self {
        self.last().on_message = Some(Arc::new(f));
        self
    }

    pub fn on_disconnect(&mut self, f: impl Fn(&Client, &ChannelServer) + Send + Sync + 'static) -> &mut Self {
        self.last().on_disconnect = Some(Arc::new(f));
        self
    }

    /// The generated channel's behaviour: every message goes to everyone
    /// on the channel.
    pub fn relay(&mut self) -> &mut Self {
        let name = self.last.clone().expect("call channel() first");
        self.on_message(move |_, data, server| server.broadcast(&name, data))
    }

    pub fn is_empty(&self) -> bool {
        self.handlers.is_empty()
    }

    /// The channel names, sorted.
    pub fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = self.handlers.keys().cloned().collect();
        names.sort();
        names
    }
}

struct Inner {
    id: String,
    handlers: HashMap<String, Handlers>,
    clients: Mutex<HashMap<String, Vec<Client>>>,
    next: AtomicU64,
    store: Option<Store>,
}

/// A running channel server. Cheap to clone.
#[derive(Clone)]
pub struct ChannelServer(Arc<Inner>);

impl ChannelServer {
    pub(crate) fn new(channels: Channels, store: Option<Store>) -> Self {
        Self(Arc::new(Inner {
            id: uuid_like(),
            handlers: channels.handlers,
            clients: Mutex::new(HashMap::new()),
            next: AtomicU64::new(1),
            store,
        }))
    }

    /// Sends to this server's clients on `channel`, and through the store
    /// to the clients of every other channel server.
    pub fn broadcast(&self, channel: &str, data: Value) {
        self.deliver(channel, &data);
        if let Some(store) = self.0.store.clone() {
            let message = json!({ "channel": channel, "data": data, "from": self.0.id });
            tokio::spawn(async move {
                if let Err(err) = store.publish(TOPIC, &message).await {
                    tracing::error!("[tylix] Could not relay a channel message: {err}");
                }
            });
        }
    }

    fn deliver(&self, channel: &str, data: &Value) {
        let text = data.to_string();
        let mut clients = self.0.clients.lock().expect("channel clients");
        if let Some(list) = clients.get_mut(channel) {
            list.retain(|c| c.tx.send(Message::Text(text.clone().into())).is_ok());
        }
    }

    /// Clients connected to `channel` on this server.
    pub fn count(&self, channel: &str) -> usize {
        self.0
            .clients
            .lock()
            .expect("channel clients")
            .get(channel)
            .map_or(0, Vec::len)
    }

    async fn connection(self, socket: WebSocket, channel: String) {
        let (mut sink, mut stream) = socket.split();
        let Some(handlers) = self.0.handlers.get(&channel).cloned() else {
            let _ = sink
                .send(Message::Close(Some(CloseFrame {
                    code: 1008,
                    reason: format!("Unknown channel \"{channel}\"").into(),
                })))
                .await;
            return;
        };
        let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
        let client = Client {
            id: self.0.next.fetch_add(1, Ordering::Relaxed),
            channel: channel.clone(),
            tx,
        };
        self.0
            .clients
            .lock()
            .expect("channel clients")
            .entry(channel.clone())
            .or_default()
            .push(client.clone());
        let writer = tokio::spawn(async move {
            while let Some(message) = rx.recv().await {
                if sink.send(message).await.is_err() {
                    break;
                }
            }
        });
        if let Some(hook) = &handlers.on_connect {
            hook(&client, &self);
        }
        while let Some(Ok(message)) = stream.next().await {
            let text = match message {
                Message::Text(t) => t.to_string(),
                Message::Binary(b) => String::from_utf8_lossy(&b).into_owned(),
                Message::Close(_) => break,
                _ => continue,
            };
            // A malformed message is ignored rather than ending the connection.
            let Ok(data) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if let Some(hook) = &handlers.on_message {
                hook(&client, data, &self);
            }
        }
        if let Some(list) = self.0.clients.lock().expect("channel clients").get_mut(&channel) {
            list.retain(|c| c.id != client.id);
        }
        if let Some(hook) = &handlers.on_disconnect {
            hook(&client, &self);
        }
        writer.abort();
    }

    /// Relays broadcast() messages from the app and from other channel
    /// servers to this server's clients.
    async fn relay_from_store(self) {
        let Some(store) = self.0.store.clone() else { return };
        let mut subscription = match store.subscribe(TOPIC).await {
            Ok(s) => s,
            Err(err) => {
                tracing::error!("[tylix] Channel messages from the app can't arrive: {err}");
                return;
            }
        };
        while let Some(message) = subscription.recv().await {
            let from = message.get("from").and_then(Value::as_str);
            let Some(channel) = message.get("channel").and_then(Value::as_str) else {
                continue;
            };
            if from == Some(self.0.id.as_str()) {
                continue;
            }
            self.deliver(channel, message.get("data").unwrap_or(&Value::Null));
        }
    }

    /// Listens on `port` until stopped; `on_listen` gets the port.
    pub(crate) async fn serve(self, port: u16, on_listen: impl FnOnce(u16)) -> std::io::Result<()> {
        if self.0.store.as_ref().is_some_and(|s| !s.is_shared()) {
            tracing::warn!(
                "STORE_DRIVER=memory: broadcast() from the app cannot reach this channel server. Use database or redis."
            );
        }
        tokio::spawn(self.clone().relay_from_store());
        let router = axum::Router::new().fallback(upgrade).with_state(self);
        let listener = tokio::net::TcpListener::bind(SocketAddr::from(([0, 0, 0, 0], port))).await?;
        on_listen(listener.local_addr()?.port());
        axum::serve(listener, router)
            .with_graceful_shutdown(crate::app::shutdown_signal())
            .await
    }
}

async fn upgrade(State(server): State<ChannelServer>, uri: Uri, ws: WebSocketUpgrade) -> Response {
    // url.pathname.slice(1), as Node's ChannelServer reads it.
    let channel = uri.path().strip_prefix('/').unwrap_or(uri.path()).to_string();
    ws.on_upgrade(move |socket| server.connection(socket, channel))
}

fn uuid_like() -> String {
    format!("rust-{}", tylix_auth::random_hex(12))
}
