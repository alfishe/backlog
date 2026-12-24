#include "net.hpp"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <system_error>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>
#endif

namespace mcpt::net {

#ifdef _WIN32
const socket_t kInvalidSocket = static_cast<socket_t>(INVALID_SOCKET);
static int last_error() { return WSAGetLastError(); }
static bool would_block(int e) { return e == WSAEWOULDBLOCK; }
static void close_socket(socket_t s) { ::closesocket(static_cast<SOCKET>(s)); }
#else
const socket_t kInvalidSocket = -1;
static int last_error() { return errno; }
static bool would_block(int e) { return e == EAGAIN || e == EWOULDBLOCK || e == EINPROGRESS; }
static void close_socket(socket_t s) { ::close(s); }
#endif

void init() {
    static std::once_flag once;
    std::call_once(once, [] {
#ifdef _WIN32
        WSADATA d;
        (void)WSAStartup(MAKEWORD(2, 2), &d);
#else
        ::signal(SIGPIPE, SIG_IGN);
#endif
    });
}

static void set_nonblocking(socket_t s, bool on) {
#ifdef _WIN32
    u_long mode = on ? 1 : 0;
    ioctlsocket(static_cast<SOCKET>(s), FIONBIO, &mode);
#else
    int fl = fcntl(s, F_GETFL, 0);
    fcntl(s, F_SETFL, on ? (fl | O_NONBLOCK) : (fl & ~O_NONBLOCK));
#endif
}

static int poll_one(socket_t s, short events, int timeout_ms) {
#ifdef _WIN32
    WSAPOLLFD p{static_cast<SOCKET>(s), events, 0};
    return WSAPoll(&p, 1, timeout_ms);
#else
    pollfd p{s, events, 0};
    int r;
    do {
        r = ::poll(&p, 1, timeout_ms);
    } while (r < 0 && errno == EINTR);
    return r;
#endif
}

bool wait_readable(socket_t s, int timeout_ms) { return poll_one(s, POLLIN, timeout_ms) > 0; }

Socket& Socket::operator=(Socket&& o) noexcept {
    if (this != &o) {
        close();
        s_ = std::exchange(o.s_, kInvalidSocket);
    }
    return *this;
}

void Socket::close() {
    if (s_ != kInvalidSocket) close_socket(std::exchange(s_, kInvalidSocket));
}

void Socket::shutdown_send() {
#ifdef _WIN32
    if (valid()) ::shutdown(static_cast<SOCKET>(s_), SD_SEND);
#else
    if (valid()) ::shutdown(s_, SHUT_WR);
#endif
}

bool Socket::send_all(std::string_view data, int timeout_ms) {
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
    while (!data.empty()) {
#ifdef _WIN32
        const int n = ::send(static_cast<SOCKET>(s_), data.data(), static_cast<int>(std::min<std::size_t>(data.size(), 1 << 30)), 0);
#elif defined(MSG_NOSIGNAL)
        const auto n = ::send(s_, data.data(), data.size(), MSG_NOSIGNAL);
#else
        const auto n = ::send(s_, data.data(), data.size(), 0);
#endif
        if (n > 0) {
            data.remove_prefix(static_cast<std::size_t>(n));
            continue;
        }
        if (n < 0 && !would_block(last_error())
#ifndef _WIN32
            && errno != EINTR
#endif
        )
            return false;
        const auto left = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - std::chrono::steady_clock::now()).count();
        if (left <= 0 || poll_one(s_, POLLOUT, static_cast<int>(left)) <= 0) return false;
    }
    return true;
}

std::optional<std::size_t> Socket::recv_some(char* buf, std::size_t n, int timeout_ms) {
    if (timeout_ms >= 0 && poll_one(s_, POLLIN, timeout_ms) <= 0) return std::nullopt;
    for (;;) {
#ifdef _WIN32
        const int r = ::recv(static_cast<SOCKET>(s_), buf, static_cast<int>(std::min<std::size_t>(n, 1 << 30)), 0);
#else
        const auto r = ::recv(s_, buf, n, 0);
        if (r < 0 && errno == EINTR) continue;
#endif
        if (r < 0) {
            if (would_block(last_error()) && poll_one(s_, POLLIN, timeout_ms) > 0) continue;
            return std::nullopt;
        }
        return static_cast<std::size_t>(r);
    }
}

