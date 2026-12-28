# Personal Backlog

A minimalist, single-user task manager where **a single Markdown file is your database**.

No cloud. No accounts. No vendor lock-in. Your tasks live in a plain `backlog.md` file you can read, edit, and version-control with any tool you already use.

- **Desktop app** for macOS, Windows and Linux: [download](https://github.com/alfishe/backlog/releases), choose a folder, done.
- **Built-in MCP server**: AI agents [work with your backlog](#let-an-ai-agent-work-with-your-backlog) while you watch each change on screen.
- Or run it from a small local server, or as a single HTML file.

*Main view*
![Main view](doc/images/screenshot_01.png)

*Edit existing task*
![Edit existing task](doc/images/screenshot_02.png)

## Why Not Just Use...

| Concern | Todoist / TickTick / Notion | This App |
|---------|-----------------------------|----------|
| Where's my data? | Their servers | A single `.md` file on *your* disk |
| Online required? | Yes (cloud sync) | Never — even the server is localhost-only |
| Vendor lock-in? | You need their app to read your data | It's a `.md` file — read it in VS Code, Vim, `cat` |
| Can I `git commit` my tasks? | No | Yes — it's a text file |
| Can I sync across devices? | Built-in cloud | Any file sync — Dropbox, rsync, git, USB, anything |
| Price | $5–6/mo | Free, forever |

**If you've ever wanted your task list to be just a file — this is it.**

## Quick Start

### Option A: Desktop App (macOS, Windows, Linux)

Download a package from the [releases page](https://github.com/alfishe/backlog/releases):

| System | Package |
|--------|---------|
| macOS 13.3 or later, Intel and Apple Silicon | `.dmg` |
| Windows 10 and 11, x64 | `-setup.exe`, needs no administrator rights |
| Ubuntu 22.04 or later and similar, x64 and arm64 | `.deb`, or `.AppImage` to run without installing |

On the first start, choose the folder for `backlog.md`. The server and the browser version
can use the same folder.

The packages are not signed with a paid certificate, so the first start needs one extra step:

- **macOS:** open the app once, then allow it in System Settings → Privacy & Security → Open Anyway.
- **Windows:** in the SmartScreen window, choose More info → Run anyway.
- **AppImage:** make the file executable first: `chmod +x Personal-Backlog*.AppImage`.

Each release has a `SHA256SUMS` file. Check a download with `shasum -a 256 <file>`
(Windows: `certutil -hashfile <file> SHA256`).

#### Let an AI Agent Work with Your Backlog

Agents can control the running desktop app through MCP. There is nothing to set up in the app.
For Claude Code:

```bash
claude mcp add --scope user --transport http backlog http://127.0.0.1:47615/mcp
```

Then ask for example "take the next P0 task from my backlog and mark it as done when you finish".
You see each change on screen: the list scrolls, the dialog opens, fields change.

| An agent can | For example |
|--------------|-------------|
| Find and read | Search with the same filters as you, on screen or in the background; read details, history and statistics |
| Change items | Add whole trees, edit any field, move, delete, archive and restore |
| Change the view | Filters, order, theme, status icons, density; scroll to an item and mark it |
| Handle the files | Export, import, back up, restore, open another folder |

If you have a dialog open or are typing a search, the agent has to wait or work around you. The Admin page
has commands to copy, a faster mode that shows only the result, and a switch to turn access off.
Other MCP clients use the same address, or start the program `personal-backlog-mcp` from the app's folder.

Only programs on this computer can connect, and web pages cannot. Details: [Agent interface](doc/desktop/05-agent-interface.md).

### Option B: Python Server (all browsers)

Works with Chrome, Firefox, Safari — any browser. The server is a single Python file with zero dependencies.

```bash
git clone https://github.com/alfishe/backlog.git && cd backlog
python3 server/server.py --port 8080
```

Then open **http://localhost:8080** in your browser.

The server creates `backlog.md`, `backups/`, and `stats.jsonl` in its own directory by default. To store data elsewhere:

```bash
python3 server/server.py --port 8080 --dir ~/my-backlog
```

### Option C: Standalone HTML (Chrome / Edge — file system; Firefox / Safari — IndexedDB)

No Python needed. Just open the HTML file:

```bash
open webapp/index-style-v2.html
```

Or serve it with any static file server:

```bash
cd webapp && python3 -m http.server 3000
# Then open http://localhost:3000/index-style-v2.html
```

On first launch, the browser will prompt you to **select a folder**. This is required because browsers can't access your filesystem without explicit permission. Create a folder (or pick an existing one) and the app will create `backlog.md`, `backups/`, and `stats.jsonl` inside it.

Firefox and Safari don't support the File System Access API, so the app can't read/write files on your disk directly. Instead it automatically falls back to **IndexedDB** (browser-local storage) — fully read-write, with backups and history preserved across reloads. Use the Import/Export dialog to move data between IndexedDB and a portable `.md` file at any time.

## How It Works

### The Markdown File

All your tasks live in `backlog.md`, structured as:

```markdown
# Backlog

<!-- SECTION: ENTRIES -->

- [ ] [P0] Ship landing page *(due: 2025-06-01, priority: P0, progress: 50)*
  > This is the **body** with rich text details.
  > - Milestone 1: Design
  > - Milestone 2: Build
  - [x] Design mockups *(priority: P0, progress: 100)*
  - [/] Implement frontend *(priority: P1, progress: 30)*
- [!] [P1] API integration *(priority: P1, reason: waiting for keys)*
- [>] [P2] Blog post *(priority: P2, due: 2025-07-15)*

<!-- SECTION: HISTORY -->

| Timestamp | Item ID | Action | Details |
|-----------|---------|--------|---------|
| 2025-05-10T14:32:00Z | i-m1 | status_changed | open → done |

<!-- SECTION: INTEGRITY -->

<!-- saved: 2025-05-10T14:35:12Z | checksum: sha256:abc123... | entries: 3 | history: 1 -->
```

You can edit this file in any text editor. The app detects external changes and reloads automatically.

### Archive File

Completed tasks can be moved to `archive.md` to keep the main backlog clean. The archive uses the same format with an additional `restore-path` field:

```markdown
# Archive

<!-- SECTION: ENTRIES -->

- [x] [P1] Old completed task *(archived: 2025-05-01, restore-path: i-abc/i-def)*
  > Original body preserved
  - [x] Child task also archived
```

The `restore-path` stores the original parent chain, allowing items to be restored to their original location. If the parent no longer exists, items restore to root level.

### Features

- **4-level nesting** — Area → Project → Task → Sub-task
- **6 statuses** — open, in-progress (`/`), blocked (`!`), postponed (`>`), done (`x`), cancelled (`-`)
- **Priorities** — P0 (burning) through P3, with reordering by drag and drop or arrows (within each priority, or freely in the manual sorting), and dropping an item into another one to nest it
- **Progress tracking** — 0–100% per task; done auto-sets to 100%
- **Rich text body** — optional details field with WYSIWYG editor (bold, italic, links, headings, lists, code blocks, tables, images); stored as markdown; copy to clipboard as HTML (for Google Docs/Word), Markdown, or plain text
- **Due dates** — with overdue highlighting
- **Tags** — free-form labels with autocomplete
- **Quick search** — instant text search across title, body, and tags with hierarchical parent visibility
- **Integrity checks** — SHA-256 checksum on every save; warning-only on mismatch
- **Automatic backups** — on every save; all are kept for an hour, then one per hour for 7 days, then one per day forever
- **Stats & metrics** — items created/completed, avg time in-progress, most active project — all from real history data
- **Import/Export** — Markdown or JSON, with checksum validation
- **Archive** — move done/cancelled items to separate `archive.md` to reduce clutter; searchable archive with restore capability; items return to original location
- **Admin page** — health monitoring, backup browser, archive manager, stats overview, manual actions
- **Dark mode** — system / light / dark, configurable in Admin → Appearance; persisted across reloads
- **Icon sets** — 4 styles (Color, Flat, Emoji, ASCII), configurable in Admin → Appearance; persisted across reloads
- **Desktop app** — saves before closing, works without a browser or Python, loads nothing from the network, shows its version in a status bar
- **AI agents** — control the desktop app through MCP, with every change visible on screen
- **Large backlogs** — made for 10,000 items and tested with 100,000
- **Chrome / Edge direct file access** — reads and writes `backlog.md` on disk directly via the File System Access API; no server needed
- **Firefox / Safari support** — full read-write via IndexedDB when File System Access API is unavailable; export to `.md`/`.json` anytime to get a portable file

### When the File Changes Outside the App

- With no unsaved edits, the app reloads the file within about 5 seconds.
- With unsaved edits, it asks which version to keep. If you keep yours, the version on disk goes to `backups/` first.
- If the file cannot be read, saving is turned off until it loads again, so a damaged file is never overwritten.

## Storage Modes

The app detects which mode to use automatically:

| | Desktop app | API Server | Direct File Access | IndexedDB fallback |
|---|---|---|---|---|
| **How to start** | Install a package | Run `python3 server/server.py` | Open `webapp/index-style-v2.html` in Chrome/Edge | Open in Firefox / Safari |
| **Works in** | macOS, Windows, Linux | Any browser | Chrome, Edge only | Firefox, Safari |
| **Storage via** | Built-in Rust code | HTTP REST API | File System Access API | IndexedDB (browser-local) |
| **Folder picker** | On first launch | Not needed | Required on first launch | Not needed |
| **Saves to disk** | Yes — plain `.md` file | Yes — plain `.md` file | Yes — plain `.md` file | No — browser storage only |
| **LAN access** | No | Yes (phone, tablet) | No (local browser only) | No |
| **Admin shows paths** | Yes (full path) | Yes (full path) | Folder name only | — |

### Why the Folder Picker? (Direct Mode)

When you open the HTML file directly, the browser has no access to your filesystem. The **File System Access API** (`showDirectoryPicker()`) is the only way to read and write local files from a web page. You grant permission once; the handle is stored in IndexedDB so it persists across reloads.

**To reset the folder** (pick a different one or clear saved permissions):

1. Open DevTools → Application → IndexedDB → delete the `pb-storage-v2` database
2. Reload the page — you'll be prompted to pick a folder again

## Coherency Between Python and Standalone Versions

Both versions read and write the **exact same `backlog.md` format**. The Parser and Serializer are identical in logic. This means you can:

1. **Start with the Python server** — add tasks, create structure
2. **Shut down the server** — open the same `backlog.md` location via the standalone HTML
3. **Switch freely** — edits in one mode are visible in the other

### How to Switch Modes

**From API server to standalone:**

1. Stop the server (`Ctrl+C`)
2. Open `webapp/index-style-v2.html` in Chrome/Edge
3. When prompted, select the folder that contains your `backlog.md` (e.g. the `server/` directory or wherever `--dir` pointed)

**From standalone to API server:**

1. Note which folder your `backlog.md` lives in
2. Start the server pointing to that folder:
   ```bash
   python3 server/server.py --dir /path/to/your/folder
   ```
3. Open `http://localhost:8080`

### Important Notes

- **Don't run several modes simultaneously** against the same `backlog.md`. The desktop app notices changes by others and asks which version to keep, but the server and the browser version can overwrite its changes.
- **External edits** (Vim, VS Code, etc.) are detected automatically via checksum polling every 5 seconds. If you have unsaved changes in the app, you'll get a conflict resolution dialog.
- The **checksum is a save indicator**, not a gate. If it mismatches (e.g. you edited the file by hand), the app still loads it — just with a yellow warning banner. The next save recalculates a correct checksum.

## Project Structure

```
personal-backlog/
├── README.md
├── doc/
│   ├── desktop/                          # Desktop app: design, plan and tests
│   ├── releases/                         # Release notes, one file per version
│   ├── requirements/requirements.md      # Functional & non-functional requirements
│   └── architecture/
│       ├── architecture.md               # High-level architecture
│       └── tdd.md                        # Technical Design Document
├── server/
│   ├── server.py                         # Python REST API server (~500 LoC, stdlib only)
│   ├── backlog.md                        # Master data file (created on first run)
│   ├── archive.md                        # Archived items (created on first archive)
│   ├── backups/                          # Automatic timestamped backups
│   └── stats.jsonl                       # Append-only analytics log
├── src-tauri/                            # Desktop app (Tauri 2)
│   ├── src/                              # Window, commands, closing, menu
│   ├── store/                            # Files: atomic saves, conflicts, backups, archive
│   ├── agent/                            # MCP server, bridge and list of methods for AI agents
│   ├── icons/                            # Written by tools/icons
│   └── e2e/                              # Tests, benchmark and long run of the real app
├── tools/icons/                          # Icon generator
├── web/                                  # V2 source code (React 18 + JSX) + build tooling
│   ├── index.html                        # Dev entry point (React + Babel from CDN)
│   ├── styles.css                        # All CSS
│   ├── storage.jsx                       # Parser, ApiBackend, DirectBackend, SyncPoller
│   ├── helpers.jsx                       # Utility functions, event handling
│   ├── app.jsx                           # Root App component, state, save/load lifecycle
│   ├── tree.jsx                          # Task tree rendering
│   ├── dialogs.jsx                       # Modal dialogs
│   ├── agent.jsx                         # What AI agents can do in the desktop app
│   ├── admin.jsx                         # Admin dashboard
│   ├── filter-panel.jsx                  # Filter sidebar
│   ├── tweaks-panel.jsx                  # Settings panel
│   ├── data.jsx                          # Seed data (test-only, not loaded by default)
│   ├── bundle.js                         # Build tool: multi-file JSX → single HTML
│   ├── package.json                      # Locked React, Babel and Tauri CLI versions
│   └── node_modules/
├── webapp/                               # Built output — ready to open or deploy
│   └── index-style-v2.html              # Self-contained single-file SPA (~500 KB)
```

## Development

### Running the Dev Server (in-browser Babel)

```bash
cd web
python3 -m http.server 9000
# Open http://localhost:9000 — React + Babel load from CDN, no build step needed
```

### Building the Production Bundle

```bash
cd web
npm ci           # once
npm test         # parser, storage and build tests
npm run build    # writes ../webapp/index-style-v2.html
```

The bundler pre-compiles all JSX, puts in the production React builds from `node_modules`, removes Babel entirely, and writes a single self-contained HTML file to `webapp/`.

### Building the Desktop App

Needs Rust 1.94 or later, a C++20 compiler and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
cd web
npm ci
npm run build:app    # packages for this system, in src-tauri/target/release/bundle
```

Tests are described in the [test plan](doc/desktop/04-test-plan.md). To release, set the version
in `src-tauri/Cargo.toml`, write `doc/releases/v<version>.md`, then push a tag such as `v0.3.0`. The
release workflow builds and tests all packages and creates a draft release with these notes.

See [`doc/architecture/tdd.md`](doc/architecture/tdd.md) for full technical details.

### Requirements

- **Runtime**: Python 3.8+ (server), any modern browser
- **Development**: Node.js 22+, and Rust and a C++20 compiler for the desktop app

## License

MIT, see [LICENSE](LICENSE).
