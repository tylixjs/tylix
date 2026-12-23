//! A connection that gives a client only so long to send a request's
//! headers, counted from their first byte.
//!
//! hyper's `header_read_timeout` also runs while a kept-alive connection
//! waits for its next request, so it can't be shorter than the keep-alive
//! timeout: a client could take 65 s over each header.

use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::time::{Sleep, sleep};

/// Between requests: the next byte is the start of a request.
const IDLE: u8 = 0;
/// A request's headers are arriving.
const HEAD: u8 = 1;
/// The app has the request; what arrives is its body.
const BUSY: u8 = 2;
/// HTTP/2, or a WebSocket: nothing to time.
const OFF: u8 = 3;

/// What the connection is doing, told by the service it serves.
#[derive(Clone, Default)]
pub(crate) struct Phase(Arc<AtomicU8>);

impl Phase {
    fn get(&self) -> u8 {
        self.0.load(Ordering::Relaxed)
    }

    fn set(&self, phase: u8) {
        if self.get() != OFF {
            self.0.store(phase, Ordering::Relaxed);
        }
    }

    /// A request's headers are in.
    pub(crate) fn request(&self, http2: bool) {
        self.set(if http2 { OFF } else { BUSY });
    }

    /// It is answered; the connection may get another, unless it became
    /// something else (`101`).
    pub(crate) fn answered(&self, upgraded: bool) {
        self.set(if upgraded { OFF } else { IDLE });
    }
}

pub(crate) struct HeadTimeout<S> {
    inner: S,
    phase: Phase,
    limit: Duration,
    // Only when the headers didn't arrive in one piece.
    timer: Option<Pin<Box<Sleep>>>,
}

impl<S> HeadTimeout<S> {
    pub(crate) fn new(inner: S, phase: Phase, limit: Duration) -> Self {
        Self {
            inner,
            phase,
            limit,
            timer: None,
        }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for HeadTimeout<S> {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let before = buf.filled().len();
        let read = Pin::new(&mut this.inner).poll_read(cx, buf);
        if read.is_ready() {
            if this.phase.get() == IDLE && buf.filled().len() > before {
                this.phase.set(HEAD);
                this.timer = None;
            }
            return read;
        }
        if this.phase.get() != HEAD {
            this.timer = None;
            return Poll::Pending;
        }
        let limit = this.limit;
        let timer = this.timer.get_or_insert_with(|| Box::pin(sleep(limit)));
        if timer.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "the request's headers took too long",
            )));
        }
        Poll::Pending
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for HeadTimeout<S> {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        // Still answering: what arrived is the next request, sent early.
        this.timer = None;
        Pin::new(&mut this.inner).poll_write(cx, buf)
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        this.timer = None;
        Pin::new(&mut this.inner).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};
    use tokio::time::Instant;

    use super::*;

    #[tokio::test(start_paused = true)]
    async fn times_headers_and_nothing_else() {
        let (mut client, server) = duplex(64);
        let phase = Phase::default();
        let mut conn = HeadTimeout::new(server, phase.clone(), Duration::from_secs(10));
        let mut buf = [0; 16];
        // Idle for a minute, then a request in one piece.
        let idle = tokio::time::timeout(Duration::from_secs(60), conn.read(&mut buf)).await;
        assert!(idle.is_err(), "waiting for a request isn't timed");
        client.write_all(b"GET /").await.unwrap();
        assert_eq!(conn.read(&mut buf).await.unwrap(), 5);
        // Its body may take longer than the headers (it has its own limit).
        phase.request(false);
        let body = tokio::time::timeout(Duration::from_secs(60), conn.read(&mut buf)).await;
        assert!(body.is_err());
        phase.answered(false);
        // The next one stops in the middle, a byte now and then.
        let started = Instant::now();
        client.write_all(b"GE").await.unwrap();
        assert_eq!(conn.read(&mut buf).await.unwrap(), 2);
        let slow = tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(3)).await;
                if client.write_all(b"T").await.is_err() {
                    return;
                }
            }
        });
        let err = loop {
            if let Err(err) = conn.read(&mut buf).await {
                break err;
            }
        };
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
        assert_eq!(started.elapsed().as_secs(), 10);
        drop(conn);
        slow.await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_websocket_is_left_alone() {
        let (mut client, server) = duplex(64);
        let phase = Phase::default();
        let mut conn = HeadTimeout::new(server, phase.clone(), Duration::from_secs(10));
        phase.request(false);
        phase.answered(true);
        client.write_all(b"frame").await.unwrap();
        let mut buf = [0; 16];
        assert_eq!(conn.read(&mut buf).await.unwrap(), 5);
        let quiet = tokio::time::timeout(Duration::from_secs(600), conn.read(&mut buf)).await;
        assert!(quiet.is_err());
    }
}
