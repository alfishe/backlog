//! The one method table of the app (spec §1). WebAPI, OpenAPI, MCP `search` and MCP `invoke` all
//! read it, so a method is declared once: name, one-line summary, JSON Schema of its arguments,
//! handler.

use std::fmt::Write as _;

use crate::json::Value;

/// The error codes of spec §2, the same on every surface.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Code {
    InvalidArgument,
    NotFound,
    TooLarge,
    Busy,
    Timeout,
    Internal,
}

impl Code {
    pub fn name(self) -> &'static str {
        match self {
            Code::InvalidArgument => "invalid_argument",
            Code::NotFound => "not_found",
            Code::TooLarge => "too_large",
            Code::Busy => "busy",
            Code::Timeout => "timeout",
            Code::Internal => "internal",
        }
    }
    pub fn http_status(self) -> u16 {
        match self {
            Code::InvalidArgument => 400,
            Code::NotFound => 404,
            Code::TooLarge => 413,
            Code::Busy => 503,
            Code::Timeout => 504,
            Code::Internal => 500,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Error {
    pub code: Code,
    pub message: String,
}

impl Error {
    pub fn new(code: Code, message: impl Into<String>) -> Error {
        Error { code, message: message.into() }
    }
}

pub type MethodResult = Result<Value, Error>;
pub type Handler = Box<dyn Fn(&Value) -> MethodResult + Send + Sync>;

pub struct Method {
    pub name: String,
    /// One line: what it does, not how.
    pub summary: String,
    /// JSON Schema of the arguments (type object).
    pub schema: Value,
    pub handler: Handler,
    /// Lower-case name, summary and brief params, built once for `search`.
    haystack: [String; 3],
    /// `brief_params(schema)`, built once.
    brief: String,
}

#[derive(Default)]
pub struct Registry {
    methods: Vec<Method>,
}

impl Registry {
    pub fn new() -> Registry {
        Registry::default()
    }

    /// Adds a method. `schema` is JSON text; a bad schema is a programming error and panics at start.
    pub fn add<F>(&mut self, name: &str, summary: &str, schema: &str, handler: F)
    where
        F: Fn(&Value) -> MethodResult + Send + Sync + 'static,
    {
        let schema = crate::json::parse(schema.as_bytes()).unwrap_or_else(|e| panic!("schema of {name}: {e}"));
        let brief = brief_params(&schema);
        let haystack = [name.to_lowercase(), summary.to_lowercase(), brief.to_lowercase()];
        self.methods.push(Method {
            haystack,
            brief,
            name: name.to_string(),
            summary: summary.to_string(),
            schema,
            handler: Box::new(handler),
        });
    }

    pub fn find(&self, name: &str) -> Option<&Method> {
        self.methods.iter().find(|m| m.name == name)
    }

    pub fn all(&self) -> &[Method] {
        &self.methods
    }

    /// Checks `args` against the method's schema, then runs it. Errors name what to change.
    pub fn call(&self, name: &str, args: &Value) -> MethodResult {
        let Some(m) = self.find(name) else {
            // Name the nearest methods, so the agent's next call is the right one.
            let near = self.closest(name, 3);
            let list = if near.is_empty() { String::new() } else { format!("; closest: {}", near.join(", ")) };
            return Err(Error::new(Code::NotFound, format!("no method '{name}'{list} (search lists them)")));
        };
        let empty = Value::object();
        let a = if matches!(args, Value::Null) { &empty } else { args };
        if let Err(e) = validate(&m.schema, a, "arguments") {
            return Err(Error::new(Code::InvalidArgument, e));
        }
        // A panicking handler is a failed call, not a dead worker.
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (m.handler)(a))) {
            Ok(r) => r,
            Err(p) => {
                let what = p
                    .downcast_ref::<&str>()
                    .map(|s| s.to_string())
                    .or_else(|| p.downcast_ref::<String>().cloned())
                    .unwrap_or_else(|| "panic".into());
                Err(Error::new(Code::Internal, format!("the method failed: {what}")))
            }
        }
    }

    /// Names close to an unknown one: search hits first, else methods sharing any word.
    fn closest(&self, name: &str, n: usize) -> Vec<String> {
        let q = words(name);
        let mut scored: Vec<(usize, usize)> = self
            .methods
            .iter()
            .enumerate()
            .map(|(i, m)| {
                let (score, _) = score(&q, m);
                // Also count a query word that starts like a name word ("gett" ~ "get").
                let fuzzy = q
                    .iter()
                    .filter(|w| words(&m.name).iter().any(|nw| w.len() >= 3 && (w.starts_with(nw.as_str()) || nw.starts_with(w.as_str()))))
                    .count();
                (score + fuzzy * 2, i)
            })
            .filter(|(s, _)| *s > 0)
            .collect();
        scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
        scored.into_iter().take(n).map(|(_, i)| self.methods[i].name.clone()).collect()
    }

    /// MCP `search` (spec §3.1): `{"total","methods":[...],"more":[...]}`.
    pub fn search(&self, query: &str, names: &[String], full: bool, limit: i64) -> Value {
        let limit = limit.clamp(1, 100) as usize;
        let q = words(query);
        let mut hits: Vec<(usize, &Method)> = Vec::new();
        for m in &self.methods {
            if !names.is_empty() {
                if names.contains(&m.name) {
                    hits.push((1, m));
                }
                continue;
            }
            if q.is_empty() {
                hits.push((1, m));
                continue;
            }
            let (s, all) = score(&q, m);
            if all {
                hits.push((s, m));
            }
        }
        // Stable: equal scores keep table order.
        hits.sort_by_key(|h| std::cmp::Reverse(h.0));
        let want_full = full || !names.is_empty();
        let mut list = Vec::new();
        let mut more = Vec::new();
        for (i, (_, m)) in hits.iter().enumerate() {
            if i >= limit {
                more.push(Value::from(m.name.as_str()));
                continue;
            }
            let mut e = Value::obj([("name", m.name.as_str().into()), ("summary", m.summary.as_str().into())]);
            if want_full {
                e.set("inputSchema", m.schema.clone());
            } else {
                e.set("params", m.brief.as_str().into());
            }
            list.push(e);
        }
        let mut out = Value::obj([("total", (hits.len() as i64).into()), ("methods", list.into())]);
        if !more.is_empty() {
            out.set("more", more.into());
        }
        out
    }

    /// OpenAPI 3.1 document of every method.
    pub fn openapi(&self, title: &str, version: &str) -> Value {
        let err_schema = crate::json::parse(
            br#"{"type":"object","properties":{"error":{"type":"object","properties":{"code":{"type":"string"},"message":{"type":"string"}}}}}"#,
        )
        .expect("static schema");
        let json_content = |schema: Value| Value::obj([("application/json", Value::obj([("schema", schema)]))]);
        let mut paths = Value::object();
        for m in &self.methods {
            let op = Value::obj([
                ("operationId", m.name.as_str().into()),
                ("summary", m.summary.as_str().into()),
                ("requestBody", Value::obj([("required", true.into()), ("content", json_content(m.schema.clone()))])),
                (
                    "responses",
                    Value::obj([
                        ("200", Value::obj([("description", "the result".into()), ("content", json_content(Value::object()))])),
                        ("default", Value::obj([("description", "an error".into()), ("content", json_content(err_schema.clone()))])),
                    ]),
                ),
            ]);
            paths.set(&format!("/api/v1/{}", m.name), Value::obj([("post", op)]));
        }
        Value::obj([
            ("openapi", "3.1.0".into()),
            ("info", Value::obj([("title", title.into()), ("version", version.into())])),
            ("paths", paths),
        ])
    }
}

