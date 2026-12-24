// mcp_tools.hpp: what the app and the bridge both say about MCP (spec §3): protocol versions, the
// two tools, JSON-RPC helpers. One definition, so the bridge's tools/list is the app's.
#pragma once

#include <string>
#include <string_view>

#include "json.hpp"

namespace mcpt::mcp {

inline constexpr const char* kSupportedVersions[] = {"2025-06-18", "2025-03-26", "2024-11-05"};

inline std::string negotiate(std::string_view asked) {
    for (const char* v : kSupportedVersions)
        if (asked == v) return v;
    return kSupportedVersions[0];
}

inline constexpr int kDefaultMaxChars = 16000;   // under Claude Code's 10k-token warning (2 chars a token)
inline constexpr int kMinMaxChars = 500;
inline constexpr int kMaxMaxChars = 48000;       // under its 25k-token refusal

inline const json::Value& tools() {
    static const json::Value t = *json::parse(R"json([
  {"name": "search",
   "description": "Find methods by keywords. Compact by default: name, summary, params in one line ('key*: string, limit: integer = 20', * = required). detail:'full' or names:[...] gives the inputSchema. Matches beyond limit are named in 'more'. Empty query lists all. Then call invoke with a name.",
   "inputSchema": {"type": "object", "properties": {
     "query": {"type": "string", "description": "keywords; empty lists all"},
     "names": {"type": "array", "items": {"type": "string"}, "description": "exact names to describe in full"},
     "detail": {"type": "string", "enum": ["brief", "full"], "default": "brief"},
     "limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 20}}}},
  {"name": "invoke",
   "description": "Call a method found with search: {\"name\":\"items.get\",\"arguments\":{\"id\":\"i-1a2b\"}}. Returns its JSON result; a failure comes back with isError and what to change. A long answer comes in pages: 'more' says how much is left and how to go on.",
   "inputSchema": {"type": "object", "required": ["name"], "properties": {
     "name": {"type": "string"},
     "arguments": {"type": "object", "default": {}},
     "max_chars": {"type": "integer", "minimum": 500, "maximum": 48000, "default": 16000}}}}
])json");
    return t;
}

inline json::Value text_result(std::string text, bool is_error) {
    json::Value c = json::Value::object();
    c.set("type", "text");
    c.set("text", std::move(text));
    json::Value r = json::Value::object();
    r.set("content", json::Value(json::Array{std::move(c)}));
    if (is_error) r.set("isError", true);
    return r;
}

inline std::string response(const json::Value& id, json::Value result) {
    json::Value r = json::Value::object();
    r.set("jsonrpc", "2.0");
    r.set("id", id);
    r.set("result", std::move(result));
    return r.dump();
}

inline std::string error_response(const json::Value& id, int code, std::string message, json::Value data = {}) {
    json::Value e = json::Value::object();
    e.set("code", code);
    e.set("message", std::move(message));
    if (!data.is_null()) e.set("data", std::move(data));
    json::Value r = json::Value::object();
    r.set("jsonrpc", "2.0");
    r.set("id", id);
    r.set("error", std::move(e));
    return r.dump();
}

}  // namespace mcpt::mcp
