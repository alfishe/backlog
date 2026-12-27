# Desktop app: test plan

Previous: [Gap and work plan](03-gap-and-plan.md). Next: [Agent interface](05-agent-interface.md).

## 1. Approach

Most tests run without a window, because those are fast and stable. A small number of
end-to-end tests cover what only the real app can show.

```mermaid
flowchart TB
    M["Manual checklist: before a release"]
    E["End-to-end: real app on 3 systems"]
    S["Store tests: Rust, real temporary files"]
    J["JavaScript tests: parser, storage, tree logic"]
    M --- E --- S --- J
```

| When | What runs |
|------|-----------|
| Every pull request | JavaScript, store, build and end-to-end tests on 3 systems; short random-operation test |
| Every night | Sanitizers, Valgrind, long random-operation test, benchmarks, 30-minute app run |
| Before a release | Everything above, long app run, package tests, manual checklist |

Independent jobs run in parallel. A bug fix starts with a test that fails.

## 2. JavaScript tests (`node --test`)

| ID | Test |
|----|------|
| J1 | Save and load gives the same data: all statuses, nesting, bodies, commas, Unicode, random trees |
| J2 | LF, CRLF and mixed line endings load the same items |
| J3 | An edit that keeps the old marker is detected |
| J4 | After a read error, `save` is never called, and archive actions stay disabled |
| J5 | Archive and restore write in the safe order; a failure after the first write loses nothing |
| J6 | The same file always gives the same IDs, also with duplicate titles; restore finds the original parent after a reload; a renamed parent gives a warning |
| J7 | Inside Tauri, `TauriBackend` is chosen even if `/api/health` returns 200 |
| J9 | Every button in a dialog has a type, so Enter saves the item |
| J8 | New edit, filter and sort code gives the same result as the old code on random data |

`TauriBackend` tests use a fake `invoke`. The real one is covered end to end.

## 3. Store tests (`cargo test`)

| ID | Test |
|----|------|
| S1 | Load: missing, empty, unreadable, not UTF-8, large file. Each gives the right result or error type |
| S2 | A changed file gives `Conflict`, and the file on disk stays as it was |
| S3 | A child process is killed at each write step. The file is always the full old or full new version |
| S4 | Rotation with a fake clock; both name formats; the newest backup is never deleted; unknown files are left alone |
| S5 | `move_items` stopped between writes leaves the item in at least one file |
| S6 | Paths with spaces, Unicode and symlinks; read-only folder; removed folder; full disk (Linux); locked file (Windows) |

S3 proves safety against an app crash. It does not simulate power loss.

## 4. End-to-end tests

The tests in `src-tauri/e2e` run with `node --test`. Test builds (cargo feature `e2e`)
contain `tauri-plugin-wdio-webdriver`, a WebDriver server that works on all three
systems. It is plain HTTP, so a small driver of our own is enough, and WebdriverIO
itself is not needed. Our driver can also close, restart and start the app twice.
B3 checks that releases do not contain the server.

```bash
(cd web && npm run build:desktop)
(cd src-tauri && cargo build --features e2e)
node --test src-tauri/e2e/app.test.js   # E2E_HIDDEN=1: no windows, not in the Dock
```

| ID | Test |
|----|------|
| E1 | First start, choose a folder, add an item, restart: the item is there |
| E2 | Edit and close at once: the edit is saved. If saving fails, the app stays open |
| E3 | Change the file on disk during an edit: both choices work, and the other version is in `backups/` |
| E4 | Insert a link; import a broken file and see the error |
| E5 | Export writes the file; web links open outside the app; `javascript:` and `file:` links do not |
| E6 | Reorder by drag and drop and by keyboard; the arrows go past other priorities when sorted by hand; long tags leave room for the title, and one popover shows the full tag above the item; drop into another item, but not below level 10; including rows that start off screen |
| F1 | Open an item at every level from a filtered list, add, rename, go up, filters come back ([design](../architecture/open-item-and-notes.md)) |
| F2 | Notes: dialog, opened item, search, archive; agents add and remove them in both modes |
| E7 | Hostile text in an item runs no script, and the page cannot leave the app |
| E8 | A second start focuses the first window |
| E10 | Editing a text by hand changes nothing else in it: lists, code, tables, links; 300 random texts |
| E11 | Windows, only on CI: the app still answers after Alt was pressed alone |
| E9 | The status bar shows version, commit and time of the build, on both pages |
| V1 | Collapsed rows and sorting: in `view.json`, there after a restart, after a rename, and after a change by another program |

System dialogs cannot be driven reliably, so test builds take the folder from an
environment variable, export to a test folder, and write opened links to a file.
E6 uses scripted drag events. The real ones are in the manual checklist.

## 5. Memory, threads and crashes

Rust sanitizers need a nightly compiler, installed with `rustup`. They run on the
`store` crate, which has no web view. A whole web view under a sanitizer mostly
reports issues in system libraries that we cannot fix.

