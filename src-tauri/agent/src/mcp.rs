//! MCP on `/mcp` (spec §3) and the WebAPI glue: JSON-RPC 2.0, stateless, the two tools `search`
//! and `invoke` over the registry.

use std::sync::OnceLock;

use crate::json::{self, Value};
use crate::registry::{fit_to_budget, validate, Code, Registry};

pub const SUPPORTED_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
/// Under Claude Code's 10k-token warning for JSON at 2 chars a token.
pub const DEFAULT_MAX_CHARS: i64 = 16000;
pub const MIN_MAX_CHARS: i64 = 500;
/// Under its 25k-token refusal.
pub const MAX_MAX_CHARS: i64 = 48000;

/// What the app says about itself in `initialize`, `/health` and `system.info`.
#[derive(Clone, Debug)]
pub struct AppInfo {
    pub name: String,
    pub version: String,
    pub instructions: String,
}

impl Default for AppInfo {
    fn default() -> AppInfo {
        AppInfo {
            name: "example".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            instructions: "An example app. Find its methods with search (keywords), then call one with invoke.".into(),
        }
    }
}

/// The protocol version to answer with: the asked one when supported, else the newest.
pub fn negotiate(asked: &str) -> &'static str {
    SUPPORTED_VERSIONS.iter().find(|v| **v == asked).copied().unwrap_or(SUPPORTED_VERSIONS[0])
}

/// The two tools of spec §3.1 (the bridge lists the same ones).
pub fn tools() -> &'static Value {
    static T: OnceLock<Value> = OnceLock::new();
    T.get_or_init(|| {
        json::parse(
            br#"[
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
]"#,
        )
        .expect("static tool list")
    })
}

pub fn text_result(text: String, is_error: bool) -> Value {
    let mut r = Value::obj([("content", vec![Value::obj([("type", "text".into()), ("text", text.into())])].into())]);
    if is_error {
        r.set("isError", true.into());
    }
    r
}

pub fn response(id: &Value, result: Value) -> String {
    Value::obj([("jsonrpc", "2.0".into()), ("id", id.clone()), ("result", result)]).dump()
}

pub fn error_response(id: &Value, code: i64, message: &str) -> String {
    Value::obj([
        ("jsonrpc", "2.0".into()),
        ("id", id.clone()),
        ("error", Value::obj([("code", code.into()), ("message", message.into())])),
    ])
    .dump()
}

/// `{"error":{"code":...,"message":...}}` of the WebAPI.
pub fn error_body(code: Code, message: &str) -> String {
    Value::obj([("error", Value::obj([("code", code.name().into()), ("message", message.into())]))]).dump()
}

/// An HTTP status and a body (empty with 202).
pub struct Answer {
    pub status: u16,
    pub body: String,
}

/// `POST /api/v1/<method>`: an empty body means no arguments.
pub fn handle_webapi(reg: &Registry, method: &str, body: &[u8]) -> Answer {
    let args = if body.iter().all(u8::is_ascii_whitespace) {
        Value::object()
    } else {
        match json::parse(body) {
            Ok(v) => v,
            Err(e) => return Answer { status: 400, body: error_body(Code::InvalidArgument, &format!("the body is not JSON: {e}")) },
        }
    };
    match reg.call(method, &args) {
        Ok(v) => Answer { status: 200, body: v.dump() },
        Err(e) => Answer { status: e.code.http_status(), body: error_body(e.code, &e.message) },
    }
}