std::optional<Socket> connect_tcp(const std::string& host, uint16_t port, int timeout_ms, std::string* err) {
    init();
    addrinfo hints{};
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    addrinfo* res = nullptr;
    const std::string ps = std::to_string(port);
    if (int rc = getaddrinfo(host.c_str(), ps.c_str(), &hints, &res); rc != 0) {
        if (err) *err = "cannot resolve " + host;
        return std::nullopt;
    }
    std::optional<Socket> out;
    std::string why = "connection refused";
    for (addrinfo* a = res; a && !out; a = a->ai_next) {
        Socket s(::socket(a->ai_family, a->ai_socktype, a->ai_protocol));
        if (!s.valid()) continue;
        set_nonblocking(s.get(), true);
        int rc = ::connect(s.get(), a->ai_addr, static_cast<int>(a->ai_addrlen));
        if (rc != 0) {
            if (!would_block(last_error())) continue;
            if (poll_one(s.get(), POLLOUT, timeout_ms) <= 0) {
                why = "connect timed out";
                continue;
            }
            int soerr = 0;
            socklen_t len = sizeof soerr;
            getsockopt(s.get(), SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&soerr), &len);
            if (soerr != 0) continue;
        }
        int one = 1;
        setsockopt(s.get(), IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&one), sizeof one);
        out = std::move(s);
    }
    freeaddrinfo(res);
    if (!out && err) *err = why;
    return out;
}

std::optional<Socket> listen_tcp(const std::string& host, uint16_t port, int backlog, std::string* err) {
    init();
    addrinfo hints{};
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_flags = AI_PASSIVE;
    addrinfo* res = nullptr;
    const std::string ps = std::to_string(port);
    if (getaddrinfo(host.c_str(), ps.c_str(), &hints, &res) != 0) {
        if (err) *err = "cannot resolve " + host;
        return std::nullopt;
    }
    std::optional<Socket> out;
    for (addrinfo* a = res; a && !out; a = a->ai_next) {
        Socket s(::socket(a->ai_family, a->ai_socktype, a->ai_protocol));
        if (!s.valid()) continue;
        int one = 1;
#ifdef _WIN32
        setsockopt(s.get(), SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<const char*>(&one), sizeof one);
#else
        setsockopt(s.get(), SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
#endif
        if (::bind(s.get(), a->ai_addr, static_cast<int>(a->ai_addrlen)) != 0) {
            if (err) *err = "cannot bind " + host + ":" + ps + " (" + std::to_string(last_error()) + ")";
            continue;
        }
        if (::listen(s.get(), backlog) != 0) continue;
        out = std::move(s);
    }
    freeaddrinfo(res);
    return out;
}

uint16_t local_port(const Socket& s) {
    sockaddr_storage ss{};
    socklen_t len = sizeof ss;
    if (getsockname(s.get(), reinterpret_cast<sockaddr*>(&ss), &len) != 0) return 0;
    if (ss.ss_family == AF_INET) return ntohs(reinterpret_cast<sockaddr_in*>(&ss)->sin_port);
    if (ss.ss_family == AF_INET6) return ntohs(reinterpret_cast<sockaddr_in6*>(&ss)->sin6_port);
    return 0;
}

std::optional<Socket> accept_from(const Socket& listener, int timeout_ms) {
    if (poll_one(listener.get(), POLLIN, timeout_ms) <= 0) return std::nullopt;
    Socket s(::accept(listener.get(), nullptr, nullptr));
    if (!s.valid()) return std::nullopt;
    set_nonblocking(s.get(), true);   // all I/O goes through poll with timeouts
    int one = 1;
    setsockopt(s.get(), IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&one), sizeof one);
    return s;
}

// ------------------------------------------------------------------------------------ HTTP client

std::optional<Url> parse_url(std::string_view url) {
    constexpr std::string_view scheme = "http://";
    if (url.substr(0, scheme.size()) != scheme) return std::nullopt;
    url.remove_prefix(scheme.size());
    Url u;
    const auto slash = url.find('/');
    std::string_view hostport = url.substr(0, slash);
    u.path = slash == std::string_view::npos ? "/" : std::string(url.substr(slash));
    if (!hostport.empty() && hostport.front() == '[') {   // [::1]:port
        const auto close = hostport.find(']');
        if (close == std::string_view::npos) return std::nullopt;
        u.host = std::string(hostport.substr(1, close - 1));
        hostport.remove_prefix(close + 1);
        if (!hostport.empty() && hostport.front() == ':') hostport.remove_prefix(1);
        else hostport = {};
    } else {
        const auto colon = hostport.rfind(':');
        u.host = std::string(hostport.substr(0, colon));
        hostport = colon == std::string_view::npos ? std::string_view{} : hostport.substr(colon + 1);
    }
    if (!hostport.empty()) {
        unsigned p = 0;
        for (char c : hostport) {
            if (c < '0' || c > '9') return std::nullopt;
            p = p * 10 + static_cast<unsigned>(c - '0');
            if (p > 65535) return std::nullopt;
        }
        u.port = static_cast<uint16_t>(p);
    }
    if (u.host.empty()) return std::nullopt;
    return u;
}

