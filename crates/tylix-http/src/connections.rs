//! Accepting and closing connections: what `axum::serve` does, plus the
//! limits it has no settings for.
//!
//! - An idle keep-alive connection is closed after `KEEP_ALIVE_TIMEOUT_MS`
//!   (65 s, as on Node), and one whose client doesn't finish its request
//!   headers after 10 s, as on Go. Without them a client could hold
//!   connections open for free. (Bodies: `BODY_TIMEOUT_MS`, in body.rs.)
//! - `TCP_NODELAY`, as Node and Go set it, so the pieces of a streamed page
//!   aren't held back.
//! - On SIGTERM: `/ready` answers 503 at once; after `SHUTDOWN_DELAY_MS` no
//!   new connections are accepted, and open requests get
//!   `SHUTDOWN_TIMEOUT_MS` to finish.

use std::io;
use std::net::SocketAddr;
use std::pin::pin;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{ConnectInfo, Request};
use hyper::body::Incoming;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use hyper_util::server::conn::auto::Builder;
use hyper_util::service::TowerToHyperService;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tower::ServiceExt;

use crate::head_timeout::{HeadTimeout, Phase};

/// For a request's headers, from their first byte.
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) struct Timeouts {
    pub(crate) keep_alive: Duration,
    pub(crate) shutdown_delay: Duration,
    pub(crate) shutdown: Duration,
}

/// Serves `router` until `signal` resolves, then drains. `on_signal` runs as
/// soon as it does.
pub(crate) async fn serve(
    listener: TcpListener,
    router: axum::Router,
    timeouts: Timeouts,
    signal: impl Future<Output = ()>,
    on_signal: impl FnOnce(),
) -> io::Result<()> {
    // Dropping `stop` tells every connection to finish; `open` is dropped by
    // each one as it ends.
    let (stop, stopped) = watch::channel(());
    let (open, open_connection) = watch::channel(());
    let accept_all = async {
        loop {
            match listener.accept().await {
                Ok((stream, addr)) => {
                    tokio::spawn(connection(
                        stream,
                        addr,
                        router.clone(),
                        timeouts.keep_alive,
                        stopped.clone(),
                        open_connection.clone(),
                    ));
                }
                Err(err) if is_connection_error(&err) => {}
                Err(err) => {
                    // Out of file descriptors, most likely: closing
                    // connections free some.
                    tracing::error!("accept error: {err}");
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
            }
        }
    };
    let drained = async {
        signal.await;
        on_signal();
        tokio::time::sleep(timeouts.shutdown_delay).await;
    };
    tokio::select! {
        () = accept_all => {},
        () = drained => {},
    }
    drop(listener);
    drop(open_connection);
    drop(stop);
    if tokio::time::timeout(timeouts.shutdown, open.closed()).await.is_err() {
        return Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "Shutdown timed out with requests still open.",
        ));
    }
    Ok(())
}

fn is_connection_error(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::ConnectionRefused | io::ErrorKind::ConnectionAborted | io::ErrorKind::ConnectionReset
    )
}

async fn connection(
    stream: TcpStream,
    addr: SocketAddr,
    router: axum::Router,
    keep_alive: Duration,
    mut stopped: watch::Receiver<()>,
    open: watch::Receiver<()>,
) {
    let _ = stream.set_nodelay(true);
    // hyper's own timeout starts with the first byte. (readable() can
    // return before there is one.)
    let mut byte = [0; 1];
    tokio::select! {
        first = tokio::time::timeout(keep_alive, stream.peek(&mut byte)) => {
            if !matches!(first, Ok(Ok(1))) {
                return;
            }
        }
        _ = stopped.changed() => return,
    }
    let phase = Phase::default();
    let (asked, answered) = (phase.clone(), phase.clone());
    let service = router
        .into_service::<Body>()
        .map_response(move |res: axum::response::Response| {
            answered.answered(res.status() == axum::http::StatusCode::SWITCHING_PROTOCOLS);
            res
        })
        .map_request(move |req: Request<Incoming>| {
            asked.request(req.version() == axum::http::Version::HTTP_2);
            let mut req = req.map(Body::new);
            req.extensions_mut().insert(ConnectInfo(addr));
            req
        });
    let mut builder = Builder::new(TokioExecutor::new());
    builder.http1().timer(TokioTimer::new()).header_read_timeout(keep_alive);
    // HTTP/2 WebSockets use CONNECT.
    builder.http2().timer(TokioTimer::new()).enable_connect_protocol();
    let mut conn = pin!(builder.serve_connection_with_upgrades(
        TokioIo::new(HeadTimeout::new(stream, phase, HEAD_TIMEOUT)),
        TowerToHyperService::new(service)
    ));
    let mut stopping = false;
    loop {
        tokio::select! {
            result = conn.as_mut() => {
                if let Err(err) = result {
                    tracing::trace!("connection from {addr}: {err}");
                }
                break;
            }
            _ = stopped.changed(), if !stopping => {
                stopping = true;
                conn.as_mut().graceful_shutdown();
            }
        }
    }
    drop(open);
}
