# Desktop app: gap and work plan

Previous: [Target design](02-target-design.md). Next: [Test plan](04-test-plan.md).

R and T numbers refer to the [current state](01-current-state.md). Test numbers refer
to the [test plan](04-test-plan.md).

## 1. Order of work

```mermaid
flowchart LR
    P0["Phase 0<br/>Safety net and shared fixes"] --> P1["Phase 1<br/>Spike on 3 systems"]
    P1 --> P2["Phase 2<br/>Store and backend"]
    P2 --> P3["Phase 3<br/>Desktop behavior"]
    P0 --> P4["Phase 4<br/>Large backlogs"]
    P3 --> P5["Phase 5<br/>Stress and sanitizers"]
    P4 --> P5
    P5 --> P6["Phase 6<br/>Packages and release"]
    P6 --> P7["Phase 7<br/>Agent interface"]
```

Each phase ends with passing tests and can be merged separately. In phases 0 and 4,
the browser version improves as well.

## 2. Work items

### Phase 0: safety net and shared fixes (done)

| ID | Today | Change | Fixes | Tests |
|----|-------|--------|-------|-------|
| G38 | Enter in the item dialog pressed the close button and lost the text | Give the button a type | | J9 |
| G1 | No tests | `node --test` for the parser and storage; CI on 3 systems | | J1 |
| G2 | CRLF files look empty | Accept CRLF when parsing | R2 | J2 |
| G3 | The poller trusts the marker | Compare the actual content | R1 | J3 |
| G4 | Read errors look like an empty file | Only "not found" means empty; other errors are shown | R3 | J4 |
| G5 | Saving works after a failed load | Block saving until a load succeeds | R4, R6 | J4 |
| G6 | Direct mode writes the backlog first when archiving | Use the order from design section 6 | R7 | J5 |
| G7 | Commas break the reason field | Escape commas when saving; old files still load | R9 | J1 |
| G8 | IDs change on every load | Compute IDs from the title and parent; nothing new in the file | R8 | J6 |
| G16 | A conflict shows only a notification | Conflict window with two choices; moved here from phase 3 because R1 is not fixed without it | R1 | J3, E3 |
| G37 | "Select all" archives a child twice; a failed archive write damages the data in memory | Plan the move on a copy; a parent takes its children along | | J6 |
| G9 | React comes from a CDN at build time | Take it from `node_modules`; fail on any missing file | | B1 |

### Phase 1: spike (done)

A throwaway app loaded the real page on macOS 15.7, Ubuntu 26.04 (virtual display) and
Windows 10. On Windows the window was hidden, to not disturb the person working there.

| Question | macOS | Linux | Windows |
|----------|-------|-------|---------|
| `crypto.subtle` works | Yes | Yes | Yes |
| Clipboard, text and HTML | Yes, after a user action | Yes, after a user action | Not tested |
| `prompt()` and `alert()` | Return at once, nothing is shown | `prompt()` waits for an answer; `alert()` not tested | Not tested |
| Drag and drop between rows | Not tested | Works | Not tested |
| Closing can be held for a save | Yes | Yes | Yes |
| Our Quit menu item can be held | Yes | No menu | No menu |
| Quit from the Dock can be held | No, the app only gets `Exit` | | |
| Page runs under the security policy | Yes | Yes | Yes |
| Inline script from item text is blocked | Yes | Yes | Yes |

