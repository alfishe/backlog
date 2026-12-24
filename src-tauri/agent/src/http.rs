//! The HTTP/1.1 server of the Rust template (spec §2): keep-alive, `Content-Length` bodies, every
//! limit a constant below.
//!
//! Threads: one acceptor (blocking `accept`), a fixed pool of workers (one connection each at a
//! time, keep-alive) fed by a queue, and one small thread per WebSocket client (`ws.rs`). Nothing
//! wakes up on a timer while idle: the acceptor and the workers block in the kernel. Memory is
//! bounded by the limits: connections x (headers + body).

use std::collections::VecDeque;
use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::lock;
use crate::ws::{self, Hub, WsHandler};

// The limits of spec §2 (defaults; `Config` can change them, e.g. in tests).
pub const MAX_HEADER_BYTES: usize = 16 * 1024;
pub const MAX_BODY_BYTES: usize = 1024 * 1024;
pub const MAX_CONNECTIONS: usize = 64;
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(5);
pub const MAX_REQUESTS_PER_CONNECTION: usize = 100;
pub const WORKERS: usize = 4;
/// Stack of a worker: JSON depth is bounded (64), so handlers need little. Only touched pages
/// count as resident memory.
pub const WORKER_STACK: usize = 256 * 1024;
const READ_CHUNK: usize = 16 * 1024;

#[derive(Clone, Debug)]
pub struct Config {
    pub host: String,
    pub port: u16,
    pub workers: usize,
    pub max_connections: usize,
    pub max_header_bytes: usize,
    pub max_body_bytes: usize,
    pub request_timeout: Duration,
    pub idle_timeout: Duration,
    pub max_requests_per_connection: usize,
}

impl Default for Config {
    fn default() -> Config {
        Config {
            host: "127.0.0.1".into(),
            port: 0,
            workers: WORKERS,
            max_connections: MAX_CONNECTIONS,
            max_header_bytes: MAX_HEADER_BYTES,
            max_body_bytes: MAX_BODY_BYTES,
            request_timeout: REQUEST_TIMEOUT,
            idle_timeout: IDLE_TIMEOUT,
            max_requests_per_connection: MAX_REQUESTS_PER_CONNECTION,
        }
    }
}

#[derive(Debug, Default)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub query: String,
    /// Names lower-case.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
}

