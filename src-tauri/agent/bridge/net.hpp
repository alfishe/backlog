// net.hpp: sockets, a small HTTP/1.1 client, processes and the discovery directory; macOS, Linux,
// Windows; no dependencies (C++20 and the OS). Shared by the bridge and the C++ server template.
#pragma once

#include <chrono>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace mcpt::net {

#ifdef _WIN32
using socket_t = std::uintptr_t;
#else
using socket_t = int;
#endif
extern const socket_t kInvalidSocket;

// Once per process before any socket call (WSAStartup on Windows; SIGPIPE ignored on POSIX).
void init();

class Socket {
public:
    Socket() = default;
    explicit Socket(socket_t s) : s_(s) {}
    Socket(Socket&& o) noexcept : s_(std::exchange(o.s_, kInvalidSocket)) {}
    Socket& operator=(Socket&& o) noexcept;
    Socket(const Socket&) = delete;
    Socket& operator=(const Socket&) = delete;
    ~Socket() { close(); }

    bool valid() const { return s_ != kInvalidSocket; }
    socket_t get() const { return s_; }
    socket_t release() { return std::exchange(s_, kInvalidSocket); }
    void close();
    // Stops further sends; the peer sees EOF after what was sent.
    void shutdown_send();

    // All bytes or false (error, peer gone, or timeout_ms passed while the socket would block).
    bool send_all(std::string_view data, int timeout_ms);
    // Up to n bytes; 0 = peer closed; nullopt = error or timeout (timeout_ms < 0 waits forever).
    std::optional<std::size_t> recv_some(char* buf, std::size_t n, int timeout_ms);

private:
    socket_t s_ = kInvalidSocket;
};

// Waits until s is readable; false on timeout or error.
bool wait_readable(socket_t s, int timeout_ms);

// TCP connect with a timeout. host is an IPv4/IPv6 literal or a name.
std::optional<Socket> connect_tcp(const std::string& host, uint16_t port, int timeout_ms, std::string* err = nullptr);
// A listening socket (SO_REUSEADDR on POSIX, exclusive on Windows); port 0 = any free port.
std::optional<Socket> listen_tcp(const std::string& host, uint16_t port, int backlog, std::string* err = nullptr);
uint16_t local_port(const Socket& s);
// Accept with a timeout; nullopt on timeout or error.
std::optional<Socket> accept_from(const Socket& listener, int timeout_ms);

// ------------------------------------------------------------------------------------ HTTP client

struct Url {
    std::string host;
    uint16_t port = 80;
    std::string path = "/";
};
std::optional<Url> parse_url(std::string_view url);   // http:// only

struct HttpResponse {
    int status = 0;
    std::vector<std::pair<std::string, std::string>> headers;   // names lower-case
    std::string body;
    std::string header(std::string_view name) const;
};

// Why a request failed: no connection at all (nothing listens), or the connection broke.
enum class HttpFailure { None, Unreachable, ConnectionLost, Timeout, BadResponse };

// One request on a new connection (Connection: close). Content-Length and chunked answers;
// body capped at max_body bytes.
std::optional<HttpResponse> http_request(const Url& url, std::string_view method, std::string_view path,
                                         std::string_view body, std::string_view content_type, int timeout_ms,
                                         HttpFailure* why = nullptr, std::string* err = nullptr,
                                         std::size_t max_body = 64u << 20);

// ------------------------------------------------------------------------------------- processes

uint32_t current_pid();
// True while a process with this pid exists (a reused pid also counts: the caller checks /health).
bool pid_alive(uint32_t pid);
int64_t unix_ms();

// ----------------------------------------------------------------------------- discovery and files

std::string getenv_str(const char* name);
// <APP>_INSTANCES_DIR, else the per-OS default of spec §5; created 0700.
std::string instances_dir(const std::string& app);
bool make_dirs(const std::string& path);
// Writes path via a temporary file in the same directory and a rename.
bool write_file_atomic(const std::string& path, std::string_view data);
std::optional<std::string> read_file(const std::string& path, std::size_t max_bytes = 1u << 20);
bool remove_file(const std::string& path);
std::vector<std::string> list_dir(const std::string& path);   // names only
std::string join(const std::string& a, const std::string& b);
std::string upper_ident(std::string_view app);   // "my-app" -> "MY_APP"

}  // namespace mcpt::net