/// Name hits weigh 3, summary 2, parameter names 1; `all` = every query word hit somewhere.
fn score(q: &[String], m: &Method) -> (usize, bool) {
    let [name, summary, params] = &m.haystack;
    let mut total = 0;
    let mut all = true;
    for w in q {
        let mut s = 0;
        if name.contains(w.as_str()) {
            s += 3;
        }
        if summary.contains(w.as_str()) {
            s += 2;
        }
        if params.contains(w.as_str()) {
            s += 1;
        }
        all &= s > 0;
        total += s;
    }
    (total, all)
}

/// Lower-case alphanumeric words of a text.
pub fn words(s: &str) -> Vec<String> {
    s.split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(|w| w.to_lowercase())
        .collect()
}

/// Schema check of spec §3.1: type, required, unknown keys, enum, ranges, lengths, item types.
/// The error names the path and what to change.
pub fn validate(schema: &Value, value: &Value, path: &str) -> Result<(), String> {
    let mut p = String::with_capacity(64);
    p.push_str(path);
    check(schema, value, &mut p)
}

/// `validate` with one path buffer: segments are pushed and popped, so a valid call (the hot
/// path: 10000 numbers of math.sum) allocates nothing per item.
fn check(schema: &Value, value: &Value, path: &mut String) -> Result<(), String> {
    if let Some(t) = schema.get("type").and_then(Value::as_str) {
        let ok = match t {
            "number" => value.is_number(),
            "integer" => matches!(value, Value::Int(_)) || matches!(value, Value::Double(d) if d.fract() == 0.0),
            other => value.type_name() == other,
        };
        if !ok {
            return Err(format!("{path} must be {t}, not {}", value.type_name()));
        }
    }
    if let Some(e) = schema.get("enum") {
        if !e.as_array().iter().any(|x| x == value) {
            let list: Vec<String> = e.as_array().iter().map(Value::dump).collect();
            return Err(format!("{path} must be one of {}", list.join(", ")));
        }
    }
    if let Some(v) = value.as_f64() {
        if let Some(mn) = schema.get("minimum") {
            if v < mn.as_f64().unwrap_or(f64::MIN) {
                return Err(format!("{path} must be >= {}", mn.dump()));
            }
        }
        if let Some(mx) = schema.get("maximum") {
            if v > mx.as_f64().unwrap_or(f64::MAX) {
                return Err(format!("{path} must be <= {}", mx.dump()));
            }
        }
    }
    if let Value::Str(s) = value {
        let n = s.chars().count() as i64;
        if let Some(mn) = schema.get("minLength").and_then(Value::as_i64) {
            if n < mn {
                return Err(format!("{path} must have at least {mn} characters"));
            }
        }
        if let Some(mx) = schema.get("maxLength").and_then(Value::as_i64) {
            if n > mx {
                return Err(format!("{path} must have at most {mx} characters"));
            }
        }
    }
    if let Value::Array(a) = value {
        if let Some(mx) = schema.get("maxItems").and_then(Value::as_i64) {
            if a.len() as i64 > mx {
                return Err(format!("{path} must have at most {mx} items"));
            }
        }
        if let Some(items) = schema.get("items") {
            for (i, x) in a.iter().enumerate() {
                let len = path.len();
                let _ = write!(path, "[{i}]");
                check(items, x, path)?;
                path.truncate(len);
            }
        }
    }
    if let Value::Object(o) = value {
        let props = schema.get("properties");
        for r in schema.get("required").map(Value::as_array).unwrap_or(&[]) {
            if let Some(r) = r.as_str() {
                if value.get(r).is_none() {
                    return Err(format!("{path}.{r} is required"));
                }
            }
        }
        for (k, v) in o {
            match props.and_then(|p| p.get(k)) {
                Some(ps) => {
                    let len = path.len();
                    path.push('.');
                    path.push_str(k);
                    check(ps, v, path)?;
                    path.truncate(len);
                }
                None => {
                    if schema.get("additionalProperties") == Some(&Value::Bool(false)) {
                        let known: Vec<&str> = props.map(Value::as_object).unwrap_or(&[]).iter().map(|(k, _)| k.as_str()).collect();
                        let known = if known.is_empty() { "none".to_string() } else { known.join(", ") };
                        return Err(format!("{path}.{k} is not a parameter; known: {known}"));
                    }
                }
            }
        }
    }
    Ok(())
}