| ID | Tool | Finds | Linux | macOS | Windows |
|----|------|-------|:-----:|:-----:|:-------:|
| M1 | AddressSanitizer | Invalid memory access | Yes | Yes | Yes, if the toolchain supports it |
| M2 | ThreadSanitizer | Data races | Yes | Yes | No |
| M3 | LeakSanitizer, Valgrind | Leaks | Yes | `leaks` instead | Memory tracking (M5) |
| M4 | Random operations, no sanitizer | Logic errors, crashes | Yes | Yes | Yes |
| M5 | Long run of the full app | Growth in memory, handles, DOM | Yes | Yes | Yes |

**Random operations (M1 to M4)** are in `src-tauri/store/tests/random.rs`. Several threads
load, save, archive, restore and list backups, while the files also change from outside. A
simple in-memory model tracks what must be on disk. A failure prints its seed. Sessions
with one thread then repeat exactly; with several threads, the order can differ.

- `cargo test`: 2,000 operations. Pull request: 10,000.
- Night: 1,000,000 operations, or 25 minutes per tool, whichever comes first.
- ThreadSanitizer also needs the standard library rebuilt (`-Zbuild-std`), or it
  reports false races.

```bash
cd src-tauri
STORE_OPS=1000000 STORE_SECONDS=60 RUSTFLAGS=-Zsanitizer=address \
  cargo +nightly test -p store --lib --tests -Zbuild-std --target <host>   # or =thread
```

The Valgrind command is in `.github/workflows/nightly.yml`. On macOS, run the built test
with `leaks --atExit -- <test>`. On Windows, AddressSanitizer works without `-Zbuild-std`,
but needs the folder of Visual Studio's `clang_rt.asan_dynamic-x86_64.dll` in `PATH`.

**Random agent calls (M4)** are in `src-tauri/e2e/agent.test.js`: calls in both modes at once, while
a person opens and closes a dialog. After each round, the file and the screen must agree. `SEED`
chooses another sequence.

**Long run (M5).** The real app works through a script: add, edit, search, expand,
drag, archive, reload, open and close dialogs. An agent reads meanwhile, and makes changes of its
own after each cycle. It uses 10,000 items for 2 hours per
system, and 100,000 items for 30 minutes.

```mermaid
flowchart LR
    W["Warm up: 10 minutes"] --> C["Repeat the same cycle"]
    C --> G["Put the original files back, wait, then measure"]
    G --> C
    G --> R["Compare the first and last third"]
```

The script is `src-tauri/e2e/soak.js`; at night it runs for 30 minutes.

Measured each minute: memory of **all** app processes including the web view, JS heap
where available, DOM elements, open files or handles, and response time. The run fails if:

- the app crashes, or logs a panic or an uncaught JavaScript error;
- the lowest memory use grows by more than 10% between the first and last third after
  warm-up (garbage collection moves single values by 20% and more; on Linux with 100,000 items, run at
  least 90 minutes);
- DOM elements, files or handles do not return to their starting level after a cycle;
- the final files differ from the expected result.

The 10% limit is a starting value. Adjust it after the first runs show normal noise.

## 6. Performance tests

| ID | Test |
|----|------|
| P1 | Generator with a fixed seed: 1,000, 10,000 and 100,000 items; nested, flat and long-text shapes |
| P2 | Real app: first render, edit, search, scroll, number of rows in the DOM |
| P3 | Files: load, save, change check, list of 1,000 backups |

Disks and shared CI machines sometimes pause for a moment, so every step is measured five
times and the median counts. The slowest single time is shown in brackets. CI machines are
also slower, so there the tests fail only at twice the budget. The exact budgets are checked
on the reference machines before a release. Growth from
10,000 to 100,000 items is checked too, because it exposes quadratic code on any machine.

P1 and P2 are `web/test/generate.js` and `src-tauri/e2e/bench.js`:

```bash
(cd web && npm run build:desktop)
(cd src-tauri && cargo build --release --features e2e)
node src-tauri/e2e/bench.js --check 1
```

Measure with a visible window: systems slow down hidden ones, mostly scrolling.
The tests of `server.py` run with `python3 -m unittest discover -s server`.

## 7. Build and package tests

| ID | Test |
|----|------|
| B1 | `webapp/index-style-v2.html` matches its source; the desktop page has no remote URLs; a missing dependency fails the build |
| B2 | `generate_icons.py check` passes |
| B3 | Each package installs, starts, saves an item, and uninstalls without touching the data folder |

B3 is `src-tauri/e2e/package.js <package>`. It adds the item with real key presses, because
releases have no test server inside; on Windows they go through the web view's debugging
port. It also checks that the test server is really absent. The release workflow runs it for
every package, on two versions of Ubuntu and on both kinds of Mac.

## 8. Manual checklist before a release

On clean macOS (Intel and Apple Silicon), Windows 10 and 11, and Ubuntu 22.04 and
26.04 systems:

- [ ] First start, including the macOS and Windows security warnings
- [ ] Folder dialog and export dialog
- [ ] Reorder by drag and drop with a mouse
- [ ] Open a web link from an item
- [ ] Quit from the Dock, log out, and shut down during an edit
- [ ] Copy as HTML into a word processor
- [ ] Light and dark theme, 100% and 200% scaling, small window
- [ ] Data folder in Dropbox or a similar sync tool, edited on two computers
- [ ] The same folder opened in the app, then the server, then Chrome
- [ ] App icon in the Dock, taskbar, launcher and installer