#[derive(Debug)]
pub struct Response {
    pub status: u16,
    pub content_type: &'static str,
    pub body: String,
    pub headers: Vec<(&'static str, String)>,
}

impl Response {
    pub fn json(status: u16, body: String) -> Response {
        Response { status, content_type: "application/json", body, headers: Vec::new() }
    }
    fn error(status: u16, code: &str, message: &str) -> Response {
        Response::json(status, format!(r#"{{"error":{{"code":"{code}","message":"{message}"}}}}"#))
    }
}

pub type Handler = Arc<dyn Fn(&Request) -> Response + Send + Sync>;

fn reason(status: u16) -> &'static str {
    match status {
        101 => "Switching Protocols",
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Status",
    }
}

/// The wire form of a response: `Content-Type`, `Content-Length`, `Cache-Control: no-store` always.
pub fn serialize(r: &Response, keep_alive: bool) -> Vec<u8> {
    let mut head = format!("HTTP/1.1 {} {}\r\n", r.status, reason(r.status));
    head.push_str(&format!("Content-Type: {}\r\n", r.content_type)); // every answer, even an empty 202
    head.push_str(&format!("Content-Length: {}\r\nCache-Control: no-store\r\n", r.body.len()));
    head.push_str(if keep_alive { "Connection: keep-alive\r\n" } else { "Connection: close\r\n" });
    for (k, v) in &r.headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    let mut out = head.into_bytes();
    out.extend_from_slice(r.body.as_bytes());
    out
}

/// What the head of a request says, or the error answer to send before closing.
#[derive(Debug)]
pub enum Head {
    Ok { req: Request, body_len: usize },
    Fail(u16, &'static str, &'static str),
}

/// Parses a request head (without the final CRLFCRLF) and checks it against the limits.
pub fn parse_head(head: &[u8], max_body: usize) -> Head {
    let text = String::from_utf8_lossy(head);
    let mut lines = text.split("\r\n");
    let line = lines.next().unwrap_or("");
    let mut parts = line.split(' ');
    let (Some(method), Some(target), Some(version), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return Head::Fail(400, "invalid_argument", "bad request line");
    };
    if method.is_empty() || !target.starts_with('/') || !version.starts_with("HTTP/1.") {
        return Head::Fail(400, "invalid_argument", "bad request line");
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let mut req = Request { method: method.into(), path: path.into(), query: query.into(), ..Request::default() };
    for h in lines {
        let Some((k, v)) = h.split_once(':') else { continue };
        req.headers.push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
    }
    if version == "HTTP/1.0" && !req.header("connection").is_some_and(|c| c.eq_ignore_ascii_case("keep-alive")) {
        req.headers.push(("connection".into(), "close".into()));
    }
    if req.header("transfer-encoding").is_some_and(|t| t.to_ascii_lowercase().contains("chunked")) {
        return Head::Fail(400, "invalid_argument", "chunked requests are not supported; send Content-Length");
    }
    let body_len = match req.header("content-length") {
        None => 0,
        Some(cl) if cl.is_empty() || !cl.bytes().all(|c| c.is_ascii_digit()) => {
            return Head::Fail(400, "invalid_argument", "bad Content-Length");
        }
        // Long digit strings overflow the parse: they are over the limit anyway.
        Some(cl) => cl.parse::<usize>().unwrap_or(usize::MAX),
    };
    if body_len > max_body {
        return Head::Fail(413, "too_large", "the body is over the limit (1 MiB)");
    }
    Head::Ok { req, body_len }
}

/// Browsers let any page send requests to local ports, and a page can point its own host name
/// at 127.0.0.1. Programs send no `Origin`, and they name the address they connect to.
fn from_web_page(req: &Request) -> bool {
    let host = req.header("host").map(|h| h.split(':').next().unwrap_or(h));
    req.header("origin").is_some() || !matches!(host, Some("127.0.0.1" | "localhost"))
}

struct Inner {
    cfg: Config,
    handler: Handler,
    ws_handler: WsHandler,
    hub: Arc<Hub>,
    stopping: AtomicBool,
    open: Arc<AtomicUsize>,
    queue: Mutex<VecDeque<(u64, TcpStream)>>,
    queue_cv: Condvar,
    /// A second handle of every open HTTP connection, so `stop` can wake blocked workers.
    live: Mutex<Vec<(u64, TcpStream)>>,
    next_id: AtomicU64,
}

pub struct Server {
    inner: Arc<Inner>,
    addr: SocketAddr,
    threads: Vec<JoinHandle<()>>,
}

impl Server {
    /// Binds and starts the threads. The port is known when this returns.
    pub fn start(cfg: Config, handler: Handler, ws_handler: WsHandler, hub: Arc<Hub>) -> std::io::Result<Server> {
        let listener = TcpListener::bind((cfg.host.as_str(), cfg.port))?;
        let addr = listener.local_addr()?;
        let inner = Arc::new(Inner {
            cfg,
            handler,
            ws_handler,
            hub,
            stopping: AtomicBool::new(false),
            open: Arc::new(AtomicUsize::new(0)),
            queue: Mutex::new(VecDeque::new()),
            queue_cv: Condvar::new(),
            live: Mutex::new(Vec::new()),
            next_id: AtomicU64::new(1),
        });
        let mut threads = Vec::new();
        for i in 0..inner.cfg.workers.max(1) {
            let me = inner.clone();
            threads.push(std::thread::Builder::new().name(format!("http-{i}")).stack_size(WORKER_STACK).spawn(move || me.worker())?);
        }
        let me = inner.clone();
        threads.push(std::thread::Builder::new().name("accept".into()).stack_size(64 * 1024).spawn(move || me.accept_loop(listener))?);
        Ok(Server { inner, addr, threads })
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    /// Open connections (HTTP and WebSocket); for tests.
    pub fn open_connections(&self) -> usize {
        self.inner.open.load(Ordering::SeqCst)
    }

    /// Stops accepting, wakes and joins every thread, closes every connection.
    pub fn stop(&mut self) {
        if self.inner.stopping.swap(true, Ordering::SeqCst) {
            return;
        }
        // Wake the acceptor with a connection of our own; it sees `stopping` and leaves.
        let wake = match self.addr {
            SocketAddr::V4(a) if a.ip().is_unspecified() => SocketAddr::from(([127, 0, 0, 1], a.port())),
            SocketAddr::V6(a) if a.ip().is_unspecified() => SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, a.port())),
            a => a,
        };
        let _ = TcpStream::connect_timeout(&wake, Duration::from_millis(500));
        self.inner.queue_cv.notify_all();
        // WebSocket clients first: a just-upgraded socket can still be in `live` for a moment,
        // and it must get its 1001 close before the shutdown below.
        self.inner.hub.stop();
        for (_, s) in lock(&self.inner.live).iter() {
            let _ = s.shutdown(Shutdown::Both);
        }
        for t in self.threads.drain(..) {
            let _ = t.join();
        }
        lock(&self.inner.queue).clear();
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Gives back the connection slot (and the `live` entry) whatever way a connection ends.
struct Slot<'a> {
    inner: &'a Inner,
    id: u64,
    held: bool,
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        lock(&self.inner.live).retain(|(i, _)| *i != self.id);
        if self.held {
            self.inner.open.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

enum Got {
    Data,
    Closed,
    TimedOut,
}

impl Inner {
    fn accept_loop(self: Arc<Self>, listener: TcpListener) {
        for conn in listener.incoming() {
            if self.stopping.load(Ordering::SeqCst) {
                break;
            }
            let Ok(mut s) = conn else {
                // EMFILE and friends: back off a little instead of spinning.
                std::thread::sleep(Duration::from_millis(10));
                continue;
            };
            if self.open.load(Ordering::SeqCst) >= self.cfg.max_connections {
                let busy = Response {
                    headers: vec![("Retry-After", "1".into())],
                    ..Response::error(503, "busy", "too many connections, retry")
                };
                let _ = s.set_write_timeout(Some(Duration::from_millis(200)));
                let _ = s.write_all(&serialize(&busy, false));
                let _ = s.shutdown(Shutdown::Write);
                continue;
            }
            let _ = s.set_nodelay(true);
            self.open.fetch_add(1, Ordering::SeqCst);
            let id = self.next_id.fetch_add(1, Ordering::Relaxed);
            if let Ok(dup) = s.try_clone() {
                lock(&self.live).push((id, dup));
            }
            lock(&self.queue).push_back((id, s));
            self.queue_cv.notify_one();
        }
    }

    fn worker(self: Arc<Self>) {
        loop {
            let (id, s) = {
                let mut q = lock(&self.queue);
                loop {
                    if self.stopping.load(Ordering::SeqCst) {
                        return;
                    }
                    if let Some(c) = q.pop_front() {
                        break c;
                    }
                    q = self.queue_cv.wait(q).unwrap_or_else(|e| e.into_inner());
                }
            };
            let mut slot = Slot { inner: &self, id, held: true };
            if self.serve(s) {
                slot.held = false; // a WebSocket thread owns the connection (and its slot) now
            }
        }
    }

    /// Reads what is there within `timeout`, in slices of at most 1 s with a look at `stopping`
    /// between them: on Windows a `shutdown` from `stop()` does not wake a blocked `recv`, so a
    /// keep-alive wait would otherwise hold `stop()` for the whole idle timeout.
    fn read_some(&self, s: &mut TcpStream, buf: &mut Vec<u8>, chunk: &mut [u8], timeout: Duration) -> Got {
        let deadline = Instant::now() + timeout.max(Duration::from_millis(1));
        loop {
            if self.stopping.load(Ordering::SeqCst) {
                return Got::Closed;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Got::TimedOut;
            }
            let _ = s.set_read_timeout(Some(left.min(Duration::from_secs(1))));
            match s.read(chunk) {
                Ok(0) => return Got::Closed,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    return Got::Data;
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => continue,
                Err(_) => return Got::Closed,
            }
        }
    }

    /// Waits for the next request on an open connection. Gives the worker up when another
    /// connection needs it: a few idle clients would otherwise block all others.
    fn read_next(&self, s: &mut TcpStream, buf: &mut Vec<u8>, chunk: &mut [u8]) -> Got {
        let deadline = Instant::now() + self.cfg.idle_timeout;
        while Instant::now() < deadline && lock(&self.queue).is_empty() {
            match self.read_some(s, buf, chunk, Duration::from_millis(100)) {
                Got::TimedOut => {}
                got => return got,
            }
        }
        Got::TimedOut
    }

    fn fail(s: &mut TcpStream, status: u16, code: &str, message: &str) {
        let _ = s.set_write_timeout(Some(Duration::from_secs(1)));
        let _ = s.write_all(&serialize(&Response::error(status, code, message), false));
        let _ = s.shutdown(Shutdown::Write);
        // Closing with unread data resets the connection, and the client may lose the answer.
        // So read what is still on its way, but only for a moment.
        let end = Instant::now() + Duration::from_millis(200);
        let mut rest = [0; READ_CHUNK];
        loop {
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() || s.set_read_timeout(Some(left)).is_err() || !matches!(s.read(&mut rest), Ok(n) if n > 0) {
                break;
            }
        }
    }

    /// Serves one connection until it closes; true when it became a WebSocket.
    fn serve(&self, mut s: TcpStream) -> bool {
        let cfg = &self.cfg;
        let mut inbuf: Vec<u8> = Vec::new();
        let mut chunk = [0u8; READ_CHUNK];
        let _ = s.set_write_timeout(Some(cfg.request_timeout));
        for served in 0..cfg.max_requests_per_connection {
            if self.stopping.load(Ordering::SeqCst) {
                return false;
            }
            // Wait for the first byte of a request (keep-alive idle), then for the whole of it.
            if inbuf.is_empty() {
                let got = if served == 0 {
                    self.read_some(&mut s, &mut inbuf, &mut chunk, cfg.request_timeout)
                } else {
                    self.read_next(&mut s, &mut inbuf, &mut chunk)
                };
                if !matches!(got, Got::Data) {
                    return false;
                }
            }
            let deadline = Instant::now() + cfg.request_timeout;
            let left = || deadline.saturating_duration_since(Instant::now());
            let mut scanned = 0;
            let hend = loop {
                if let Some(p) = inbuf[scanned..].windows(4).position(|w| w == b"\r\n\r\n") {
                    break scanned + p;
                }
                scanned = inbuf.len().saturating_sub(3);
                if inbuf.len() > cfg.max_header_bytes {
                    Self::fail(&mut s, 431, "too_large", "headers too large (16 KiB)");
                    return false;
                }
                match self.read_some(&mut s, &mut inbuf, &mut chunk, left()) {
                    Got::Data => {}
                    Got::Closed => return false,
                    Got::TimedOut => {
                        Self::fail(&mut s, 408, "timeout", "the request did not arrive in time");
                        return false;
                    }
                }
            };
            if hend > cfg.max_header_bytes {
                Self::fail(&mut s, 431, "too_large", "headers too large (16 KiB)");
                return false;
            }
            let (mut req, body_len) = match parse_head(&inbuf[..hend], cfg.max_body_bytes) {
                Head::Ok { req, body_len } => (req, body_len),
                Head::Fail(status, code, message) => {
                    Self::fail(&mut s, status, code, message);
                    return false;
                }
            };
            if from_web_page(&req) {
                Self::fail(&mut s, 403, "denied", "requests from web pages are refused");
                return false;
            }
            inbuf.drain(..hend + 4);
            while inbuf.len() < body_len {
                match self.read_some(&mut s, &mut inbuf, &mut chunk, left()) {
                    Got::Data => {}
                    Got::Closed => return false,
                    Got::TimedOut => {
                        Self::fail(&mut s, 408, "timeout", "the body did not arrive in time");
                        return false;
                    }
                }
            }
            req.body = inbuf.drain(..body_len).collect();
            // Do not keep a 1 MiB buffer around for the rest of a keep-alive connection.
            if inbuf.capacity() > 64 * 1024 {
                inbuf.shrink_to(READ_CHUNK);
            }

            if req.method == "GET" && req.path == "/ws" && req.header("upgrade").is_some_and(|u| u.eq_ignore_ascii_case("websocket")) {
                return self.upgrade(s, &req);
            }
            let resp = catch_unwind(AssertUnwindSafe(|| (self.handler)(&req)))
                .unwrap_or_else(|_| Response::error(500, "internal", "the handler failed"));
            let keep = served + 1 < cfg.max_requests_per_connection
                && !req.header("connection").is_some_and(|c| c.eq_ignore_ascii_case("close"))
                && lock(&self.queue).is_empty()
                && !self.stopping.load(Ordering::SeqCst);
            if s.write_all(&serialize(&resp, keep)).is_err() || !keep {
                return false;
            }
        }
        false
    }

    fn upgrade(&self, mut s: TcpStream, req: &Request) -> bool {
        let Some(key) = req.header("sec-websocket-key").filter(|k| !k.is_empty()) else {
            Self::fail(&mut s, 400, "invalid_argument", "no Sec-WebSocket-Key");
            return false;
        };
        let Some(id) = self.hub.reserve(&s) else {
            Self::fail(&mut s, 503, "busy", "too many WebSocket clients");
            return false;
        };
        let hs = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
            ws::accept_key(key)
        );
        if s.write_all(hs.as_bytes()).is_err() {
            self.hub.release(id);
            return false;
        }
        // The connection keeps its slot until the WebSocket thread ends, which gives it back.
        let open = self.open.clone();
        self.hub.spawn(id, s, self.ws_handler.clone(), Box::new(move || {
            open.fetch_sub(1, Ordering::SeqCst);
        }));
        true
    }
}
