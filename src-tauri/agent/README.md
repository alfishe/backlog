# Agent access: server and bridge

Lets an AI agent control the running app. Design: [Agent interface](../../doc/desktop/05-agent-interface.md).

- `src/`: the server inside the app: MCP on `/mcp`, web API on `/api/v1/<method>`, events on `/ws`.
- `bridge/`: `personal-backlog-mcp`, the small stdio program that an MCP client starts. It finds the
  running app and passes the calls on. The app's `build.rs` compiles it.
- `methods.json`: the one list of methods. The page implements them in `web/agent.jsx`.

Both come from our MCP templates (Rust server, C++20 bridge) and use only standard libraries.
Changes to the templates: `lib.rs` replaces the example app, `platform.rs` keeps only the user
id, and `http.rs` refuses requests that come from web pages and lets idle connections make way
for waiting ones.