fn tool_call(reg: &Registry, params: &Value) -> Value {
    let tool = params.get("name").and_then(Value::as_str).unwrap_or("");
    let empty = Value::object();
    let args = params.get("arguments").unwrap_or(&empty);
    let schema_of = |i: usize| tools().as_array()[i].get("inputSchema").expect("tool schema");
    match tool {
        "search" => {
            if let Err(e) = validate(schema_of(0), args, "arguments") {
                return text_result(e, true);
            }
            let names: Vec<String> = args
                .get("names")
                .map(Value::as_array)
                .unwrap_or(&[])
                .iter()
                .filter_map(|n| n.as_str().map(str::to_string))
                .collect();
            let full = args.get("detail").and_then(Value::as_str) == Some("full");
            let limit = args.get("limit").and_then(Value::as_i64).unwrap_or(20);
            let query = args.get("query").and_then(Value::as_str).unwrap_or("");
            text_result(reg.search(query, &names, full, limit).dump(), false)
        }
        "invoke" => {
            if let Err(e) = validate(schema_of(1), args, "arguments") {
                return text_result(e, true);
            }
            let name = args.get("name").and_then(Value::as_str).unwrap_or("");
            let max_chars = args.get("max_chars").and_then(Value::as_i64).unwrap_or(DEFAULT_MAX_CHARS);
            match reg.call(name, args.get("arguments").unwrap_or(&empty)) {
                Ok(v) => {
                    let args = args.get("arguments").unwrap_or(&empty);
                    let offset = args.get("offset").and_then(Value::as_i64).unwrap_or(0);
                    let pages = reg.find(name).and_then(|m| m.schema.get("properties")?.get("offset")).is_some();
                    match fit_to_budget(v, max_chars as usize, pages.then_some(offset)) {
                        Ok(text) => text_result(text, false),
                        Err(e) => text_result(format!("{}: {}", e.code.name(), e.message), true),
                    }
                }
                Err(e) => text_result(format!("{}: {}", e.code.name(), e.message), true),
            }
        }
        _ => text_result(format!("no tool '{tool}'; the tools are search and invoke"), true),
    }
}