std::string HttpResponse::header(std::string_view name) const {
    for (const auto& [k, v] : headers)
        if (k == name) return v;
    return {};
}

static std::string lower(std::string s) {
    for (char& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return s;
}

std::optional<HttpResponse> http_request(const Url& url, std::string_view method, std::string_view path,
                                         std::string_view body, std::string_view content_type, int timeout_ms,
                                         HttpFailure* why, std::string* err, std::size_t max_body) {
    auto set = [&](HttpFailure f, std::string m) {
        if (why) *why = f;
        if (err) *err = std::move(m);
        return std::nullopt;
    };
    if (why) *why = HttpFailure::None;
    std::string cerr;
    auto s = connect_tcp(url.host, url.port, std::min(timeout_ms, 5000), &cerr);
    if (!s) return set(HttpFailure::Unreachable, cerr);
    std::string req;
    req.reserve(256 + body.size());
    req.append(method).append(" ").append(path).append(" HTTP/1.1\r\nHost: ").append(url.host).append(":")
        .append(std::to_string(url.port)).append("\r\nConnection: close\r\nAccept: application/json\r\n");
    if (!content_type.empty()) req.append("Content-Type: ").append(content_type).append("\r\n");
    if (method != "GET") req.append("Content-Length: ").append(std::to_string(body.size())).append("\r\n");
    req.append("\r\n").append(body);
    if (!s->send_all(req, timeout_ms)) return set(HttpFailure::ConnectionLost, "send failed");

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
    auto left = [&] {
        return static_cast<int>(std::max<int64_t>(
            0, std::chrono::duration_cast<std::chrono::milliseconds>(deadline - std::chrono::steady_clock::now()).count()));
    };
    std::string in;
    char buf[16384];
    bool eof = false;
    auto more = [&]() -> int {   // 1 = got bytes, 0 = EOF, -1 = timeout/error
        auto n = s->recv_some(buf, sizeof buf, left());
        if (!n) return -1;
        if (*n == 0) {
            eof = true;
            return 0;
        }
        in.append(buf, *n);
        return 1;
    };
    std::size_t hend;
    while ((hend = in.find("\r\n\r\n")) == std::string::npos) {
        if (in.size() > 65536) return set(HttpFailure::BadResponse, "headers too long");
        const int r = more();
        if (r < 0) return set(left() == 0 ? HttpFailure::Timeout : HttpFailure::ConnectionLost, "no answer");
        if (r == 0) return set(HttpFailure::ConnectionLost, "connection closed before the answer");
    }
    HttpResponse resp;
    {
        std::string_view head(in.data(), hend);
        const auto eol = head.find("\r\n");
        std::string_view status = head.substr(0, eol);
        if (status.size() < 12 || status.substr(0, 5) != "HTTP/") return set(HttpFailure::BadResponse, "not HTTP");
        resp.status = std::atoi(std::string(status.substr(9, 3)).c_str());
        std::string_view rest = eol == std::string_view::npos ? std::string_view{} : head.substr(eol + 2);
        while (!rest.empty()) {
            const auto e = rest.find("\r\n");
            std::string_view line = rest.substr(0, e);
            rest = e == std::string_view::npos ? std::string_view{} : rest.substr(e + 2);
            const auto c = line.find(':');
            if (c == std::string_view::npos) continue;
            std::string_view v = line.substr(c + 1);
            while (!v.empty() && (v.front() == ' ' || v.front() == '\t')) v.remove_prefix(1);
            resp.headers.emplace_back(lower(std::string(line.substr(0, c))), std::string(v));
        }
    }
    in.erase(0, hend + 4);
    const std::string te = lower(resp.header("transfer-encoding"));
    const std::string cl = resp.header("content-length");
    if (te.find("chunked") != std::string::npos) {
        std::string out;
        std::size_t pos = 0;
        for (;;) {
            std::size_t le;
            while ((le = in.find("\r\n", pos)) == std::string::npos) {
                if (more() <= 0) return set(HttpFailure::ConnectionLost, "answer cut short");
            }
            const std::size_t size = std::strtoull(in.substr(pos, le - pos).c_str(), nullptr, 16);
            pos = le + 2;
            if (size == 0) break;
            if (out.size() + size > max_body) return set(HttpFailure::BadResponse, "answer too large");
            while (in.size() < pos + size + 2) {
                if (more() <= 0) return set(HttpFailure::ConnectionLost, "answer cut short");
            }
            out.append(in, pos, size);
            pos += size + 2;
        }
        resp.body = std::move(out);
    } else if (!cl.empty()) {
        const std::size_t n = std::strtoull(cl.c_str(), nullptr, 10);
        if (n > max_body) return set(HttpFailure::BadResponse, "answer too large");
        while (in.size() < n) {
            if (more() <= 0) return set(HttpFailure::ConnectionLost, "answer cut short");
        }
        in.resize(n);
        resp.body = std::move(in);
    } else {
        while (!eof) {
            if (in.size() > max_body) return set(HttpFailure::BadResponse, "answer too large");
            if (more() < 0) return set(HttpFailure::ConnectionLost, "answer cut short");
        }
        resp.body = std::move(in);
    }
    return resp;
}

// ------------------------------------------------------------------------------------- processes

uint32_t current_pid() {
#ifdef _WIN32
    return static_cast<uint32_t>(GetCurrentProcessId());
#else
    return static_cast<uint32_t>(::getpid());
#endif
}

bool pid_alive(uint32_t pid) {
    if (pid == 0) return false;
#ifdef _WIN32
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
    if (!h) return GetLastError() == ERROR_ACCESS_DENIED;   // exists, not ours
    const bool alive = WaitForSingleObject(h, 0) == WAIT_TIMEOUT;
    CloseHandle(h);
    return alive;
#else
    return ::kill(static_cast<pid_t>(pid), 0) == 0 || errno == EPERM;
#endif
}

int64_t unix_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count();
}

