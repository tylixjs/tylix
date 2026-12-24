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
use std::future::Future;
use std::net::SocketAddr;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::State;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::http::{HeaderMap, Uri};
use axum::response::Response;
use futures_util::{FutureExt, SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio::sync::mpsc::error::TrySendError;

// The same limits on the Node, Rust and Go channel servers:
//
// - A message from a browser of more than `max_payload` bytes (64 KiB, or
//   CHANNELS_MAX_PAYLOAD) ends its connection.
// - Every 30 s each connection is pinged; one that hasn't answered (or
//   sent anything) since the last ping is closed.
// - A client 256 messages behind misses messages instead of growing the
//   server's memory.
// - `.authorize()` on a channel decides who may join: a refusal closes
//   the connection with 1008 "Not allowed".
// - A handler that panics is logged, and its connection goes on.
pub const DEFAULT_MAX_PAYLOAD: usize = 64 * 1024;
pub const DEFAULT_HEARTBEAT: Duration = Duration::from_secs(30);
const QUEUE: usize = 256;

/// `CHANNELS_MAX_PAYLOAD` (bytes), or [`DEFAULT_MAX_PAYLOAD`].
pub fn max_payload_from_env(value: Option<&str>) -> Result<usize, String> {
    match value.map(str::trim).filter(|v| !v.is_empty()) {
        None => Ok(DEFAULT_MAX_PAYLOAD),
        Some(raw) => raw
            .parse::<usize>()
            .ok()
            .filter(|n| *n > 0)
            .ok_or_else(|| format!("CHANNELS_MAX_PAYLOAD must be a whole number of bytes above 0, got {raw:?}.")),
    }
}

/// The upgrade request a client connected with, for `.authorize()`.
#[derive(Debug, Clone)]
pub struct ConnectRequest {
    pub headers: HeaderMap,
    pub uri: Uri,
}

impl ConnectRequest {
    /// A cookie's value from the `Cookie` header.
    pub fn cookie(&self, name: &str) -> Option<String> {
        self.headers
            .get_all(axum::http::header::COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(';'))
            .filter_map(|pair| pair.trim().split_once('='))
            .find(|(k, _)| *k == name)
            .map(|(_, v)| v.to_string())
    }
}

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
    /// The upgrade request (headers, cookies, query).
    pub request: ConnectRequest,
    tx: mpsc::Sender<Message>,
}

impl Client {
    /// Sends `data` (as JSON) to this client only. A client 256 messages
    /// behind misses it.
    pub fn send(&self, data: &Value) {
        let _ = self.tx.try_send(Message::Text(data.to_string().into()));
    }
}

type Hook = Arc<dyn Fn(&Client, &ChannelServer) + Send + Sync>;
type MessageHook = Arc<dyn Fn(&Client, Value, &ChannelServer) + Send + Sync>;
type Authorize = Arc<dyn Fn(ConnectRequest) -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync>;

#[derive(Default, Clone)]
struct Handlers {
    authorize: Option<Authorize>,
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

