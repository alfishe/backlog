# Opening an item, and notes

Two additions to the page. They work in all versions: browser, server and desktop.

| Part | Status |
|------|--------|
| Opening an item (F1) | built |
| Notes (F2) | built |

## 1. Opening an item (F1)

**Problem.** A search finds a project, but the list then shows only the matching part of it. To see
everything in the project, a person had to clear the filters and find the project again.

**Target.** A click on any title opens that item: only what is in it, all of it, whatever the filters
were. This works at every level, also for an item without sub-items.

```mermaid
stateDiagram-v2
    Backlog --> Item: click a title (filters are put aside)
    Item --> Item: click a title inside, or a step of the path
    Item --> Parent: Esc
    Parent --> Backlog: Esc at the top level
    Item --> Backlog: click "Backlog" in the path (filters come back)
```

| Rule | Reason |
|------|--------|
| Filters and search start empty in an opened item, and can be used inside it | The point is to see everything |
| They come back on the way out, and the item that was open is marked for a moment | The person goes on where they were |
| Everything inside is expanded at first. Collapsing there does not change the main list | Both views have their own use |
| The top shows the path, status, priority, progress, tags, details and notes | No dialog is needed to read |
| `n` and "New sub-item" add to the opened item; at level 4 there is no such button | A new item belongs to what is on screen |
| A double click still edits. The first click waits 250 ms for it | Editing worked like this before |
| Enter on a focused title opens it | REQ-NF-005 |

**IDs change** when a title or parent changes. The page keeps the IDs of the whole path. After a
rename it follows the new ID. If the item is gone, the nearest parent that still exists is opened, or
the whole backlog.

Agents use `view.set {open: id}` and get `opened` from `view.get`; an empty ID goes back.

Code: `openedItem`, `parentsOf`, `flattenRows` (`level`, `open`) in `web/helpers.jsx`; `openItem` in
`web/app.jsx`; `OpenedItem`, `Breadcrumbs` in `web/tree.jsx`.

## 2. Notes (F2)

**Problem.** The details say what an item is. What happened to it (tried, measured, agreed,
waiting for) has no place: written into the details it buries them, and nobody knows when it was added.

**Target.** Any item at any level can have notes: short texts with the time they were added, newest
first on screen. Notes are optional, and items without them look as before.

| Considered | Decision |
|------------|----------|
| A second free text field | No. It has the same problem as the details: no times, and it is rewritten all the time |
| Notes as sub-items | No. They would count as work, need a status, and use up a level |
| Rows in the HISTORY table | No. The history can be compacted, and holds one line per change |
| **A list of dated notes on the item** | Yes. It moves, is archived and is restored with the item |

### In the file

Notes follow the details as a nested quote. A line with the time starts each one:

```markdown
- [/] [P1] Fix the ship teleport
  > What should happen
  >> **2026-12-24T17:50:03Z**
  >> Tried a larger radius: no difference.
  >> **2026-12-24T19:12:40Z**
  >> Cause found, see docs/95.
```

- Details cannot be confused with notes: a quote inside the details is saved as `> >`, with a space.
- `>>` without a time line before it stays a part of the details, as before.
- A note's own line that looks like a time line is saved with a backslash in front.
- **Version 0.3.0 and older** show notes at the end of the details. Nothing is lost, but once such a
  version saves the file, they stay there as text.

### On screen

| Place | What it offers |
|-------|----------------|
| Item dialog (new, sub-item, edit) | A field for a new note, saved with the item; the existing ones, each with a button to remove it |
| Opened item | All notes, and a field to add one at once |
| Row | A mark with the number of notes |
| Archived item (read-only dialog) | The notes, without changes |
| Search | Finds text in notes, too |

Confirmation dialogs get no notes field: they ask one question. The reason for `blocked` keeps its
own field, because it describes the present state.

### For agents

`items.add` takes `note`, `items.edit` takes `add_note` and `remove_notes` (times). `items.get` and
`archive.get` return all notes, lists only `note_count`. Adding a note writes `note` to the history.

```mermaid
flowchart LR
    D["Dialog"] --> N["item.notes = [{at, text}]"]
    O["Opened item"] --> N
    A["Agent: add_note"] --> N
    N --> F["backlog.md, archive.md"]
    N --> S["Search, mark in the row"]
```

Two notes in the same second get different times, so the time identifies a note within its item.

## 3. Tests

| ID | What is checked | Where |
|----|-----------------|-------|
| F1 | Rows, levels and the nearest parent | `web/test/tree.test.js` |
| F1 | Search, open at levels 1 to 4, add, rename, Escape, filters back; deleting what is open | `src-tauri/e2e/app.test.js` |
| F2 | Random notes survive save and load; hostile and look-alike text; old files are unchanged | `web/test/parser.test.js` |
| F2 | Dialog, opened item, search, archive and restore, checked in the file | `src-tauri/e2e/app.test.js` |
| F2 | Agent methods | `web/test/agent.test.js`, `src-tauri/e2e/agent.test.js` |
