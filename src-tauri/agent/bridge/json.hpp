// json.hpp: a small JSON value, parser and writer with no dependencies (C++20).
//
// Enough for MCP and WebAPI traffic: objects keep their key order, numbers are int64 when they are
// integers and fit, double otherwise; strings are UTF-8 (escapes decoded, surrogate pairs joined,
// invalid escapes refused). The parser is bounded: depth (default 64) and input size are checked,
// so a hostile body cannot exhaust the stack. Copy this header into a project as it is.
#pragma once

#include <charconv>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

// libc++ ships floating-point std::from_chars only from macOS 26 on; older deployment targets parse
// with strtod_l in the "C" locale (same result, locale-independent).
#if defined(__APPLE__)
#include <Availability.h>
#endif
#if defined(__APPLE__) && defined(__MAC_OS_X_VERSION_MIN_REQUIRED) && __MAC_OS_X_VERSION_MIN_REQUIRED < 260000
#define MCPT_JSON_STRTOD_L 1
#include <cerrno>
#include <cstdlib>
#include <xlocale.h>
#endif

namespace mcpt::json {

class Value;
using Array = std::vector<Value>;
using Object = std::vector<std::pair<std::string, Value>>;

class Value {
public:
    enum class Kind { Null, Bool, Int, Double, String, Arr, Obj };

    Value() = default;
    Value(std::nullptr_t) {}
    Value(bool b) : v_(b) {}
    Value(int i) : v_(static_cast<int64_t>(i)) {}
    Value(int64_t i) : v_(i) {}
    Value(uint32_t i) : v_(static_cast<int64_t>(i)) {}
    Value(double d) : v_(d) {}
    Value(const char* s) : v_(std::string(s)) {}
    Value(std::string s) : v_(std::move(s)) {}
    Value(std::string_view s) : v_(std::string(s)) {}
    Value(Array a) : v_(std::make_shared<Array>(std::move(a))) {}
    Value(Object o) : v_(std::make_shared<Object>(std::move(o))) {}

    static Value object() { return Value(Object{}); }
    static Value array() { return Value(Array{}); }

    Kind kind() const { return static_cast<Kind>(v_.index()); }
    bool is_null() const { return kind() == Kind::Null; }
    bool is_bool() const { return kind() == Kind::Bool; }
    bool is_int() const { return kind() == Kind::Int; }
    bool is_number() const { return kind() == Kind::Int || kind() == Kind::Double; }
    bool is_string() const { return kind() == Kind::String; }
    bool is_array() const { return kind() == Kind::Arr; }
    bool is_object() const { return kind() == Kind::Obj; }

    bool as_bool() const { return is_bool() && std::get<bool>(v_); }
    int64_t as_int() const {
        if (is_int()) return std::get<int64_t>(v_);
        if (kind() == Kind::Double) return static_cast<int64_t>(std::get<double>(v_));
        return 0;
    }
    double as_double() const {
        if (kind() == Kind::Double) return std::get<double>(v_);
        if (is_int()) return static_cast<double>(std::get<int64_t>(v_));
        return 0;
    }
    const std::string& as_string() const {
        static const std::string empty;
        return is_string() ? std::get<std::string>(v_) : empty;
    }
    const Array& as_array() const {
        static const Array empty;
        return is_array() ? *std::get<std::shared_ptr<Array>>(v_) : empty;
    }
    const Object& as_object() const {
        static const Object empty;
        return is_object() ? *std::get<std::shared_ptr<Object>>(v_) : empty;
    }

    // Object access. get() returns nullptr when absent or when this is not an object.
    const Value* get(std::string_view key) const {
        if (!is_object()) return nullptr;
        for (const auto& [k, v] : *std::get<std::shared_ptr<Object>>(v_))
            if (k == key) return &v;
        return nullptr;
    }
    // Sets or replaces a key; turns a null into an object.
    Value& set(std::string_view key, Value v) {
        if (is_null()) v_ = std::make_shared<Object>();
        auto& o = mut_object();
        for (auto& [k, old] : o)
            if (k == key) return old = std::move(v);
        o.emplace_back(std::string(key), std::move(v));
        return o.back().second;
    }
    void push(Value v) {
        if (is_null()) v_ = std::make_shared<Array>();
        mut_array().push_back(std::move(v));
    }
    std::size_t size() const {
        if (is_array()) return as_array().size();
        if (is_object()) return as_object().size();
        return 0;
    }

