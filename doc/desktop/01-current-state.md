# Desktop app: current state

This is the first of four documents about packaging Personal Backlog as a Tauri
desktop app for macOS, Windows and Linux:

1. **Current state** (this file): what exists and what gets in the way.
2. [Target design](02-target-design.md): what we want to build.
3. [Gap and work plan](03-gap-and-plan.md): the difference, as ordered work items.
4. [Test plan](04-test-plan.md): how each work item is proven.

The baseline is commit `4e0f937`, before any of this work: no Tauri code, CI or
automated tests. Phase 0 of the [plan](03-gap-and-plan.md) has since fixed R1 to R4 and
R6 to R9 in the browser version. R5 is part of phase 3.

**How facts are marked.** *Measured* means the code was run. *Read* means the
conclusion comes from reading the code and still needs a failing test.

## 1. Architecture today

The interface is one self-contained HTML file built from `web/`. On start,
`Storage.detect()` picks the first backend that answers.

```mermaid
flowchart TB
    UI["React UI (app.jsx, tree.jsx, admin.jsx, dialogs.jsx)"]
    P["Parser: Markdown to tree and back"]
    S["Storage router and SyncPoller"]
    UI --> P
    UI --> S
    S -->|"1. /api/health answers"| API["ApiBackend"]
    S -->|"2. showDirectoryPicker exists"| DIR["DirectBackend"]
    S -->|"3. otherwise"| IDB["BrowserStorageBackend"]
    API --> PY["server.py"]
    PY --> FS[("backlog.md, archive.md, backups/, stats.jsonl")]
    DIR --> FS2[("backlog.md, archive.md, backups/")]
    IDB --> DB[("IndexedDB, no file on disk")]
```

| | API server | Direct | IndexedDB |
|---|---|---|---|
| Works in | Any browser | Chrome, Edge | Firefox, Safari |
| Real `backlog.md` | Yes | Yes | No |
| Replaces the file atomically | Yes, but without `fsync` | Left to the browser | Not applicable |
| Deletes old backups | Yes | No | Keeps the last 10 |
| Archive write order | Archive, then backlog | Backlog, then archive | Backlog, then archive |

## 2. How a change is saved

```mermaid
sequenceDiagram
    actor U as User
    participant A as App
    participant P as Parser
    participant B as Backend
    U->>A: Edit an item
    A->>A: Clone all data, change it, render again
    Note over A: Wait 600 ms for more edits
    A->>P: Serialize the whole backlog
    P-->>A: Markdown with SHA-256 marker
    A->>B: save(content)
    Note over B: Does not check whether<br/>the file changed on disk
    B-->>A: ok
```

Every 5 seconds `SyncPoller` loads and parses the whole file, then compares the
checksum **written in the marker**, not the checksum of the actual content.

## 3. Data-loss risks

These exist in the browser version too. A desktop app makes them more likely,
because people edit the file in other programs, sync the folder and quit the app.

| ID | Problem | Result | Evidence |
|----|---------|--------|----------|
| R1 | An edit in a text editor leaves the old marker, so the poller sees no change | The next save silently overwrites the edit | Measured |
| R2 | A file with Windows line endings (CRLF) parses to 0 items | The app looks empty, and the next save replaces the file | Measured |
| R3 | `DirectBackend.load()` returns empty text when reading fails | Same as R2 | Measured |
| R4 | If loading fails, the backend stays connected and saving still works | An empty backlog can replace the real one | Read |
| R5 | Changes wait 600 ms before saving, and closing does not flush them | The last edit is lost | Read |
| R6 | If the archive fails to load, the error is only logged | The next archive action can replace `archive.md` | Read |
| R7 | In Direct mode, archiving removes items from the backlog first | A crash between the two writes loses the items | Read |
| R8 | Item IDs are generated again on every load, but `restore-path` stores them | After a restart, archived items restore to the root. History no longer matches items | Measured |
| R9 | Metadata is split on commas | The reason `a, b` is loaded as `a` | Measured |

R1 contradicts the README, which says that external changes are detected.

## 4. What breaks inside Tauri