/// `POST /mcp`: one JSON-RPC message in, one answer out (spec §3).
pub fn handle_mcp(reg: &Registry, info: &AppInfo, body: &[u8]) -> Answer {
    let msg = match json::parse(body) {
        Ok(m) => m,
        Err(e) => return Answer { status: 400, body: error_response(&Value::Null, -32700, &format!("parse error: {e}")) },
    };
    if matches!(msg, Value::Array(_)) {
        return Answer { status: 200, body: error_response(&Value::Null, -32600, "batches are not supported") };
    }
    let Some(method) = msg.get("method").and_then(Value::as_str) else {
        let id = msg.get("id").cloned().unwrap_or(Value::Null);
        return Answer { status: 200, body: error_response(&id, -32600, "not a JSON-RPC request") };
    };
    let Some(id) = msg.get("id") else {
        return Answer { status: 202, body: String::new() }; // a notification: accepted, no answer
    };
    let empty = Value::object();
    let params = msg.get("params").unwrap_or(&empty);
    let ok = |result: Value| Answer { status: 200, body: response(id, result) };
    match method {
        "initialize" => ok(Value::obj([
            ("protocolVersion", negotiate(params.get("protocolVersion").and_then(Value::as_str).unwrap_or("")).into()),
            ("capabilities", Value::obj([("tools", Value::obj([("listChanged", false.into())]))])),
            ("serverInfo", Value::obj([("name", info.name.as_str().into()), ("version", info.version.as_str().into())])),
            ("instructions", info.instructions.as_str().into()),
        ])),
        "ping" => ok(Value::object()),
        "tools/list" => ok(Value::obj([("tools", tools().clone())])),
        "tools/call" => ok(tool_call(reg, params)),
        _ => Answer { status: 200, body: error_response(id, -32601, &format!("method not found: {method}")) },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reg() -> Registry {
        let mut r = Registry::new();
        r.add("echo", "Return the text unchanged.", r#"{"type":"object","required":["text"],"properties":{"text":{"type":"string"}},"additionalProperties":false}"#, |a| {
            Ok(Value::obj([("text", a.get("text").cloned().unwrap_or(Value::Null))]))
        });
        r
    }

    fn mcp(body: &str) -> (u16, Value) {
        let a = handle_mcp(&reg(), &AppInfo::default(), body.as_bytes());
        (a.status, if a.body.is_empty() { Value::Null } else { json::parse(a.body.as_bytes()).unwrap() })
    }

    fn tool_text(r: &Value) -> String {
        r.get("result").unwrap().get("content").unwrap().as_array()[0].get("text").unwrap().as_str().unwrap().to_string()
    }

    #[test]
    fn protocol() {
        let (st, r) = mcp(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}"#);
        assert_eq!(st, 200);
        let res = r.get("result").unwrap();
        assert_eq!(res.get("protocolVersion").unwrap().as_str(), Some("2024-11-05"));
        assert!(res.get("instructions").unwrap().as_str().unwrap().contains("search"));
        let (_, r) = mcp(r#"{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"1.0"}}"#);
        assert_eq!(r.get("result").unwrap().get("protocolVersion").unwrap().as_str(), Some("2025-06-18"));
        assert_eq!(mcp(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#), (202, Value::Null));
        assert_eq!(mcp(r#"{"jsonrpc":"2.0","id":"x","method":"ping"}"#).1.dump(), r#"{"jsonrpc":"2.0","id":"x","result":{}}"#);
        let (_, r) = mcp(r#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#);
        let names: Vec<&str> = r.get("result").unwrap().get("tools").unwrap().as_array().iter().map(|t| t.get("name").unwrap().as_str().unwrap()).collect();
        assert_eq!(names, ["search", "invoke"]);
        assert_eq!(mcp(r#"{"jsonrpc":"2.0","id":4,"method":"nope"}"#).1.get("error").unwrap().get("code"), Some(&Value::Int(-32601)));
        let (st, r) = mcp("{bad");
        assert_eq!((st, r.get("error").unwrap().get("code")), (400, Some(&Value::Int(-32700))));
        assert_eq!(mcp("[]").1.get("error").unwrap().get("code"), Some(&Value::Int(-32600)));
        assert_eq!(mcp(r#"{"id":5}"#).1.get("error").unwrap().get("code"), Some(&Value::Int(-32600)));
    }

    #[test]
    fn search_and_invoke() {
        let call = |args: &str| mcp(&format!(r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{args}}}"#)).1;
        let r = call(r#"{"name":"search","arguments":{"query":"text"}}"#);
        assert!(tool_text(&r).starts_with(r#"{"total":1,"methods":[{"name":"echo""#));
        let r = call(r#"{"name":"invoke","arguments":{"name":"echo","arguments":{"text":"hi"}}}"#);
        assert_eq!(tool_text(&r), r#"{"text":"hi"}"#);
        assert!(r.get("result").unwrap().get("isError").is_none());
        let r = call(r#"{"name":"invoke","arguments":{"name":"echo","arguments":{}}}"#);
        assert_eq!(r.get("result").unwrap().get("isError"), Some(&Value::Bool(true)));
        assert!(tool_text(&r).contains("arguments.text is required"));
        let r = call(r#"{"name":"invoke","arguments":{"name":"echo","max_chars":10}}"#);
        assert!(tool_text(&r).contains("max_chars must be >= 500"));
        let r = call(&format!(r#"{{"name":"invoke","arguments":{{"name":"echo","arguments":{{"text":"{}"}},"max_chars":600}}}}"#, "a".repeat(5000)));
        let part = json::parse(tool_text(&r).as_bytes()).unwrap();
        assert!(tool_text(&r).len() <= 600 && part.get("more").unwrap().get("characters_left").is_some());
        let r = call(r#"{"name":"search","arguments":{"limit":"x"}}"#);
        assert_eq!(r.get("result").unwrap().get("isError"), Some(&Value::Bool(true)));
        let r = call(r#"{"name":"nope"}"#);
        assert!(tool_text(&r).contains("search and invoke"));
    }

    #[test]
    fn webapi() {
        let r = reg();
        let a = handle_webapi(&r, "echo", br#"{"text":"x"}"#);
        assert_eq!((a.status, a.body.as_str()), (200, r#"{"text":"x"}"#));
        assert_eq!(handle_webapi(&r, "echo", b"").status, 400, "empty body = {{}} = missing text");
        assert_eq!(handle_webapi(&r, "nope", b"{}").status, 404);
        let a = handle_webapi(&r, "echo", b"{x");
        assert!(a.status == 400 && a.body.contains("not JSON"));
    }
}