    std::string dump() const {
        std::string out;
        write(out);
        return out;
    }
    void write(std::string& out) const;

    friend bool operator==(const Value& a, const Value& b);

private:
    // Copy on write: values share their arrays and objects until one is changed.
    Array& mut_array() {
        auto& p = std::get<std::shared_ptr<Array>>(v_);
        if (p.use_count() > 1) p = std::make_shared<Array>(*p);
        return *p;
    }
    Object& mut_object() {
        auto& p = std::get<std::shared_ptr<Object>>(v_);
        if (p.use_count() > 1) p = std::make_shared<Object>(*p);
        return *p;
    }

    std::variant<std::monostate, bool, int64_t, double, std::string, std::shared_ptr<Array>, std::shared_ptr<Object>> v_;
};

inline bool operator==(const Value& a, const Value& b) {
    if (a.is_number() && b.is_number()) {
        if (a.is_int() && b.is_int()) return a.as_int() == b.as_int();
        return a.as_double() == b.as_double();
    }
    if (a.kind() != b.kind()) return false;
    switch (a.kind()) {
        case Value::Kind::Null: return true;
        case Value::Kind::Bool: return a.as_bool() == b.as_bool();
        case Value::Kind::String: return a.as_string() == b.as_string();
        case Value::Kind::Arr: return a.as_array() == b.as_array();
        case Value::Kind::Obj: return a.as_object() == b.as_object();
        default: return false;
    }
}

inline void write_string(std::string& out, std::string_view s) {
    out += '"';
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof buf, "\\u%04x", c);
                    out += buf;
                } else {
                    out += static_cast<char>(c);
                }
        }
    }
    out += '"';
}

inline void Value::write(std::string& out) const {
    switch (kind()) {
        case Kind::Null: out += "null"; break;
        case Kind::Bool: out += std::get<bool>(v_) ? "true" : "false"; break;
        case Kind::Int: out += std::to_string(std::get<int64_t>(v_)); break;
        case Kind::Double: {
            const double d = std::get<double>(v_);
            if (!std::isfinite(d)) {
                out += "null";   // JSON has no NaN or infinity
                break;
            }
            char buf[32];
            auto r = std::to_chars(buf, buf + sizeof buf, d);
            out.append(buf, r.ptr);
            break;
        }
        case Kind::String: write_string(out, std::get<std::string>(v_)); break;
        case Kind::Arr: {
            out += '[';
            bool first = true;
            for (const auto& v : as_array()) {
                if (!first) out += ',';
                first = false;
                v.write(out);
            }
            out += ']';
            break;
        }
        case Kind::Obj: {
            out += '{';
            bool first = true;
            for (const auto& [k, v] : as_object()) {
                if (!first) out += ',';
                first = false;
                write_string(out, k);
                out += ':';
                v.write(out);
            }
            out += '}';
            break;
        }
    }
}

// ------------------------------------------------------------------------------------- parser

struct ParseError {
    std::size_t offset = 0;
    std::string message;
};

namespace detail {

class Parser {
public:
    Parser(std::string_view s, int max_depth) : s_(s), max_depth_(max_depth) {}

    std::optional<Value> run(ParseError& err) {
        skip_ws();
        auto v = value(0);
        if (v) {
            skip_ws();
            if (i_ != s_.size()) {
                fail("trailing characters");
                v.reset();
            }
        }
        if (!v) err = err_;
        return v;
    }

private:
    std::optional<Value> fail(const char* m) {
        if (err_.message.empty()) err_ = {i_, m};
        return std::nullopt;
    }
    void skip_ws() {
        while (i_ < s_.size() && (s_[i_] == ' ' || s_[i_] == '\t' || s_[i_] == '\n' || s_[i_] == '\r')) ++i_;
    }
    bool lit(std::string_view w) {
        if (s_.substr(i_, w.size()) != w) return false;
        i_ += w.size();
        return true;
    }

    std::optional<Value> value(int depth) {
        if (depth > max_depth_) return fail("nested too deeply");
        if (i_ >= s_.size()) return fail("unexpected end");
        switch (s_[i_]) {
            case '{': return object(depth);
            case '[': return array(depth);
            case '"': {
                auto s = string();
                if (!s) return std::nullopt;
                return Value(std::move(*s));
            }
            case 't': return lit("true") ? std::optional<Value>(Value(true)) : fail("bad literal");
            case 'f': return lit("false") ? std::optional<Value>(Value(false)) : fail("bad literal");
            case 'n': return lit("null") ? std::optional<Value>(Value()) : fail("bad literal");
            default: return number();
        }
    }

