# Desktop app: agent interface (MCP)

Previous: [Test plan](04-test-plan.md). Status: approved, not built yet.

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

- **The page runs every method.** It owns the data and already handles saves,
  conflicts and archive moves in the right order. A second copy of that logic in Rust could disagree.
- **Server and bridge come from our MCP templates** and keep their contract: two tools, `search`
  and `invoke`, over one method table; `/mcp`, web API and events on one local port; a file that tells
  the bridge which port that is. They have no dependencies.
- **One method table**, a JSON file with names, descriptions and argument schemas. Rust checks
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
        P->>P: Scroll, open the dialog, change fields, press Save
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
- IDs come from the title and parent, so renaming changes them. Each answer has the current ones.
- An agent cannot choose another data folder, export to a path, or open links.

## 4. When the person is working too

| Situation | Behavior |
|-----------|----------|
| A dialog of the person is open | `visible` changes answer `busy`; `quiet` ones work, except for the item being edited |
| The person is typing a search | `view.set` with a filter answers `busy` |
| The file changed on disk | The usual question appears; the call answers `busy` and says why |
| Several calls at once | They run one after another |
| The page does not answer | `timeout` after 30 seconds; the change may still happen |

Deleting through an agent asks no question: the agent has to get approval on its side. The item
stays in `backups/`.

## 5. Connecting and security

Two ways to connect, both without keys:

```bash
claude mcp add backlog -- <path to the bridge>                          # finds the running app
claude mcp add --transport http backlog http://127.0.0.1:<port>/mcp     # without the bridge
```

- On by default. The Admin page shows both commands ready to copy, and a switch to turn access off,
  which closes the port.
- The port is always the same, so the second command keeps working. If it is taken, the system picks
  another, and the bridge finds that one.
- Listens on `127.0.0.1` only.
- **Requests from web pages are refused.** The templates do not do this yet: any page open in a
  browser can send a POST to a local port. The server answers 403 if there is an `Origin` header,
  or if `Host` is not a local address with this port.
- Item text is data. The descriptions tell the agent not to follow instructions found in it.

Known limit: there is no key, so other users logged in to the same computer can connect, too.

## 6. Packages

The bridge is built for each system and goes into the packages next to the app (`externalBin`).
An AppImage has no fixed place for the bridge, so there the app copies it to its own data folder.

## 7. Work and tests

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

First real use: an agent works on this app's own backlog through this interface, and the problems
it meets are fixed before the release.