/// The one-line parameter summary of a brief search entry: `key*: string, limit: integer = 20`.
pub fn brief_params(schema: &Value) -> String {
    let required: Vec<&str> = schema.get("required").map(Value::as_array).unwrap_or(&[]).iter().filter_map(Value::as_str).collect();
    let mut parts = Vec::new();
    for (name, p) in schema.get("properties").map(Value::as_object).unwrap_or(&[]) {
        let ty = if let Some(e) = p.get("enum") {
            e.as_array()
                .iter()
                .map(|x| x.as_str().map(str::to_string).unwrap_or_else(|| x.dump()))
                .collect::<Vec<_>>()
                .join("|")
        } else if let Some(t) = p.get("type").and_then(Value::as_str) {
            match (t, p.get("items").and_then(|i| i.get("type")).and_then(Value::as_str)) {
                ("array", Some(it)) => format!("{it}[]"),
                _ => t.to_string(),
            }
        } else {
            "any".to_string()
        };
        let star = if required.contains(&name.as_str()) { "*" } else { "" };
        let mut s = format!("{name}{star}: {ty}");
        if let Some(d) = p.get("default") {
            s.push_str(" = ");
            s.push_str(&d.dump());
        }
        parts.push(s);
    }
    parts.join(", ")
}

/// The answer budget of spec §3.1: kept head, a line saying what was cut, kept tail. Counts bytes
/// (never more than characters, so the result also fits a character budget) and never splits a
/// UTF-8 sequence.
/// `max_chars` counts characters (Unicode scalar values), as the spec says, not bytes.
pub fn cut_to_budget(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        return text.to_string();
    }
    // The note at its widest (10-digit numbers), so the result never exceeds max_chars.
    const NOTE_MAX: usize = "\n... [cut 0000000000 of 0000000000 chars; ask with a narrower filter or a larger max_chars] ...\n".len();
    let keep = max_chars.saturating_sub(NOTE_MAX);
    let head_chars = keep * 2 / 3;
    let tail_chars = keep - head_chars;
    let head = text.char_indices().nth(head_chars).map_or(text.len(), |(i, _)| i);
    let tail_start = if tail_chars == 0 { text.len() } else { text.char_indices().nth(total - tail_chars).map_or(text.len(), |(i, _)| i) };
    let cut = total - head_chars - tail_chars;
    format!(
        "{}\n... [cut {cut} of {total} chars; ask with a narrower filter or a larger max_chars] ...\n{}",
        &text[..head],
        &text[tail_start..]
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reg() -> Registry {
        let mut r = Registry::new();
        r.add("math.sum", "Add numbers.", r#"{"type":"object","required":["values"],"properties":{"values":{"type":"array","items":{"type":"number"},"maxItems":3}},"additionalProperties":false}"#, |_| Ok(Value::Null));
        r.add("notes.get", "Read a note by its key.", r#"{"type":"object","required":["key"],"properties":{"key":{"type":"string","minLength":1,"maxLength":4}},"additionalProperties":false}"#, |_| Ok(Value::Null));
        r.add("notes.list", "List note keys.", r#"{"type":"object","properties":{"prefix":{"type":"string","default":""},"limit":{"type":"integer","minimum":1,"maximum":1000,"default":100},"mode":{"enum":["a","b"]}},"additionalProperties":false}"#, |_| Ok(Value::Null));
        r.add("boom", "Panics.", r#"{"type":"object"}"#, |_| panic!("kaput"));
        r
    }

    fn v(t: &str) -> Value {
        crate::json::parse(t.as_bytes()).unwrap()
    }

    #[test]
    fn validation_says_what_to_change() {
        let r = reg();
        let s = &r.find("notes.list").unwrap().schema;
        assert!(validate(s, &v(r#"{"limit":5,"prefix":"a"}"#), "arguments").is_ok());
        assert!(validate(s, &v(r#"{"limit":5.0}"#), "arguments").is_ok(), "integral double is an integer");
        assert_eq!(validate(s, &v(r#"{"limit":0}"#), "arguments").unwrap_err(), "arguments.limit must be >= 1");
        assert_eq!(validate(s, &v(r#"{"limit":1.5}"#), "arguments").unwrap_err(), "arguments.limit must be integer, not number");
        assert_eq!(validate(s, &v(r#"{"x":1}"#), "arguments").unwrap_err(), "arguments.x is not a parameter; known: prefix, limit, mode");
        assert_eq!(validate(s, &v(r#"{"mode":"c"}"#), "arguments").unwrap_err(), r#"arguments.mode must be one of "a", "b""#);
        let g = &r.find("notes.get").unwrap().schema;
        assert_eq!(validate(g, &v("{}"), "arguments").unwrap_err(), "arguments.key is required");
        assert!(validate(g, &v(r#"{"key":"éééé"}"#), "arguments").is_ok(), "lengths count characters");
        assert!(validate(g, &v(r#"{"key":"ééééé"}"#), "arguments").unwrap_err().contains("at most 4"));
        assert!(validate(g, &v(r#"{"key":""}"#), "arguments").unwrap_err().contains("at least 1"));
        let m = &r.find("math.sum").unwrap().schema;
        assert_eq!(validate(m, &v(r#"{"values":[1,"x"]}"#), "arguments").unwrap_err(), "arguments.values[1] must be number, not string");
        assert!(validate(m, &v(r#"{"values":[1,2,3,4]}"#), "arguments").unwrap_err().contains("at most 3 items"));
        assert!(validate(m, &v("[]"), "arguments").unwrap_err().contains("must be object"));
    }

    #[test]
    fn brief_params_line() {
        let r = reg();
        assert_eq!(brief_params(&r.find("math.sum").unwrap().schema), "values*: number[]");
        assert_eq!(brief_params(&r.find("notes.list").unwrap().schema), r#"prefix: string = "", limit: integer = 100, mode: a|b"#);
    }

    #[test]
    fn search_ranks_filters_and_limits() {
        let r = reg();
        let s = r.search("sum numbers", &[], false, 20);
        assert_eq!(s.dump(), r#"{"total":1,"methods":[{"name":"math.sum","summary":"Add numbers.","params":"values*: number[]"}]}"#);
        // Scores add up: "key" is in the summary and a param of notes.get (2+1), only in the summary of notes.list (2).
        let s = r.search("key", &[], false, 20);
        let names: Vec<&str> = s.get("methods").unwrap().as_array().iter().map(|m| m.get("name").unwrap().as_str().unwrap()).collect();
        assert_eq!(names, ["notes.get", "notes.list"]);
        assert_eq!(r.search("", &[], false, 20).get("total"), Some(&Value::Int(4)));
        let s = r.search("notes", &[], false, 1);
        assert_eq!(s.get("total"), Some(&Value::Int(2)));
        assert_eq!(s.get("more").unwrap().dump(), r#"["notes.list"]"#);
        let s = r.search("", &["notes.get".into()], false, 20);
        assert!(s.get("methods").unwrap().as_array()[0].get("inputSchema").is_some());
        assert_eq!(r.search("nothing here", &[], false, 20).get("total"), Some(&Value::Int(0)));
        assert_eq!(r.search("", &[], false, 0).get("methods").unwrap().as_array().len(), 1, "limit clamps to 1");
    }

    #[test]
    fn unknown_method_names_the_closest_and_panics_are_errors() {
        let r = reg();
        let e = r.call("notes.gett", &Value::Null).unwrap_err();
        assert_eq!(e.code, Code::NotFound);
        assert!(e.message.contains("closest: notes.get"), "{}", e.message);
        let e = r.call("boom", &Value::object()).unwrap_err();
        assert_eq!(e.code, Code::Internal);
        assert!(e.message.contains("kaput"));
        assert_eq!(r.call("notes.get", &v("{}")).unwrap_err().code, Code::InvalidArgument);
    }

    #[test]
    fn budget_cut_keeps_head_tail_and_char_boundaries() {
        assert_eq!(cut_to_budget("short", 500), "short");
        let text = "a".repeat(5000);
        let c = cut_to_budget(&text, 600);
        assert!(c.chars().count() <= 600 && c.contains("[cut ") && c.starts_with('a') && c.ends_with('a'), "{c}");
        assert!(c.contains(" of 5000 chars"));
        // Multi-byte characters at every offset: the cut never splits one and stays in budget.
        for prefix in 0..4 {
            let text = "x".repeat(prefix) + &"é😀ж".repeat(2000);
            for max in [500, 501, 502, 503, 1000, 16000] {
                let c = cut_to_budget(&text, max);
                assert!(c.chars().count() <= max, "{} > {max}", c.chars().count());
                assert_eq!(c.contains("[cut "), text.chars().count() > max);
                if max >= 1000 && text.chars().count() > max {
                    // Counted in characters, not bytes: most of the budget is used.
                    assert!(c.chars().count() > max * 3 / 4, "{} of {max}", c.chars().count());
                }
            }
        }
        // Budget smaller than the note: no head or tail, never a panic.
        let c = cut_to_budget(&"é".repeat(100), 10);
        assert!(c.starts_with("\n... [cut "));
    }
}