The design holds. Rendering is slower than expected; see the
[measurements](01-current-state.md#in-the-real-web-views). What was not tested is
covered by E4, E6 and the manual checklist.

### Phase 2: store and backend (done)

| ID | Today | Change | Fixes | Tests |
|----|-------|--------|-------|-------|
| G10 | No Rust code | `store` crate: load, atomic save, `rev`, typed errors | R1, R3 | S1, S2, S3 |
| G11 | Rotation exists only in Python | Backups and rotation in `store`; accept both existing name formats | | S4 |
| G12 | Two-file archive writes are unsafe | `move_items` with a safe order | R7 | S5 |
| G13 | No Tauri backend | `TauriBackend`, checked **before** `ApiBackend` | T1, T2 | J7 |
| G14 | No folder selection | System dialog; remember the folder; handle a missing one | T1 | S6, E1 |
| G28 | Backups keep everything for 7 days | New retention rule, and only the end of each file is read when listing; moved here from phase 4 for the desktop app. `server.py` still has the old rule | | S4 |
| G21 | Google Fonts | Leave them out of the desktop build; moved here from phase 3 | T7 | B1 |

### Phase 3: desktop behavior (done)

| ID | Today | Change | Fixes | Tests |
|----|-------|--------|-------|-------|
| G15 | Closing loses recent edits | Save before closing and on focus loss | R5, T6 | E2 |
| G17 | `prompt()` and `alert()` | Dialogs inside the app | T3 | E4 |
| G18 | Browser downloads and links | `export_file` and `open_external` | T5 | E5 |
| G19 | Drag and drop breaks on Windows | `dragDropEnabled: false` | T4 | E6 |
| G20 | No security policy | CSP, navigation lock, minimal capabilities | | E7 |
| G22 | Two copies could run | Second start focuses the first window | | E8 |
| G40 | "Details" looked empty when an item with notes was opened first, and typing there replaced the notes | Show the text once it is set | | E4 |
| G41 | `n` typed in "Details" replaced the open item with a new, empty one | No shortcuts while editing or in a dialog | | E4 |
| G42 | A quote in a link address could add an event handler | Escape quotes | | E7 |
| G43 | Importing a file without items replaced the backlog with nothing | Refuse it with a message | | E4 |

G40 to G43 are old bugs in the shared page, found while writing the tests.

Not tested automatically: the system dialogs, and drag and drop with a real mouse on
macOS and Windows. Both are in the manual checklist.

### Phase 4: large backlogs (done)

| ID | Change | Tests |
|----|--------|-------|
| G23 | Benchmark script and data generator; record the baseline | P1 |
| G24 | O(n) check for "move up" and "move down" | P2 |
| G25 | Copy only the changed path; remove both deep clones | P2, J8 |
| G26 | Render only the rows on screen; keep keyboard use and drag and drop | P2, E6 |
| G27 | Cached search text; typing has priority over results | P2, J8 |
| G39 | Apply the new retention rule in `server.py` too | S4, P3 |
| G29 | Not needed: saving is within its budget. Cache serialized text per item only if that changes | P3 |
| G44 | An item with more than about 65,000 lines below it could not be saved | J1 |
| G45 | A save during "Load from disk" could overwrite the version being loaded | E3 |
| G46 | `server.py` could read and restore files outside `backups/` through a crafted name | S4 |
| G47 | The JSON export was built on every edit, even with the dialog closed | P2 |

G44 to G47 are old bugs, found on the way.

Results in the real app, release build, on an Apple Silicon Mac:

| Items | File | Open | Edit | Search | Save | Rows in the DOM |
|------:|-----:|-----:|-----:|-------:|-----:|----------------:|
| 10,000 before | 1.9 MB | 1,202 ms | 1,369 ms | 4,110 ms | 779 ms | 10,000 |
| 10,000 now | 1.9 MB | 133 ms | 10 ms | 16 ms | 67 ms | 36 |
| 100,000 now | 19.5 MB | 685 ms | 57 ms | 62 ms | 464 ms | 36 |

The Windows test computer is within every budget too. The Linux one was busy with other
work: 10,000 items were within budget except for edit (61 ms) and search (114 ms).
Measure it again when it is idle.

With very long details, saving misses the budget: 0.3 s for 13 MB and 3.1 s for 128 MB.
The time grows with the file size, because the whole file is written each time.

### Phase 5: stress and sanitizers

| ID | Change | Tests |
|----|--------|-------|
| G30 | Random-operation test for `store`, run under sanitizers and Valgrind | M1 to M4 |
| G31 | Long run of the full app with memory tracking on every system | M5 |
| G32 | Crash tests: stop the process at each write step (done in phase 1) | S3 |
| G48 | An edit made while items were being archived or restored was lost | E3 |
| G49 | An edit made while the backlog was being loaded again was lost | E3 |
| G50 | The dialog for a new item briefly had the previous item's text, and keys typed at once were added to it | E4 |
| G51 | Loading failed if another program created the file at that moment | M4 |

G48 to G51 are old bugs that these tests found.

The random-operation test ran clean under AddressSanitizer and ThreadSanitizer (Linux,
macOS), AddressSanitizer (Windows), Valgrind (Linux) and `leaks` (macOS). To check the
test itself, five faults were put into the store one at a time; it found all five.

Long runs of the app, with the lowest memory use of the first and last third:

| Items | macOS | Linux | Windows |
|------:|-------|-------|---------|
| 10,000, 2 hours | 253 to 240 MB, 1,682 cycles | 510 to 550 MB, 1,568 cycles | See below |
| 100,000 | 404 to 383 MB, 30 minutes | 1,215 to 1,071 MB, 90 minutes | 973 to 899 MB, 30 minutes |

Linux failed its first 30-minute run with 100,000 items (1,182 to 1,409 MB). Garbage
collection moves its memory by hundreds of megabytes, so that run was too short.

With 10,000 items on Windows, the 2-hour run failed: 502 to 727 MB. It measured memory
that was waiting for garbage collection. The script now asks WebView2 to collect garbage
before each measurement. In a run with that change, the lowest memory use was 571 MB in
minutes 10 to 20 and 597 MB in minutes 40 to 48, and the JS heap kept returning to about
50 MB. A second run of 39 minutes stayed at 594 MB. A full 2-hour run with this change is still
to be done.

### Phase 6: packages and release (done)

| ID | Change | Tests |
|----|--------|-------|
| G33 | Use the icon set (`box`, `graphite`) in the packages and the web page | B2 |
| G34 | Release workflow with all packages and checksums | B3 |
| G35 | Install and start test for each package | B3 |
| G36 | Update README, `architecture.md`, `tdd.md` and `requirements.md` | Review |

Built and tested by hand, each with install, start, add an item, uninstall:

| Package | Tested on |
|---------|-----------|
| Universal `.dmg` | macOS 15.7, Apple Silicon |
| `-setup.exe` | Windows 10 |
| `.deb` and `.AppImage`, x64 | Clean Ubuntu 22.04, 24.04 and 26.04 (containers) |

The release workflow made v0.3.0. It installed and started every package first: the `.dmg` on
Apple Silicon and Intel, the `-setup.exe` on Windows, the `.deb` and `.AppImage` on Ubuntu
22.04 and 24.04 (x64) and 24.04 (arm64). The AppImage expects the graphics libraries (Mesa)
that every desktop system has.

### Phase 7: agent interface (done)

G52 to G57, with their tests, are in [Agent interface](05-agent-interface.md#7-work-and-tests).

## 3. Risks

| Risk | Likely effect | Response |
|------|---------------|----------|
| Web views behave differently | Bugs on one system only | Early spike; end-to-end tests on all three |
| Virtual rows break drag and drop or keyboard use | Worse usability | Written tests first (E6); fixed row height |
| A parent is renamed after its child was archived | Restore goes to the root | Warning, as today; no data is lost |
| Unsigned packages scare users | Fewer installs | README steps; buy certificates later |
| The server runs on the same folder | Competing writes | `rev` check on our side; backups on both |

## 4. Definition of done

- Every R and T item is fixed or listed as a known limitation.
- All tests pass on macOS, Windows and Linux, including the release runs.
- Budgets are met at 10,000 items. Any miss at 100,000 is documented.
- Files saved by the app open in the server and in Chrome, and the reverse.
- Each package was installed and started on a clean system.
