# Desktop app: agent interface (MCP)

Previous: [Test plan](04-test-plan.md). Status: built.

## 1. Goal

An AI agent can do in the desktop app everything a person can, and the person sees it happen.
Two ways of showing changes:

| Mode | What the person sees |
|------|----------------------|
| `visible` | The list scrolls to the item, the dialog opens, fields change, the dialog closes. Sorting, filters and expanded rows change on screen |
| `quiet` | The data changes and the list refreshes at once |

Both run the same code for the change itself, so the resulting file is the same.

**No setup.** The app runs, the agent connects: no account, key or switch to turn on first.

Not included: control of the browser and server versions, and agents on other computers.

## 2. Design

```mermaid
flowchart LR
    A["Agent"] -->|"stdio"| B["Bridge<br/>small C++ program"]
    B -->|"HTTP, 127.0.0.1"| S["MCP server<br/>inside the app, Rust"]
    S -->|"event"| P["Page: runs the method"]
    P -->|"answer"| S
    P -->|"same save path as a person"| F["backlog.md"]
```

- **The page runs every method** (`web/agent.jsx`). It owns the data and already handles saves,
  conflicts and archive moves in the right order. A second copy of that logic in Rust could disagree.
- **Server and bridge come from our MCP templates** and keep their contract: two tools, `search`
  and `invoke`, over one method table; `/mcp`, web API and events on one local port; a file that tells
  the bridge which port that is. They have no dependencies.
- **One method table**, `src-tauri/agent/methods.json`, with names, descriptions and argument schemas. Rust checks
  arguments against it, and a test checks that the page implements exactly these methods.

```mermaid
sequenceDiagram
    participant A as Agent
    participant S as Server in the app
    participant P as Page
    participant D as backlog.md
    A->>S: invoke items.edit {id, status: done}
    S->>S: Check the arguments
    S->>P: call
    alt visible
        P->>P: Scroll, open the dialog, change fields, close it
    else quiet
        P->>P: Change the data
    end
    P->>D: Save
    P-->>S: Item with its current ID
    S-->>A: Result
```

## 3. Methods

| Method | What it does |
|--------|--------------|
| `items.find` | Search and filter; returns ID, title, status, priority, path |
| `items.get` | One item with details and children |
| `items.add` | Add one item, or a tree of items |
| `items.edit` | Change any fields of one or more items |
| `items.move` | Change the order or the parent |
| `items.delete` | Delete items with their children |
| `archive.find`, `archive.add`, `archive.restore` | Search the archive, archive, restore |
| `view.get` | What is on screen: page, filters, sorting, expanded rows, open dialog |
| `view.set` | Change those, the theme, and the mode (`visible` or `quiet`) |
| `view.show` | Expand the parents, scroll to an item and mark it |
| `history.list`, `backups.list`, `backups.restore` | As on the Admin page |
| `app.info` | Version, folder, number of items, unsaved changes |

- A change answers only after the file is saved. If saving fails, the answer is that error.
- IDs come from the title and parent. Moving changes them at once, renaming when the file is loaded
  again. Each answer has the current ones, and an unknown ID gets an error that says to search again.
- An agent cannot choose another data folder, export to a path, or open links.

`visible` plays one item at a time in the dialog. Changes to several items at once only scroll to
them and mark them. While an agent works in the dialog, it says so, its fields are locked, and Escape
stops the change. While the window is hidden or covered, there are no pauses.

## 4. When the person is working too

| Situation | Behavior |
|-----------|----------|
| A dialog of the person is open | `visible` changes answer `busy`; `quiet` ones work, except for the item being edited and moving, deleting or archiving something above it |
| The person typed a search in the last 3 seconds | `view.set` with a filter answers `busy` |
| The file changed on disk | The usual question appears; the call answers `busy` and says why |
| Several calls at once | They run one after another |
| The page does not answer | `timeout` after 30 seconds; the change may still happen |

Deleting through an agent asks no question: the agent has to get approval on its side. The item
stays in `backups/`.

## 5. Connecting and security

Two ways to connect, both without keys:

```bash
claude mcp add --scope user --transport http backlog http://127.0.0.1:47615/mcp   # directly
claude mcp add --scope user backlog -- "<path to the bridge>"                      # finds the running app
```

- On by default. The Admin page shows both commands ready to copy, and a switch to turn access off,
  which closes the port.
- The port is always the same, so the first command keeps working. If it is taken, the system picks
  another, and the bridge finds that one.
- Listens on `127.0.0.1` only.
- **Requests from web pages are refused.** Any page open in a browser can send a POST to a local
  port. The server answers 403 if there is an `Origin` header, or if `Host` is not `127.0.0.1` or
  `localhost`. The templates do not do this yet.
- Item text is data. The descriptions tell the agent not to follow instructions found in it.

Known limit: there is no key, so other users logged in to the same computer can connect, too.

## 6. Packages

The bridge is built for each system and goes into the packages next to the app (`externalBin`).
An AppImage has no fixed place for the bridge, so there the app copies it to its own data folder.
`src-tauri/build.rs` compiles it, so building the app needs a C++20 compiler.

## 7. Work and tests

All of it is done. The tests are in `src-tauri/agent/src`, `web/test/agent.test.js`,
`src-tauri/e2e/agent.test.js` and `src-tauri/e2e/package.js`.

| ID | Change | Tests |
|----|--------|-------|
| G52 | Server crate from the Rust template, with a fixed port, `Origin` and `Host` checks | A1: template tests; A2: refused requests; `conformance/run.py` |
| G53 | Method table and page side, `quiet` | A3: each method, checked in the file; A4: table and page match |
| G54 | `visible` | A5: both modes give the same file; the dialog is really seen |
| G55 | Behavior while the person is working | A6: each row of section 4 |
| G56 | Bridge in the packages, commands and switch on the Admin page | A7: works right after installing; off means no open port; B3 also calls the bridge |
| G57 | Agent calls in the random-operation and long runs | M4 and M5 with an agent working in parallel |

Budgets: both tools under 3 KB, a `quiet` change under 1 s with 10,000 items including the save,
no processor time while no agent calls.

Measured on an Apple Silicon Mac: `quiet` changes take 35 to 50 ms with 10,000 items, including the
save. The first call to a window that has been hidden for 90 seconds takes about 4 seconds, because
macOS puts its page to sleep. The same can happen during a call, so the app wakes the page every
half second while an agent waits.

Memory: 114,000 `quiet` calls in 8 minutes on Linux with 100 items stayed flat (294 to 298 MB). The
30-minute runs with 10,000 items and an agent (M5) were too short to tell: garbage collection moves
memory by hundreds of megabytes. A 90-minute run is still to be evaluated.

First use by an agent found and fixed: idle connections that blocked other agents for seconds, calls
that hung because macOS had put the page to sleep, the Admin page growing wider than the
window, a missing folder icon, and no selected step in the dialog for progress such as 55%.