    std::optional<Value> object(int depth) {
        ++i_;
        Value o = Value::object();
        skip_ws();
        if (i_ < s_.size() && s_[i_] == '}') {
            ++i_;
            return o;
        }
        for (;;) {
            skip_ws();
            if (i_ >= s_.size() || s_[i_] != '"') return fail("expected a key");
            auto k = string();
            if (!k) return std::nullopt;
            skip_ws();
            if (i_ >= s_.size() || s_[i_] != ':') return fail("expected ':'");
            ++i_;
            skip_ws();
            auto v = value(depth + 1);
            if (!v) return std::nullopt;
            o.set(*k, std::move(*v));
            skip_ws();
            if (i_ < s_.size() && s_[i_] == ',') {
                ++i_;
                continue;
            }
            if (i_ < s_.size() && s_[i_] == '}') {
                ++i_;
                return o;
            }
            return fail("expected ',' or '}'");
        }
    }

    std::optional<Value> array(int depth) {
        ++i_;
        Value a = Value::array();
        skip_ws();
        if (i_ < s_.size() && s_[i_] == ']') {
            ++i_;
            return a;
        }
        for (;;) {
            skip_ws();
            auto v = value(depth + 1);
            if (!v) return std::nullopt;
            a.push(std::move(*v));
            skip_ws();
            if (i_ < s_.size() && s_[i_] == ',') {
                ++i_;
                continue;
            }
            if (i_ < s_.size() && s_[i_] == ']') {
                ++i_;
                return a;
            }
            return fail("expected ',' or ']'");
        }
    }

    static void utf8(std::string& out, uint32_t cp) {
        if (cp < 0x80) {
            out += static_cast<char>(cp);
        } else if (cp < 0x800) {
            out += static_cast<char>(0xC0 | (cp >> 6));
            out += static_cast<char>(0x80 | (cp & 0x3F));
        } else if (cp < 0x10000) {
            out += static_cast<char>(0xE0 | (cp >> 12));
            out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
            out += static_cast<char>(0x80 | (cp & 0x3F));
        } else {
            out += static_cast<char>(0xF0 | (cp >> 18));
            out += static_cast<char>(0x80 | ((cp >> 12) & 0x3F));
            out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
            out += static_cast<char>(0x80 | (cp & 0x3F));
        }
    }