// ----------------------------------------------------------------------------- discovery and files

std::string getenv_str(const char* name) {
#ifdef _WIN32
    char* v = nullptr;
    std::size_t n = 0;
    if (_dupenv_s(&v, &n, name) != 0 || !v) return {};
    std::string s(v);
    std::free(v);
    return s;
#else
    const char* v = std::getenv(name);
    return v ? v : "";
#endif
}

std::string upper_ident(std::string_view app) {
    std::string s;
    for (char c : app) s += std::isalnum(static_cast<unsigned char>(c)) ? static_cast<char>(std::toupper(static_cast<unsigned char>(c))) : '_';
    return s;
}

std::string join(const std::string& a, const std::string& b) {
    return (std::filesystem::path(a) / std::filesystem::path(b)).string();
}

bool make_dirs(const std::string& path) {
    std::error_code ec;
    std::filesystem::create_directories(path, ec);
    if (!std::filesystem::is_directory(path, ec)) return false;
#ifndef _WIN32
    ::chmod(path.c_str(), 0700);
#endif
    return true;
}

std::string instances_dir(const std::string& app) {
    std::string d = getenv_str((upper_ident(app) + "_INSTANCES_DIR").c_str());
    if (d.empty()) {
#ifdef _WIN32
        std::string base = getenv_str("LOCALAPPDATA");
        if (base.empty()) base = getenv_str("TEMP");
        d = join(join(base, app), "instances");
#else
        const std::string xdg = getenv_str("XDG_RUNTIME_DIR");
        if (!xdg.empty()) {
            d = join(join(xdg, app), "instances");
        } else {
            std::string tmp = getenv_str("TMPDIR");
            if (tmp.empty()) tmp = "/tmp";
            d = join(join(tmp, app + "-" + std::to_string(::getuid())), "instances");
        }
#endif
    }
    make_dirs(d);
    return d;
}

bool write_file_atomic(const std::string& path, std::string_view data) {
    const std::string tmp = path + ".tmp" + std::to_string(current_pid());
    {
        std::ofstream f(tmp, std::ios::binary | std::ios::trunc);
        if (!f) return false;
        f.write(data.data(), static_cast<std::streamsize>(data.size()));
        if (!f) return false;
    }
    std::error_code ec;
    std::filesystem::rename(tmp, path, ec);   // replaces on POSIX and on Windows (MoveFileEx)
    if (ec) {
        std::filesystem::remove(tmp, ec);
        return false;
    }
    return true;
}

std::optional<std::string> read_file(const std::string& path, std::size_t max_bytes) {
    std::ifstream f(path, std::ios::binary);
    if (!f) return std::nullopt;
    std::string s;
    char buf[8192];
    while (f.read(buf, sizeof buf) || f.gcount() > 0) {
        s.append(buf, static_cast<std::size_t>(f.gcount()));
        if (s.size() > max_bytes) return std::nullopt;
    }
    return s;
}

bool remove_file(const std::string& path) {
    std::error_code ec;
    return std::filesystem::remove(path, ec);
}

std::vector<std::string> list_dir(const std::string& path) {
    std::vector<std::string> out;
    std::error_code ec;
    for (std::filesystem::directory_iterator it(path, ec), end; !ec && it != end; it.increment(ec))
        out.push_back(it->path().filename().string());
    std::sort(out.begin(), out.end());
    return out;
}

}  // namespace mcpt::net