Tauri uses the system web view: WKWebView on macOS, WebView2 on Windows and
WebKitGTK on Linux. These points were checked against the source of tauri 2.13.1,
wry 0.58.2 and tao 0.38.0, except where noted.

| ID | Fact | Consequence |
|----|------|-------------|
| T1 | WebKit has no `showDirectoryPicker` | macOS and Linux would fall back to IndexedDB |
| T2 | Tauri serves `index.html` for unknown paths | `/api/health` could look like a working server. Our security policy blocks the request, but detection must not depend on that |
| T3 | wry has no handler for `prompt()` and `alert()` on macOS | "Insert link" does nothing, and import errors stay hidden |
| T4 | Tauri replaces the drag-and-drop handler on Windows by default | Reordering breaks unless `dragDropEnabled` is `false` |
| T5 | Downloads and `target="_blank"` links need handling by the host app | Export and external links cannot be relied on |
| T6 | tao only learns about a macOS quit in `applicationWillTerminate` | Quitting from the Dock or by logging out cannot be delayed |
| T7 | The page loads Google Fonts | It breaks the offline promise and contacts a third party |

The build has a related problem: `bundle.js` downloads React from unpkg without
checking its integrity. If the download fails, it keeps the CDN link and still
reports success.

## 5. Performance today

Measured on an Apple M1 Ultra with synthetic data and one history row per item.
Each data-operation figure is the median of 3 runs in Node 26.

| Items | File | Serialize | Parse | Clone | Search |
|------:|-----:|----------:|------:|------:|-------:|
| 1,000 | 0.2 MB | 4 ms | 26 ms | 2 ms | 1 ms |
| 10,000 | 2.1 MB | 50 ms | 69 ms | 27 ms | 6 ms |
| 50,000 | 10.7 MB | 161 ms | 544 ms | 403 ms | 58 ms |
| 100,000 | 21.4 MB | 354 ms | 929 ms | 702 ms | 104 ms |

Rendering `BacklogTree` with every item expanded, in headless Chrome, single run:

| Items | Shape | First render | Update | DOM elements |
|------:|-------|-------------:|-------:|-------------:|
| 1,000 | Nested | 390 ms | 59 ms | 45,451 |
| 10,000 | Nested | 3,069 ms | 501 ms | 454,501 |
| 1,000 | One flat list | 377 ms | 72 ms | 45,251 |
| 10,000 | One flat list | 5,707 ms | 2,974 ms | 452,501 |

What this shows:

- **Rendering is the bottleneck, not search.** Every row is in the DOM, at about
  45 elements per row.
- **Flat lists are quadratic.** For each row, `renderList` scans all its siblings
  to decide whether "move up" and "move down" are allowed.
- **Each edit clones everything twice**, in `mutate` and in the `filtered` memo.
- **Backups grow quickly.** Each save writes a full copy, and all copies are kept
  for 7 days. At 2.1 MB and 200 saves a day, that is about 3 GB.
- **Listing backups reads every backup file in full.**

### In the real web views

Measured with the probe app from phase 1, single runs, every item expanded. The
machines differ, so compare the rows, not the systems.

| Items | macOS (WKWebView) | Linux (WebKitGTK, no GPU) | Windows (WebView2) |
|------:|------------------:|--------------------------:|-------------------:|
| 1,000, first render | 0.9 s | 2.0 s | 1.0 s |
| 5,000, first render | 5.4 s | 8.9 s | 5.6 s |
| 10,000, first render | 15.3 s | 19.5 s | 10.4 s |
| 10,000, update | 1.4 s | 1.2 s | 1.3 s |

Every web view is much slower here than desktop Chrome was. Without rendering only the
visible rows (G26), 10,000 items are not usable.

## 6. Where the existing docs are out of date

- `architecture.md` says Direct mode rotates backups. It does not.
- `architecture.md` describes a conflict window with three choices. The app only
  shows a short notification.
- `architecture.md` says Firefox and Safari are read-only. They use IndexedDB.
- `architecture.md` and `requirements.md` treat dark mode as future work. It exists.