    /// Decides who may join, from the upgrade request: `false` closes the
    /// connection with 1008 "Not allowed".
    ///
    /// ```ignore
    /// c.channel("team").authorize(|req| async move { req.cookie("session").is_some() }).relay();
    /// ```
    pub fn authorize<F, Fut>(&mut self, f: F) -> &mut Self
    where
        F: Fn(ConnectRequest) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = bool> + Send + 'static,
    {
        self.last().authorize = Some(Arc::new(move |req| Box::pin(f(req))));
        self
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

/// Runs one of a channel's handlers. A panic is logged and goes no further:
/// the client is still taken off the channel when it leaves.
fn handle(event: &str, channel: &str, hook: impl FnOnce()) {
    if catch_unwind(AssertUnwindSafe(hook)).is_err() {
        tracing::error!("[tylix] {event} on channel \"{channel}\" panicked");
    }
}

/// A close reason holds 123 bytes at most, so a long name is left out.
fn unknown_channel(name: &str) -> String {
    if name.len() > 100 {
        "Unknown channel".into()
    } else {
        format!("Unknown channel \"{name}\"")
    }
}

struct Inner {
    id: String,
    max_payload: usize,
    heartbeat: Duration,
    handlers: HashMap<String, Handlers>,
    clients: Mutex<HashMap<String, Vec<Client>>>,
    next: AtomicU64,
    store: Option<Store>,
}

/// A running channel server. Cheap to clone.
#[derive(Clone)]
pub struct ChannelServer(Arc<Inner>);

impl ChannelServer {
    pub(crate) fn with_limits(
        channels: Channels,
        store: Option<Store>,
        max_payload: usize,
        heartbeat: Duration,
    ) -> Self {
        Self(Arc::new(Inner {
            id: uuid_like(),
            max_payload,
            heartbeat,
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
            // Full: that client is behind and misses this one. Closed: gone.
            list.retain(|c| {
                !matches!(
                    c.tx.try_send(Message::Text(text.clone().into())),
                    Err(TrySendError::Closed(_))
                )
            });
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

    async fn connection(self, socket: WebSocket, channel: String, request: ConnectRequest) {
        let (mut sink, mut stream) = socket.split();
        let refuse = |reason: String| {
            Message::Close(Some(CloseFrame {
                code: 1008,
                reason: reason.into(),
            }))
        };
        let Some(handlers) = self.0.handlers.get(&channel).cloned() else {
            let _ = sink.send(refuse(unknown_channel(&channel))).await;
            return;
        };
        if let Some(authorize) = &handlers.authorize {
            let allowed = AssertUnwindSafe(async { authorize(request.clone()).await })
                .catch_unwind()
                .await
                .unwrap_or_else(|_| {
                    tracing::error!("[tylix] authorize on channel \"{channel}\" panicked");
                    false
                });
            if !allowed {
                let _ = sink.send(refuse("Not allowed".into())).await;
                return;
            }
        }
        let (tx, mut rx) = mpsc::channel::<Message>(QUEUE);
        let client = Client {
            id: self.0.next.fetch_add(1, Ordering::Relaxed),
            channel: channel.clone(),
            request,
            tx: tx.clone(),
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
            handle("on_connect", &channel, || hook(&client, &self));
        }
        // Heartbeat: anything from the client (a pong included) since the
        // last ping keeps it.
        let mut ticker = tokio::time::interval(self.0.heartbeat);
        ticker.tick().await;
        let mut alive = true;
        loop {
            let message = tokio::select! {
                message = stream.next() => match message {
                    Some(Ok(message)) => message,
                    _ => break, // closed, or an error (a message over max_payload)
                },
                _ = ticker.tick() => {
                    if !alive {
                        break;
                    }
                    alive = false;
                    let _ = tx.try_send(Message::Ping(Default::default()));
                    continue;
                }
            };
            alive = true;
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
                handle("on_message", &channel, || hook(&client, data, &self));
            }
        }
        if let Some(list) = self.0.clients.lock().expect("channel clients").get_mut(&channel) {
            list.retain(|c| c.id != client.id);
        }
        if let Some(hook) = &handlers.on_disconnect {
            handle("on_disconnect", &channel, || hook(&client, &self));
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

async fn upgrade(State(server): State<ChannelServer>, uri: Uri, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    // url.pathname.slice(1), as Node's ChannelServer reads it.
    let channel = uri.path().strip_prefix('/').unwrap_or(uri.path()).to_string();
    let request = ConnectRequest { headers, uri };
    let max = server.0.max_payload;
    ws.max_message_size(max)
        .max_frame_size(max)
        .on_upgrade(move |socket| server.connection(socket, channel, request))
}

fn uuid_like() -> String {
    format!("rust-{}", tylix_auth::random_hex(12))
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use futures_util::{SinkExt, StreamExt};
    use serde_json::json;
    use tokio_tungstenite::tungstenite::Message;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

    use super::{ChannelServer, Channels, max_payload_from_env};

    async fn start(max_payload: usize, heartbeat: Duration) -> (ChannelServer, u16) {
        let mut channels = Channels::default();
        channels.channel("chat").relay();
        channels
            .channel("team")
            .authorize(|req| async move { req.cookie("session").as_deref() == Some("ok") })
            .relay();
        serve(channels, max_payload, heartbeat).await
    }

    async fn serve(channels: Channels, max_payload: usize, heartbeat: Duration) -> (ChannelServer, u16) {
        let server = ChannelServer::with_limits(channels, None, max_payload, heartbeat);
        let (port_tx, port_rx) = tokio::sync::oneshot::channel();
        let serving = server.clone();
        tokio::spawn(async move {
            let _ = serving
                .serve(0, move |port| {
                    let _ = port_tx.send(port);
                })
                .await;
        });
        (server, port_rx.await.unwrap())
    }

    #[tokio::test]
    async fn a_handler_that_panics_ends_nothing() {
        let mut channels = Channels::default();
        channels
            .channel("chat")
            .on_connect(|_, _| panic!("connect"))
            .on_message(|_, data, server| server.broadcast("chat", json!(data["text"].as_str().unwrap().trim())))
            .on_disconnect(|_, _| panic!("disconnect"));
        channels
            .channel("team")
            .authorize(|_| async { panic!("authorize") })
            .relay();
        let (server, port) = serve(channels, 1024, Duration::from_secs(30)).await;

        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/chat"))
            .await
            .unwrap();
        for text in ["null", "{}", r#"{"text":" hi "}"#] {
            ws.send(Message::text(text)).await.unwrap();
        }
        let got = tokio::time::timeout(Duration::from_secs(3), ws.next()).await.unwrap();
        assert_eq!(got.unwrap().unwrap(), Message::text(r#""hi""#));
        ws.close(None).await.unwrap();
        until(|| server.count("chat") == 0).await;
        assert_eq!(server.count("chat"), 0);

        for (path, reason) in [
            ("team".to_string(), "Not allowed"),
            ("nope".to_string(), "Unknown channel \"nope\""),
            ("a".repeat(5000), "Unknown channel"),
        ] {
            let (mut refused, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/{path}"))
                .await
                .unwrap();
            match refused.next().await {
                Some(Ok(Message::Close(Some(frame)))) => {
                    assert_eq!(frame.code, CloseCode::Policy);
                    assert_eq!(frame.reason.as_str(), reason);
                }
                other => panic!("{path}: {other:?}"),
            }
        }
    }

    async fn until(check: impl Fn() -> bool) {
        for _ in 0..300 {
            if check() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[tokio::test]
    async fn limits_heartbeat_and_authorize() {
        let (server, port) = start(1024, Duration::from_millis(50)).await;

        // authorize: refused with 1008, allowed in.
        let (mut refused, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/team"))
            .await
            .unwrap();
        match refused.next().await {
            Some(Ok(Message::Close(Some(frame)))) => {
                assert_eq!(frame.code, CloseCode::Policy);
                assert_eq!(frame.reason.as_str(), "Not allowed");
            }
            other => panic!("refused: {other:?}"),
        }
        let mut request = format!("ws://127.0.0.1:{port}/team").into_client_request().unwrap();
        request
            .headers_mut()
            .insert("cookie", "theme=dark; session=ok".parse().unwrap());
        let (mut member, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        member
            .send(Message::text(json!({ "text": "hi" }).to_string()))
            .await
            .unwrap();
        // tungstenite answers pings while it is read, as a browser does.
        let got = loop {
            match member.next().await.unwrap().unwrap() {
                Message::Text(t) => break t.to_string(),
                _ => continue,
            }
        };
        assert_eq!(got, r#"{"text":"hi"}"#);

        // A message over max_payload ends the connection.
        let (mut big, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/chat"))
            .await
            .unwrap();
        big.send(Message::text("x".repeat(2000))).await.unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                match big.next().await {
                    None | Some(Err(_)) | Some(Ok(Message::Close(_))) => break,
                    _ => continue,
                }
            }
        })
        .await;
        assert!(ended.is_ok(), "the big message's connection stayed open");

        // A client that never reads never answers pings: it is dropped.
        let (quiet, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/chat"))
            .await
            .unwrap();
        until(|| server.count("chat") == 1).await;
        until(|| server.count("chat") == 0).await;
        assert_eq!(server.count("chat"), 0);
        drop(quiet);

        assert_eq!(max_payload_from_env(None), Ok(64 * 1024));
        assert_eq!(max_payload_from_env(Some("2048")), Ok(2048));
        assert!(max_payload_from_env(Some("lots")).is_err());
    }
}
