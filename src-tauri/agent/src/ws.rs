//! WebSocket `/ws` (spec §4): RFC 6455 server side with own SHA-1 and base64.
//!
//! std has no `poll`, so instead of the C++ template's single hub thread every upgraded client gets
//! one small reader thread (at most `WS_MAX_CLIENTS`, 64 KiB stack). The thread blocks in `read`
//! with a timeout that is the time to the next ping, so an idle client costs one wake-up per 20 s
//! and no client costs nothing. Writes (replies, events, pings) go through a per-client mutex.

use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::lock;

pub const WS_MAX_CLIENTS: usize = 16;
pub const WS_MAX_MESSAGE: usize = 64 * 1024;
pub const WS_PING: Duration = Duration::from_secs(20);
pub const WS_IDLE: Duration = Duration::from_secs(60);
const WS_SEND_TIMEOUT: Duration = Duration::from_secs(1);
const WS_THREAD_STACK: usize = 64 * 1024;

pub const CLOSE_GOING_AWAY: u16 = 1001;
pub const CLOSE_PROTOCOL: u16 = 1002;
pub const CLOSE_TOO_BIG: u16 = 1009;

// ------------------------------------------------------------------------------- SHA-1 and base64

pub fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let v = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(T[(v >> 18) as usize & 63] as char);
        out.push(T[(v >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { T[(v >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[v as usize & 63] as char } else { '=' });
    }
    out
}

pub fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let mut m = data.to_vec();
    let bits = (data.len() as u64).wrapping_mul(8);
    m.push(0x80);
    while m.len() % 64 != 56 {
        m.push(0);
    }
    m.extend_from_slice(&bits.to_be_bytes());
    for block in m.chunks(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([block[i * 4], block[i * 4 + 1], block[i * 4 + 2], block[i * 4 + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A827999),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let t = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(*wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = t;
        }
        for (hv, x) in h.iter_mut().zip([a, b, c, d, e]) {
            *hv = hv.wrapping_add(x);
        }
    }
    let mut out = [0u8; 20];
    for (i, v) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

/// `Sec-WebSocket-Accept` for a client key.
pub fn accept_key(key: &str) -> String {
    base64(&sha1(format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11").as_bytes()))
}

// ---------------------------------------------------------------------------------------- frames

/// A server frame (unmasked, FIN set).
pub fn frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let n = payload.len();
    let mut f = Vec::with_capacity(n + 10);
    f.push(0x80 | opcode);
    if n < 126 {
        f.push(n as u8);
    } else if n < 65536 {
        f.push(126);
        f.extend_from_slice(&(n as u16).to_be_bytes());
    } else {
        f.push(127);
        f.extend_from_slice(&(n as u64).to_be_bytes());
    }
    f.extend_from_slice(payload);
    f
}

/// Ends a connection so the peer reads everything we sent: shut down our sending side, read until
/// the peer's EOF (at most 1 s), then drop. Closing a socket that still has unread input makes
/// Windows (and Linux) send a reset, and a reset can discard the close frame we just sent.
pub fn close_gracefully(stream: &mut TcpStream) {
    let _ = stream.shutdown(Shutdown::Write);
    let deadline = Instant::now() + Duration::from_secs(1);
    let mut sink = [0u8; 4096];
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        let _ = stream.set_read_timeout(Some(left));
        match stream.read(&mut sink) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
    }
}

pub fn close_frame(code: u16) -> Vec<u8> {
    frame(0x8, &code.to_be_bytes())
}

#[derive(Debug, PartialEq)]
pub enum Parsed {
    /// Not a whole frame yet: read more.
    Incomplete,
    Frame { fin: bool, opcode: u8, payload: Vec<u8>, consumed: usize },
    /// The client must close with this code.
    Fail(u16),
}

/// Parses one client frame from the start of `buf`. `joined` = bytes of the message so far
/// (fragments), so the 64 KiB limit applies to the whole message.
pub fn parse_frame(buf: &[u8], joined: usize, max_message: usize) -> Parsed {
    if buf.len() < 2 {
        return Parsed::Incomplete;
    }
    let fin = buf[0] & 0x80 != 0;
    let opcode = buf[0] & 0x0F;
    if buf[0] & 0x70 != 0 || buf[1] & 0x80 == 0 {
        return Parsed::Fail(CLOSE_PROTOCOL); // reserved bits, or an unmasked client frame
    }
    let (len, mut pos) = match buf[1] & 0x7F {
        126 if buf.len() < 4 => return Parsed::Incomplete,
        126 => (u64::from(u16::from_be_bytes([buf[2], buf[3]])), 4usize),
        127 if buf.len() < 10 => return Parsed::Incomplete,
        127 => (u64::from_be_bytes(buf[2..10].try_into().expect("8 bytes")), 10usize),
        n => (u64::from(n), 2usize),
    };
    if opcode >= 0x8 && (!fin || len > 125) {
        return Parsed::Fail(CLOSE_PROTOCOL); // control frames are short and whole
    }
    if len > max_message as u64 || joined as u64 + len > max_message as u64 {
        return Parsed::Fail(CLOSE_TOO_BIG);
    }
    let len = len as usize;
    if buf.len() < pos + 4 + len {
        return Parsed::Incomplete;
    }
    let mask = [buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]];
    pos += 4;
    let payload: Vec<u8> = buf[pos..pos + len].iter().enumerate().map(|(i, b)| b ^ mask[i % 4]).collect();
    Parsed::Frame { fin, opcode, payload, consumed: pos + len }
}

/// The per-client state machine, socket-free (unit tests drive it directly). Feeds bytes in,
/// returns the frames to send and whether the connection ends.
#[derive(Default)]
pub struct Session {
    pub inbuf: Vec<u8>,
    message: Vec<u8>,
    in_message: bool,
}

pub struct Step {
    pub out: Vec<Vec<u8>>,
    pub close: bool,
}

impl Session {
    pub fn feed(&mut self, bytes: &[u8], max_message: usize, handler: &dyn Fn(&str) -> String) -> Step {
        self.inbuf.extend_from_slice(bytes);
        let mut out = Vec::new();
        loop {
            match parse_frame(&self.inbuf, self.message.len(), max_message) {
                Parsed::Incomplete => return Step { out, close: false },
                Parsed::Fail(code) => {
                    out.push(close_frame(code));
                    return Step { out, close: true };
                }
                Parsed::Frame { fin, opcode, payload, consumed } => {
                    self.inbuf.drain(..consumed);
                    match opcode {
                        0x0..=0x2 => {
                            // A continuation needs a started message; a new data frame needs none.
                            if (opcode == 0x0) != self.in_message {
                                out.push(close_frame(CLOSE_PROTOCOL));
                                return Step { out, close: true };
                            }
                            self.message.extend_from_slice(&payload);
                            self.in_message = !fin;
                            if fin {
                                let text = String::from_utf8_lossy(&self.message).into_owned();
                                self.message = Vec::new(); // give the 64 KiB back, not just clear
                                let reply = handler(&text);
                                if !reply.is_empty() {
                                    out.push(frame(0x1, reply.as_bytes()));
                                }
                            }
                        }
                        0x8 => {
                            out.push(frame(0x8, &payload[..payload.len().min(2)]));
                            return Step { out, close: true };
                        }
                        0x9 => out.push(frame(0xA, &payload)),
                        0xA => {}
                        _ => {
                            out.push(close_frame(CLOSE_PROTOCOL));
                            return Step { out, close: true };
                        }
                    }
                }
            }
        }
    }
}

// ------------------------------------------------------------------------------------- the hub

struct Client {
    id: u64,
    writer: Mutex<TcpStream>,
    dead: AtomicBool,
}

impl Client {
    fn send(&self, bytes: &[u8]) -> bool {
        if self.dead.load(Ordering::Relaxed) {
            return false;
        }
        let mut w = lock(&self.writer);
        if w.write_all(bytes).is_err() {
            self.dead.store(true, Ordering::Relaxed);
            let _ = w.shutdown(Shutdown::Both); // wakes its reader, which cleans up
            return false;
        }
        true
    }
}

/// Every WebSocket client; created before the registry so methods can announce events.
#[derive(Default)]
pub struct Hub {
    clients: Mutex<Vec<Arc<Client>>>,
    next_id: AtomicU64,
    stopping: AtomicBool,
}

pub type WsHandler = Arc<dyn Fn(&str) -> String + Send + Sync>;

impl Hub {
    pub fn new() -> Arc<Hub> {
        Arc::new(Hub::default())
    }

    pub fn clients(&self) -> usize {
        lock(&self.clients).len()
    }

    /// Sends `{"event":...,"data":...}` text to every client.
    pub fn broadcast(&self, text: &str) {
        let f = frame(0x1, text.as_bytes());
        let list = lock(&self.clients).clone();
        for c in list {
            c.send(&f);
        }
    }

    /// Reserves a client slot; `None` when 16 are connected (the caller answers 503).
    pub(crate) fn reserve(&self, stream: &TcpStream) -> Option<u64> {
        let mut list = lock(&self.clients);
        if list.len() >= WS_MAX_CLIENTS || self.stopping.load(Ordering::SeqCst) {
            return None;
        }
        let writer = stream.try_clone().ok()?;
        let _ = writer.set_write_timeout(Some(WS_SEND_TIMEOUT));
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        list.push(Arc::new(Client { id, writer: Mutex::new(writer), dead: AtomicBool::new(false) }));
        Some(id)
    }

    /// Gives back a reserved slot that never became a running client.
    pub(crate) fn release(&self, id: u64) {
        self.remove(id);
    }

    fn remove(&self, id: u64) {
        lock(&self.clients).retain(|c| c.id != id);
    }

    fn client(&self, id: u64) -> Option<Arc<Client>> {
        lock(&self.clients).iter().find(|c| c.id == id).cloned()
    }

    /// Runs a reserved client on its own thread; `on_exit` runs when it ends (frees the slot).
    /// A guard owns the cleanup, so it also runs when the thread cannot be started.
    pub(crate) fn spawn(self: &Arc<Self>, id: u64, stream: TcpStream, handler: WsHandler, on_exit: Box<dyn FnOnce() + Send>) {
        struct Exit {
            hub: Arc<Hub>,
            id: u64,
            on_exit: Option<Box<dyn FnOnce() + Send>>,
        }
        impl Drop for Exit {
            fn drop(&mut self) {
                self.hub.remove(self.id);
                if let Some(f) = self.on_exit.take() {
                    f();
                }
            }
        }
        let exit = Exit { hub: self.clone(), id, on_exit: Some(on_exit) };
        let _ = std::thread::Builder::new().name("ws".into()).stack_size(WS_THREAD_STACK).spawn(move || {
            exit.hub.run(exit.id, stream, handler);
            drop(exit);
        });
    }

    fn run(&self, id: u64, mut stream: TcpStream, handler: WsHandler) {
        let Some(me) = self.client(id) else { return };
        let mut session = Session::default();
        let mut buf = [0u8; 16 * 1024];
        let mut last_seen = Instant::now();
        let mut next_ping = last_seen + WS_PING;
        loop {
            if self.stopping.load(Ordering::SeqCst) || me.dead.load(Ordering::Relaxed) {
                break;
            }
            let wait = next_ping.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
            let _ = stream.set_read_timeout(Some(wait));
            match stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    last_seen = Instant::now();
                    let step = session.feed(&buf[..n], WS_MAX_MESSAGE, &*handler);
                    for f in &step.out {
                        if !me.send(f) {
                            break;
                        }
                    }
                    if step.close {
                        break;
                    }
                    // Keep a large partial frame's buffer only while it is needed.
                    if session.inbuf.is_empty() && session.inbuf.capacity() > 64 * 1024 {
                        session.inbuf = Vec::new();
                    }
                }
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                    let now = Instant::now();
                    if now >= next_ping {
                        if now.duration_since(last_seen) > WS_IDLE {
                            me.send(&close_frame(CLOSE_GOING_AWAY));
                            break;
                        }
                        me.send(&frame(0x9, b"p"));
                        next_ping = now + WS_PING;
                    }
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        me.dead.store(true, Ordering::Relaxed);
        close_gracefully(&mut stream);
    }

    /// Says goodbye (1001) to every client and wakes their threads; new upgrades are refused.
    pub fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        let list = lock(&self.clients).clone();
        for c in list {
            c.send(&close_frame(CLOSE_GOING_AWAY));
            c.dead.store(true, Ordering::Relaxed);
            // Only our sending side: the client reads the close frame, then EOF; its reply or EOF
            // wakes the client's thread, which drains and closes (close_gracefully).
            let _ = lock(&c.writer).shutdown(Shutdown::Write);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn masked(opcode: u8, fin: bool, payload: &[u8]) -> Vec<u8> {
        let mask = [1u8, 2, 3, 4];
        let mut f = vec![(if fin { 0x80 } else { 0 }) | opcode];
        let n = payload.len();
        if n < 126 {
            f.push(0x80 | n as u8);
        } else if n < 65536 {
            f.push(0x80 | 126);
            f.extend_from_slice(&(n as u16).to_be_bytes());
        } else {
            f.push(0x80 | 127);
            f.extend_from_slice(&(n as u64).to_be_bytes());
        }
        f.extend_from_slice(&mask);
        f.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
        f
    }

    #[test]
    fn sha1_base64_and_rfc6455_example() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(&sha1(b"abc")), "qZk+NkcGgWq6PiVxeFDCbJzQ2J0=");
        assert_eq!(base64(&sha1(&[b'a'; 1000])), base64(&sha1(&[b'a'; 1000])));
        // RFC 6455 section 1.3.
        assert_eq!(accept_key("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    }

    #[test]
    fn server_frame_lengths() {
        assert_eq!(frame(1, b"hi"), [0x81, 2, b'h', b'i']);
        assert_eq!(&frame(1, &[0; 200])[..4], [0x81, 126, 0, 200]);
        assert_eq!(&frame(2, &[0; 70000])[..10], [0x82, 127, 0, 0, 0, 0, 0, 1, 0x11, 0x70]);
    }

    #[test]
    fn session_text_fragments_ping_close() {
        let echo = |m: &str| format!("got {m}");
        let mut s = Session::default();
        let step = s.feed(&masked(1, true, b"a"), WS_MAX_MESSAGE, &echo);
        assert_eq!(step.out, [frame(1, b"got a")]);
        // Split across reads, then fragmented.
        let f = masked(1, false, b"he");
        assert!(s.feed(&f[..3], WS_MAX_MESSAGE, &echo).out.is_empty());
        assert!(s.feed(&f[3..], WS_MAX_MESSAGE, &echo).out.is_empty());
        let step = s.feed(&masked(0, true, b"llo"), WS_MAX_MESSAGE, &echo);
        assert_eq!(step.out, [frame(1, b"got hello")]);
        let step = s.feed(&masked(9, true, b"x"), WS_MAX_MESSAGE, &echo);
        assert_eq!((step.out, step.close), (vec![frame(0xA, b"x")], false));
        let step = s.feed(&masked(8, true, &1000u16.to_be_bytes()), WS_MAX_MESSAGE, &echo);
        assert_eq!((step.out, step.close), (vec![close_frame(1000)], true));
    }

    #[test]
    fn session_refuses_bad_frames() {
        let h = |_: &str| String::new();
        let mut unmasked = frame(1, b"hi");
        assert_eq!(Session::default().feed(&unmasked, WS_MAX_MESSAGE, &h).out, [close_frame(CLOSE_PROTOCOL)]);
        unmasked[0] |= 0x40; // RSV1
        assert!(Session::default().feed(&unmasked, WS_MAX_MESSAGE, &h).close);
        let big = masked(1, true, &vec![b'a'; WS_MAX_MESSAGE + 1]);
        assert_eq!(Session::default().feed(&big[..20], WS_MAX_MESSAGE, &h).out, [close_frame(CLOSE_TOO_BIG)], "decided on the header");
        let mut s = Session::default();
        assert!(s.feed(&masked(1, false, &vec![b'a'; 40000]), WS_MAX_MESSAGE, &h).out.is_empty());
        assert_eq!(s.feed(&masked(0, true, &vec![b'a'; 40000]), WS_MAX_MESSAGE, &h).out, [close_frame(CLOSE_TOO_BIG)], "joined fragments count");
        assert!(Session::default().feed(&masked(0, true, b"x"), WS_MAX_MESSAGE, &h).close, "continuation without a start");
        assert!(Session::default().feed(&masked(9, false, b"x"), WS_MAX_MESSAGE, &h).close, "fragmented control frame");
        assert!(Session::default().feed(&masked(3, true, b"x"), WS_MAX_MESSAGE, &h).close, "reserved opcode");
        // A huge 64-bit length must not be trusted for an allocation.
        let mut huge = vec![0x81, 0x80 | 127];
        huge.extend_from_slice(&u64::MAX.to_be_bytes());
        assert_eq!(parse_frame(&huge, 0, WS_MAX_MESSAGE), Parsed::Fail(CLOSE_TOO_BIG));
    }
}