    std::optional<uint32_t> hex4() {
        if (i_ + 4 > s_.size()) return std::nullopt;
        uint32_t v = 0;
        for (int k = 0; k < 4; ++k) {
            const char c = s_[i_++];
            v <<= 4;
            if (c >= '0' && c <= '9') v |= static_cast<uint32_t>(c - '0');
            else if (c >= 'a' && c <= 'f') v |= static_cast<uint32_t>(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') v |= static_cast<uint32_t>(c - 'A' + 10);
            else return std::nullopt;
        }
        return v;
    }

    std::optional<std::string> string() {
        ++i_;   // the opening quote
        std::string out;
        while (i_ < s_.size()) {
            const char c = s_[i_++];
            if (c == '"') return out;
            if (static_cast<unsigned char>(c) < 0x20) {
                fail("control character in a string");
                return std::nullopt;
            }
            if (c != '\\') {
                out += c;
                continue;
            }
            if (i_ >= s_.size()) break;
            const char e = s_[i_++];
            switch (e) {
                case '"': out += '"'; break;
                case '\\': out += '\\'; break;
                case '/': out += '/'; break;
                case 'b': out += '\b'; break;
                case 'f': out += '\f'; break;
                case 'n': out += '\n'; break;
                case 'r': out += '\r'; break;
                case 't': out += '\t'; break;
                case 'u': {
                    auto cp = hex4();
                    if (!cp) {
                        fail("bad \\u escape");
                        return std::nullopt;
                    }
                    if (*cp >= 0xD800 && *cp <= 0xDBFF) {   // a high surrogate needs its low half
                        if (!(lit("\\u"))) {
                            fail("lone surrogate");
                            return std::nullopt;
                        }
                        auto lo = hex4();
                        if (!lo || *lo < 0xDC00 || *lo > 0xDFFF) {
                            fail("lone surrogate");
                            return std::nullopt;
                        }
                        *cp = 0x10000 + ((*cp - 0xD800) << 10) + (*lo - 0xDC00);
                    } else if (*cp >= 0xDC00 && *cp <= 0xDFFF) {
                        fail("lone surrogate");
                        return std::nullopt;
                    }
                    utf8(out, *cp);
                    break;
                }
                default: fail("bad escape"); return std::nullopt;
            }
        }
        fail("unterminated string");
        return std::nullopt;
    }

    std::optional<Value> number() {
        const std::size_t start = i_;
        if (i_ < s_.size() && s_[i_] == '-') ++i_;
        if (i_ >= s_.size() || !(s_[i_] >= '0' && s_[i_] <= '9')) return fail("unexpected character");
        if (s_[i_] == '0') ++i_;
        else
            while (i_ < s_.size() && s_[i_] >= '0' && s_[i_] <= '9') ++i_;
        bool integral = true;
        if (i_ < s_.size() && s_[i_] == '.') {
            integral = false;
            ++i_;
            if (i_ >= s_.size() || !(s_[i_] >= '0' && s_[i_] <= '9')) return fail("bad number");
            while (i_ < s_.size() && s_[i_] >= '0' && s_[i_] <= '9') ++i_;
        }
        if (i_ < s_.size() && (s_[i_] == 'e' || s_[i_] == 'E')) {
            integral = false;
            ++i_;
            if (i_ < s_.size() && (s_[i_] == '+' || s_[i_] == '-')) ++i_;
            if (i_ >= s_.size() || !(s_[i_] >= '0' && s_[i_] <= '9')) return fail("bad number");
            while (i_ < s_.size() && s_[i_] >= '0' && s_[i_] <= '9') ++i_;
        }
        const char* b = s_.data() + start;
        const char* e = s_.data() + i_;
        if (integral) {
            int64_t v = 0;
            auto r = std::from_chars(b, e, v);
            if (r.ec == std::errc() && r.ptr == e) return Value(v);
        }
        // Not an int64 (fraction, exponent or too large): from_chars, which ignores the locale.
        double d = 0;
#ifdef MCPT_JSON_STRTOD_L
        static const locale_t c_locale = newlocale(LC_ALL_MASK, "C", nullptr);
        const std::string text(b, e);   // strtod_l wants a terminated string; numbers are short
        char* end = nullptr;
        errno = 0;
        d = strtod_l(text.c_str(), &end, c_locale);
        if (end != text.c_str() + text.size()) return fail("bad number");
        // ERANGE: overflow gives +-HUGE_VAL, underflow a denormal or zero (kept as is).
        if (errno == ERANGE && std::isinf(d)) return fail("number out of range");
        return Value(d);
#else
        auto r = std::from_chars(b, e, d);
        if (r.ptr != e) return fail("bad number");
        if (r.ec == std::errc::result_out_of_range) {
            // JSON has no infinity: a number beyond the double range is refused (it would come back
            // as null). One too small to represent is zero. Decide by the decimal magnitude, since
            // from_chars leaves `d` unspecified here.
            const bool negative = *b == '-';
            const char* p = negative ? b + 1 : b;
            long long magnitude = 0;   // position of the first significant digit relative to the point
            bool seen = false, after_point = false;
            for (; p < e && *p != 'e' && *p != 'E'; ++p) {
                if (*p == '.') { after_point = true; continue; }
                if (!seen && *p == '0') { if (after_point) --magnitude; continue; }
                if (!seen) { seen = true; if (!after_point) magnitude = 1; }
                else if (!after_point) ++magnitude;
            }
            long long exp = 0;
            if (p < e) {
                ++p;
                const bool eneg = *p == '-';
                if (*p == '+' || *p == '-') ++p;
                for (; p < e; ++p) exp = std::min<long long>(exp * 10 + (*p - '0'), 100000);
                if (eneg) exp = -exp;
            }
            if (seen && magnitude + exp > 0) return fail("number out of range");
            return Value(negative ? -0.0 : 0.0);
        }
        if (r.ec != std::errc()) return fail("bad number");
        return Value(d);
#endif
    }

    std::string_view s_;
    std::size_t i_ = 0;
    int max_depth_;
    ParseError err_;
};

}  // namespace detail

inline std::optional<Value> parse(std::string_view text, ParseError* err = nullptr, int max_depth = 64) {
    ParseError e;
    auto v = detail::Parser(text, max_depth).run(e);
    if (!v && err) *err = e;
    return v;
}

}  // namespace mcpt::json
