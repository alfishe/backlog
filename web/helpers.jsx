// Shared helpers, status definitions, filter engine, icons.

const STATUSES = [
  { key: "open",        glyph: "[ ]", label: "Open" },
  { key: "in-progress", glyph: "[/]", label: "In progress" },
  { key: "blocked",     glyph: "[!]", label: "Blocked" },
  { key: "postponed",   glyph: "[>]", label: "Postponed" },
  { key: "done",        glyph: "[x]", label: "Done" },
  { key: "cancelled",   glyph: "[-]", label: "Cancelled" }
];
const STATUS_BY_KEY = Object.fromEntries(STATUSES.map(s => [s.key, s]));
const STATUS_ORDER = STATUSES.map(s => s.key);

const PRIORITIES = ["P0", "P1", "P2", "P3"];

// ---- date helpers ----
function parseDate(s) { return s ? new Date(s + "T12:00:00Z") : null; }
function daysBetween(a, b) { return Math.round((a - b) / 86400000); }
function isOverdue(item) {
  if (!item.due || item.status === "done" || item.status === "cancelled") return false;
  return parseDate(item.due) < new Date();
}
function dueRelative(item) {
  if (!item.due) return null;
  const d = daysBetween(parseDate(item.due), new Date());
  if (d < 0) return `${-d}d overdue`;
  if (d === 0) return "today";
  if (d === 1) return "tomorrow";
  if (d < 7) return `in ${d}d`;
  if (d < 30) return `in ${Math.round(d/7)}w`;
  return item.due;
}
function fmtTimestamp(iso) {
  if (!iso) return "—";
  const d    = new Date(iso);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60)       return "just now";
  if (diff < 3600)     return `${Math.round(diff/60)}m ago`;
  if (diff < 86400)    return `${Math.round(diff/3600)}h ago`;
  if (diff < 86400*7)  return `${Math.round(diff/86400)}d ago`;
  return d.toISOString().slice(0, 10);
}
function fmtBytes(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1024*1024) return `${(b/1024).toFixed(1)} KB`;
  return `${(b/1024/1024).toFixed(2)} MB`;
}
const fmtRelative = fmtTimestamp;
function fmtShortDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  return `${months[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

// ---- tree helpers ----
function walkTree(items, fn, depth = 0, parent = null) {
  for (const it of items) {
    fn(it, depth, parent);
    if (it.children?.length) walkTree(it.children, fn, depth + 1, it);
  }
}
function findItem(items, id) {
  for (const it of items) {
    if (it.id === id) return it;
    if (it.children?.length) {
      const f = findItem(it.children, id);
      if (f) return f;
    }
  }
  return null;
}
function allTags(items) {
  const counts = new Map();
  walkTree(items, it => (it.tags || []).forEach(t => counts.set(t, (counts.get(t) || 0) + 1)));
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
}
function countAll(items) {
  let n = 0; walkTree(items, () => n++); return n;
}
function countByStatus(items) {
  const c = Object.fromEntries(STATUSES.map(s => [s.key, 0]));
  walkTree(items, it => { c[it.status] = (c[it.status] || 0) + 1; });
  return c;
}

// ---- edits ----
// The tree is never changed in place. An edit copies only the lists on the way to the
// item; everything else stays the same object, so results cached for it stay valid.

// Replace the list that contains the item. `change(list, index)` returns the new list,
// or the same one for no change.
function editList(items, id, change) {
  const i = items.findIndex(it => it.id === id);
  if (i >= 0) return change(items, i);
  for (let k = 0; k < items.length; k++) {
    const kids = items[k].children;
    if (!kids?.length) continue;
    const next = editList(kids, id, change);
    if (next !== kids) return replaceAt(items, k, { ...items[k], children: next });
  }
  return items;
}

function replaceAt(list, i, value) {
  const copy = list.slice();
  copy[i] = value;
  return copy;
}

const editItem   = (items, id, change) => editList(items, id, (list, i) => replaceAt(list, i, change(list[i])));
const removeItem = (items, id) => editList(items, id, (list, i) => list.filter((_, k) => k !== i));

// Swap with the nearest sibling on screen. dir: -1 up, +1 down. In a list sorted by priority
// that is one of the same priority. matches: the items a filter shows, null means all.
function moveItem(items, id, dir, { byPriority = false, matches = null } = {}) {
  return editList(items, id, (list, i) => {
    const skip = it => (byPriority && it.priority !== list[i].priority) || (matches && !matches.has(it));
    let j = i + dir;
    while (list[j] && skip(list[j])) j += dir;
    return list[j] ? replaceAt(replaceAt(list, i, list[j]), j, list[i]) : list;
  });
}

// A tag as a row shows it: of a UUID only the first part, there is no room for more.
const shortTag = tag => tag.replace(/([0-9a-f]{8})(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '$1');

// ---- notes: [{ at, text }], oldest first ----

// The list with one more note. `at` identifies a note in its item, so it is never there twice.
function withNote(notes, text, now = Date.now()) {
  const list = notes || [];
  text = (text || '').replace(/\r\n?/g, '\n').trim();
  if (!text) return list;
  const last = Math.max(0, ...list.map(n => Date.parse(n.at)));
  const at = new Date(Math.max(now, last + 1000)).toISOString().slice(0, 19) + 'Z';
  return [...list, { at, text }];
}

// ---- filter, sort, and the rows to show ----

const searchTexts = new WeakMap();
function searchText(it) {
  let text = searchTexts.get(it);
  if (text === undefined) {
    text = [it.title, it.body, it.reason, ...(it.tags || []), ...(it.notes || []).map(n => n.text)].filter(Boolean).join(" ").toLowerCase();
    searchTexts.set(it, text);
  }
  return text;
}

// The items a filter shows, each with whether it matches itself: parents of matches are
// shown too. null means that there is no filter.
function matchItems(items, f) {
  const q = f.text?.trim().toLowerCase();
  if (!q && !f.statuses?.length && !f.priorities?.length && !f.tags?.length && !f.dueRange) return null;
  function matches(it) {
    if (f.statuses?.length && !f.statuses.includes(it.status)) return false;
    if (f.priorities?.length && !f.priorities.includes(it.priority)) return false;
    if (f.tags?.length && !(it.tags || []).some(t => f.tags.includes(t))) return false;
    if (f.dueRange) {
      const overdue = isOverdue(it);
      const d = it.due ? daysBetween(parseDate(it.due), new Date()) : null;
      if (f.dueRange === "overdue" && !overdue) return false;
      if (f.dueRange === "today"   && !(d === 0)) return false;
      if (f.dueRange === "week"    && !(d !== null && d >= 0 && d <= 7)) return false;
      if (f.dueRange === "month"   && !(d !== null && d >= 0 && d <= 30)) return false;
    }
    return !q || searchText(it).includes(q);
  }
  const shown = new Map();
  (function add(list) {
    let any = false;
    for (const it of list) {
      const inside = it.children?.length ? add(it.children) : false;
      const self = matches(it);
      if (self || inside) { shown.set(it, self); any = true; }
    }
    return any;
  })(items);
  return shown;
}

const sortedLists = new WeakMap();
function sortByPriority(list) {
  let sorted = sortedLists.get(list);
  if (!sorted) {
    const rank = it => PRIORITIES.indexOf(it.priority);
    const inOrder = list.every((it, i) => i === 0 || rank(list[i - 1]) <= rank(it));
    sorted = inOrder ? list : list.slice().sort((a, b) => rank(a) - rank(b));
    sortedLists.set(list, sorted);
  }
  return sorted;
}

// Parents of an item from the top, without the item. null if there is no such item.
function parentsOf(items, id) {
  for (const it of items) {
    if (it.id === id) return [];
    const below = it.children?.length ? parentsOf(it.children, id) : null;
    if (below) return [it, ...below];
  }
  return null;
}

// What to show when one item is opened: `path` has its ID after those of its parents. If the
// item is gone, the nearest parent that is still there. null means the whole backlog.
function openedItem(entries, path) {
  for (let i = (path?.length || 0) - 1; i >= 0; i--) {
    const parents = parentsOf(entries, path[i]);
    if (parents) return { item: findItem(entries, path[i]), parents };
  }
  return null;
}

// The visible rows from top to bottom, as one flat list. `level` is that of the entries, from 1.
// `open` tells whether items are expanded unless expandedMap says something else.
function flattenRows(entries, { matches = null, byPriority = false, topOnly = false, searching = false, expandedMap = {}, level = 1, open = false } = {}) {
  const rows = [];
  (function add(list, depth) {
    if (byPriority) list = sortByPriority(list);
    if (matches) list = list.filter(it => matches.has(it));
    const total = {}, before = {}; // siblings an item can change places with, see moveItem
    const group = it => byPriority ? it.priority : 'all';
    for (const it of list) total[group(it)] = (total[group(it)] || 0) + 1;
    for (const item of list) {
      const n = before[group(item)] || 0;
      before[group(item)] = n + 1;
      const kids = topOnly ? [] : item.children || [];
      const hasChildren = matches ? kids.some(it => matches.has(it)) : kids.length > 0;
      const match = matches ? matches.get(item) : true;
      // A parent that is shown only for its children is always open while searching.
      const expanded = (expandedMap[item.id] ?? (open || !item.collapsed)) || (searching && !match && hasChildren);
      rows.push({
        item, depth, level: level + depth, expanded, hasChildren, dimmed: searching && !match,
        canMoveUp: n > 0, canMoveDown: n < total[group(item)] - 1,
      });
      if (expanded && hasChildren) add(kids, depth + 1);
    }
  })(entries, 0);
  return rows;
}

// ---- status visuals (4 styles, switchable via Tweaks) ----
// styles: "flat" (minimal monochrome SVG, inherits status color),
//         "ascii" (original [/], [x] etc),
//         "color" (filled colored icons, ChatGPT-style — green check, red blocked, etc),
//         "emoji" (expressive native emoji — ✅ 🚧 ⏸ etc)

// Self-contained color palette for the "color" style — does NOT inherit currentColor.
const STATUS_COLORS = {
  "open":        { stroke: "oklch(0.62 0.01 70)",  fill: "transparent" },
  "in-progress": { stroke: "oklch(0.55 0.16 230)", fill: "oklch(0.62 0.16 230)" },
  "blocked":     { stroke: "oklch(0.50 0.20 28)",  fill: "oklch(0.62 0.20 28)"  },
  "postponed":   { stroke: "oklch(0.55 0.13 290)", fill: "oklch(0.65 0.13 290)" },
  "done":        { stroke: "oklch(0.48 0.16 145)", fill: "oklch(0.60 0.16 145)" },
  "cancelled":   { stroke: "oklch(0.55 0.01 70)",  fill: "oklch(0.65 0.01 70)"  },
};

// Expressive emoji pack — chosen for clarity at small sizes (avoid round colored dots).
const STATUS_EMOJI = {
  "open":        "⬜",
  "in-progress": "✏️",
  "blocked":     "🚧",
  "postponed":   "⏸️",
  "done":        "✅",
  "cancelled":   "❌",
};

// Context so every StatusIcon in the tree picks up the current style automatically.
const StatusStyleContext = React.createContext("flat");

function StatusIcon({ status, style, size = 14 }) {
  const ctx = React.useContext(StatusStyleContext);
  style = style || ctx || "flat";
  if (style === "ascii") {
    return <span className={`glyph-ascii status-${status}`}>{STATUS_BY_KEY[status].glyph}</span>;
  }
  if (style === "color") {
    return <ColorStatusIcon status={status} size={size}/>;
  }
  if (style === "emoji") {
    return <span className="glyph-emoji" style={{ fontSize: size + 2, lineHeight: 1 }}>{STATUS_EMOJI[status]}</span>;
  }
  // flat — minimalistic SVG icons (square family, no circles)
  const c = "currentColor";
  const wrap = (children) => (
    <svg width={size + 2} height={size + 2} viewBox="0 0 16 16" className={`glyph-flat status-${status}`}>
      {children}
    </svg>
  );
  switch (status) {
    case "open":
      // empty square outline
      return wrap(<rect x="2.5" y="2.5" width="11" height="11" rx="2" fill="none" stroke={c} strokeWidth="1.4"/>);
    case "in-progress":
      // half-filled square (left filled)
      return wrap(<>
        <rect x="2.5" y="2.5" width="11" height="11" rx="2" fill="none" stroke={c} strokeWidth="1.4"/>
        <path d="M3.5 3.5 H8 V12.5 H3.5 Z" fill={c}/>
      </>);
    case "blocked":
      // filled square with horizontal bar (no entry)
      return wrap(<>
        <rect x="2.5" y="2.5" width="11" height="11" rx="2" fill={c}/>
        <rect x="4.5" y="7.2" width="7" height="1.6" rx="0.5" fill="white"/>
      </>);
    case "postponed":
      // square with right-pointing chevron (deferred)
      return wrap(<>
        <rect x="2.5" y="2.5" width="11" height="11" rx="2" fill="none" stroke={c} strokeWidth="1.4"/>
        <polyline points="6,5.5 9,8 6,10.5" fill="none" stroke={c} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
      </>);
    case "done":
      // filled square with checkmark
      return wrap(<>
        <rect x="2.5" y="2.5" width="11" height="11" rx="2" fill={c}/>
        <polyline points="5,8 7,10.2 11,5.8" fill="none" stroke="white" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/>
      </>);
    case "cancelled":
      // outlined square with single clean diagonal slash
      return wrap(<>
        <rect x="2.5" y="2.5" width="11" height="11" rx="2" fill="none" stroke={c} strokeWidth="1.4"/>
        <line x1="3.5" y1="12.5" x2="12.5" y2="3.5" stroke={c} strokeWidth="1.6" strokeLinecap="round"/>
      </>);
    default: return null;
  }
}

// ---- color status icons (ChatGPT / Linear / GitHub style) ----
// Filled circles with semantic colors and white glyphs. Self-coloring,
// not affected by currentColor — looks good on any background.
function ColorStatusIcon({ status, size = 14 }) {
  const c = STATUS_COLORS[status] || STATUS_COLORS.open;
  const w = size + 2;
  const cx = 8, cy = 8, r = 6.4;

  switch (status) {
    case "open":
      // empty circle — thin gray ring
      return (
        <svg width={w} height={w} viewBox="0 0 16 16" className={`glyph-color status-${status}`}>
          <circle cx={cx} cy={cy} r={r} fill="none" stroke={c.stroke} strokeWidth="1.5"/>
        </svg>
      );

    case "in-progress":
      // half-filled pie (clockwise 50%) — Linear-style "in progress"
      return (
        <svg width={w} height={w} viewBox="0 0 16 16" className={`glyph-color status-${status}`}>
          <circle cx={cx} cy={cy} r={r} fill="none" stroke={c.fill} strokeWidth="1.5"/>
          <path d={`M 8 1.6 A 6.4 6.4 0 0 1 8 14.4 Z`} fill={c.fill}/>
        </svg>
      );

    case "blocked":
      // red filled circle with white horizontal bar
      return (
        <svg width={w} height={w} viewBox="0 0 16 16" className={`glyph-color status-${status}`}>
          <circle cx={cx} cy={cy} r={r} fill={c.fill}/>
          <rect x="4.6" y="7.2" width="6.8" height="1.6" rx="0.8" fill="white"/>
        </svg>
      );

    case "postponed":
      // purple filled circle with white right-chevron
      return (
        <svg width={w} height={w} viewBox="0 0 16 16" className={`glyph-color status-${status}`}>
          <circle cx={cx} cy={cy} r={r} fill={c.fill}/>
          <polyline points="6.4,5.4 9.4,8 6.4,10.6" fill="none" stroke="white" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
      );

    case "done":
      // green filled circle with white check
      return (
        <svg width={w} height={w} viewBox="0 0 16 16" className={`glyph-color status-${status}`}>
          <circle cx={cx} cy={cy} r={r} fill={c.fill}/>
          <polyline points="5,8.2 7.2,10.3 11,5.9" fill="none" stroke="white" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
      );

    case "cancelled":
      // gray filled circle with white X
      return (
        <svg width={w} height={w} viewBox="0 0 16 16" className={`glyph-color status-${status}`}>
          <circle cx={cx} cy={cy} r={r} fill={c.fill}/>
          <g stroke="white" strokeWidth="1.6" strokeLinecap="round">
            <line x1="5.6" y1="5.6" x2="10.4" y2="10.4"/>
            <line x1="10.4" y1="5.6" x2="5.6" y2="10.4"/>
          </g>
        </svg>
      );
    default: return null;
  }
}

// ---- icons (inline SVG) ----
const Icon = ({ name, size = 14 }) => {
  const paths = {
    chevron: <polyline points="5,8 10,13 15,8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>,
    chevronRight: <polyline points="8,5 13,10 8,15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>,
    plus: <g stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><line x1="10" y1="4" x2="10" y2="16"/><line x1="4" y1="10" x2="16" y2="10"/></g>,
    search: <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="9" cy="9" r="5"/><line x1="13" y1="13" x2="17" y2="17"/></g>,
    drag: <g fill="currentColor"><circle cx="7" cy="5" r="1.2"/><circle cx="13" cy="5" r="1.2"/><circle cx="7" cy="10" r="1.2"/><circle cx="13" cy="10" r="1.2"/><circle cx="7" cy="15" r="1.2"/><circle cx="13" cy="15" r="1.2"/></g>,
    trash: <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M5 6h10M8 6V4h4v2M6 6l1 10h6l1-10"/></g>,
    cog: <g fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="10" cy="10" r="2.6"/><path d="M10 2v2M10 16v2M2 10h2M16 10h2M4.3 4.3l1.4 1.4M14.3 14.3l1.4 1.4M4.3 15.7l1.4-1.4M14.3 5.7l1.4-1.4"/></g>,
    list: <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><line x1="6" y1="6" x2="16" y2="6"/><line x1="6" y1="10" x2="16" y2="10"/><line x1="6" y1="14" x2="16" y2="14"/><circle cx="3.5" cy="6" r="0.6" fill="currentColor"/><circle cx="3.5" cy="10" r="0.6" fill="currentColor"/><circle cx="3.5" cy="14" r="0.6" fill="currentColor"/></g>,
    note: <path d="M4 4h12v9H9l-3.5 3v-3H4z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>,
    check: <polyline points="4,10 8,14 16,5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>,
    download: <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3v10M5 9l5 5 5-5M3 17h14"/></g>,
    upload: <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10 16V4M5 9l5-5 5 5M3 17h14"/></g>,
    save: <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"><path d="M4 4h9l3 3v9H4z"/><path d="M7 4v4h6V4M7 16v-5h6v5"/></g>,
    refresh: <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M3 10a7 7 0 0 1 12-5l2 2"/><path d="M17 4v3h-3"/><path d="M17 10a7 7 0 0 1-12 5l-2-2"/><path d="M3 16v-3h3"/></g>,
    warn: <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3l8 14H2z"/><line x1="10" y1="8" x2="10" y2="12"/><circle cx="10" cy="14.5" r="0.6" fill="currentColor"/></g>,
    eye: <g fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M2 10s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5z"/><circle cx="10" cy="10" r="2"/></g>,
    folder: <path d="M3 15V5h5l2 2h7v8z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>,
    archive: <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"><rect x="3" y="5" width="14" height="3"/><path d="M4 8v9h12V8"/><line x1="8" y1="11" x2="12" y2="11"/></g>,
    edit: <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M4 14v2h2l8-8-2-2-8 8z"/><path d="M12 4l2 2"/></g>,
    addChild: <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M5 4v6a3 3 0 0 0 3 3h4"/><line x1="14" y1="13" x2="14" y2="17"/><line x1="12" y1="15" x2="16" y2="15"/></g>,
    copy: <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="7" y="3" width="10" height="12" rx="1.5"/><path d="M13 17H4a1 1 0 0 1-1-1V6"/></g>,
    sun: <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><circle cx="10" cy="10" r="3.2"/><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4"/></g>,
    moon: <path d="M15.5 12.2A6 6 0 0 1 7.8 4.5a6.2 6.2 0 1 0 7.7 7.7z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>,
    monitor: <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="14" height="9.5" rx="1.5"/><path d="M8 17h4M10 13.5V17"/></g>,
    statusDots: <g fill="currentColor"><circle cx="5" cy="10" r="1.6"/><circle cx="10" cy="10" r="1.6"/><circle cx="15" cy="10" r="1.6"/></g>
  };
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" style={{ display: "inline-block", verticalAlign: "middle", flexShrink: 0 }}>
      {paths[name]}
    </svg>
  );
};

// --- Progress (completion %) ---
// Quantized to 0/25/50/75/100 — coarse on purpose; tasks are rarely "73% done".
const PROGRESS_STEPS = [0, 25, 50, 75, 100];
function snapProgress(p) {
  if (p == null || isNaN(p)) return 0;
  if (p <= 0) return 0;
  if (p >= 100) return 100;
  // round to nearest 25
  return Math.round(p / 25) * 25;
}
// Effective progress: done is always 100 regardless of stored value;
// cancelled returns null (don't render).
function progressFor(item) {
  if (item.status === "done") return 100;
  if (item.status === "cancelled") return null;
  return snapProgress(item.progress ?? 0);
}
// When progress should be visible inline. Done shows nothing (line-through is enough).
// Open shows only if user explicitly set >0.
function shouldShowProgress(item) {
  if (item.status === "cancelled") return false;
  if (item.status === "done") return false;
  if (item.status === "open") return (item.progress ?? 0) > 0;
  return true; // in-progress, blocked, postponed (always visible, including at 100%)
}
// Click to advance through 0/25/50/75/100, wrapping.
function cycleProgress(p) {
  const i = PROGRESS_STEPS.indexOf(snapProgress(p));
  return PROGRESS_STEPS[(i + 1) % PROGRESS_STEPS.length];
}

// 4-segment gauge (visual representation of 0/25/50/75/100).
// 0 = empty, 100 = all 4 filled.
function ProgressGauge({ value, onClick, interactive = false, size = "sm", inRow = false }) {
  const v = snapProgress(value);
  const filled = v / 25; // 0..4
  const segs = [0, 1, 2, 3].map(i => i < filled);
  return (
    <span
      className={`gauge ${interactive ? "gauge-interactive" : ""} gauge-${size} gauge-v-${v}`}
      onClick={onClick}
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      {...{ [inRow ? 'data-hint' : 'title']: `${v}% complete${interactive ? " — click to change" : ""}` }}
      aria-label={`Progress ${v} percent`}
    >
      {segs.map((on, i) => (
        <span key={i} className={`gauge-seg ${on ? "on" : ""}`}/>
      ))}
      <span className="gauge-num">{v}%</span>
    </span>
  );
}

// ---- Markdown and the HTML of the text editor ----
// Text that nobody touched has to survive HTML and back: the editor converts all of it after
// each key. What has no HTML form here, such as "> quote", stays plain text.
const MarkdownUtils = {
  toHtml(md) {
    if (!md) return '';
    // Quotes too: link and image addresses end up inside attributes.
    const lines = md.replace(/\r\n?/g, '\n').replace(/\0/g, '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').split('\n');
    let html = '', i = 0;
    const isRow  = (line) => /^\|.*\|\s*$/.test(line || '');
    const isRule = (line) => /^\|[-:| ]*-[-:| ]*\|\s*$/.test(line || '');
    const fenceEnd = (at) => /^```[^`]*$/.test(lines[at]) ? lines.findIndex((line, j) => j > at && /^```\s*$/.test(line)) : -1;
    const startsBlock = (at) => /^#{1,3} \S/.test(lines[at]) || LIST_LINE.test(lines[at]) || fenceEnd(at) > 0
      || (isRow(lines[at]) && isRule(lines[at + 1]));

    while (i < lines.length) {
      if (!lines[i].trim()) { i++; continue; }
      // Remember that there was no empty line before this block.
      const tight = i > 0 && lines[i - 1].trim() ? ' data-tight="1"' : '';
      const heading = lines[i].match(/^(#{1,3}) (.*\S)\s*$/);
      const end = fenceEnd(i);
      if (heading) {
        const tag = `h${heading[1].length}`;
        html += `<${tag}${tight}>${this._inline(heading[2])}</${tag}>`;
        i++;
      } else if (end > 0) {
        html += `<pre class="rte-code-block" data-lang="${lines[i].slice(3).trim()}"${tight}><code>${lines.slice(i + 1, end).join('\n')}</code></pre>`;
        i = end + 1;
      } else if (isRow(lines[i]) && isRule(lines[i + 1])) {
        const row = (line, tag) => `<tr>${splitRow(line).map(c => `<${tag}>${this._inline(c)}</${tag}>`).join('')}</tr>`;
        html += `<table class="rte-table" data-rule="${lines[i + 1].trim()}"${tight}><thead>${row(lines[i], 'th')}</thead><tbody>`;
        for (i += 2; isRow(lines[i]); i++) html += row(lines[i], 'td');
        html += '</tbody></table>';
      } else if (LIST_LINE.test(lines[i])) {
        const first = i;
        while (i < lines.length && (LIST_LINE.test(lines[i]) || (/^\s+\S/.test(lines[i]) && lines[i].trim()))) i++;
        html += this._lists(lines.slice(first, i), tight);
      } else {
        const first = i++;
        while (i < lines.length && lines[i].trim() && !startsBlock(i)) i++;
        html += `<p${tight}>${this._inline(lines.slice(first, i).join('\n'))}</p>`;
      }
    }
    return html;
  },

  // Lines of list items and of text that continues them.
  _lists(lines, tight) {
    const items = [];
    for (const line of lines) {
      const m = line.match(LIST_LINE);
      if (m) items.push({ indent: m[1].replace(/\t/g, '    ').length, number: m[2].length > 1 ? parseInt(m[2]) : null, width: m[1].length + m[2].length + 1, text: m[3] });
      else {
        const last = items[items.length - 1];
        last.text += '\n' + line.slice(Math.min(last.width, line.search(/\S/)));
      }
    }
    let i = 0;
    const list = (indent, extra) => {
      let html = '';
      while (i < items.length && items[i].indent >= indent) {
        const { number } = items[i];
        const tag = number === null ? 'ul' : 'ol';
        html += `<${tag}${number > 1 || number === 0 ? ` start="${number}"` : ''}${extra}>`;
        while (i < items.length && items[i].indent >= indent && (items[i].number === null) === (number === null)) {
          const item = items[i++];
          html += `<li>${this._inline(item.text)}`;
          if (items[i]?.indent > item.indent) html += list(item.indent + 1, '');
          html += '</li>';
        }
        html += `</${tag}>`;
        extra = ' data-tight="1"'; // another kind of list follows at once
      }
      return html;
    };
    return list(0, tight);
  },

  _inline(text) {
    // Finished pieces are put aside, so that nothing in code or addresses is taken for formatting.
    const kept = [];
    const keep = (html) => `\0${kept.push(html) - 1}\0`;
    return text
      .replace(/`([^`\n]+)`/g, (_, code) => keep(`<code class="rte-inline-code">${code}</code>`))
      .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, src) => keep(`<img src="${src}" alt="${alt}" class="rte-img">`))
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) => keep(`<a href="${url}" target="_blank" rel="noopener">`) + label + keep('</a>'))
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(?<![_\w])__(.+?)__(?![_\w])/g, '<strong>$1</strong>')
      .replace(/(?<![*\w])\*([^*\s](?:[^*\n]*[^*\s])?)\*(?![*\w])/g, '<em>$1</em>')
      .replace(/(?<![_\w])_([^_\s](?:[^_\n]*[^_\s])?)_(?![_\w])/g, '<em>$1</em>')
      .replace(/\n/g, '<br>')
      .replace(/\0(\d+)\0/g, function restore(_, n) { return kept[n].replace(/\0(\d+)\0/g, restore); });
  },

  toMarkdown(html) {
    if (!html) return '';
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return this._blocks(doc.body).trimEnd();
  },

  _isBlock: (node) => /^(P|DIV|H[1-6]|UL|OL|PRE|TABLE|BLOCKQUOTE|SECTION|ARTICLE)$/.test(node.nodeName),

  _blocks(root) {
    let md = '', last = null, run = '';
    const add = (text, tag, tight) => {
      if (!text.trim()) return;
      // Two of a kind would become one without the empty line.
      if (md) md += tight && tag !== last ? '\n' : '\n\n';
      md += text;
      last = tag;
    };
    const flush = (tight) => {
      add(run.replace(/^\s*\n/, '').trimEnd().replace(/\n\s*\n(\s*\n)+/g, '\n\n'), 'P', tight);
      run = '';
    };
    const walk = (parent) => {
      for (const node of parent.childNodes) {
        if (!this._isBlock(node)) { run += this._inlineMd(node); continue; }
        const tag = node.nodeName, tight = !!node.dataset.tight;
        if (tag === 'DIV' && ![...node.children].some(this._isBlock)) {
          // Editors make one of these for each line.
          if (run && !run.endsWith('\n')) run += '\n';
          run += this._inlineMd(node).replace(/\n$/, '') + '\n';
          continue;
        }
        flush();
        if (tag === 'UL' || tag === 'OL') add(this._listMd(node), tag, tight);
        else if (tag === 'PRE') add('```' + (node.dataset.lang || '') + '\n' + this._codeText(node) + '\n```', tag, tight);
        else if (tag === 'TABLE') add(this._tableMd(node), tag, tight);
        else if (/^H/.test(tag)) {
          const text = this._inlineMd(node).replace(/\s*\n\s*/g, ' ').trim();
          if (text) add('#'.repeat(Math.min(3, tag[1])) + ' ' + text, tag, tight);
        } else { walk(node); flush(tight); }
      }
    };
    walk(root);
    flush();
    return md;
  },

  _listMd(list) {
    const lines = [];
    let number = list.nodeName === 'OL' ? parseInt(list.getAttribute('start') ?? 1) || 0 : null;
    let marker = '- ';
    const indented = (text) => text.split('\n').map(line => ' '.repeat(marker.length) + line);
    for (const node of list.childNodes) {
      // Editors also put a nested list next to the items instead of into one.
      if (/^[UO]L$/.test(node.nodeName)) { lines.push(...indented(this._listMd(node))); continue; }
      if (node.nodeName !== 'LI') continue;
      let text = '';
      const below = [];
      const walk = (parent) => {
        for (const child of parent.childNodes) {
          if (/^[UO]L$/.test(child.nodeName)) below.push(child);
          else if (this._isBlock(child)) {
            if (text && !text.endsWith('\n')) text += '\n';
            if (child.nodeName === 'PRE') text += this._codeText(child); else walk(child);
            text += '\n';
          } else text += this._inlineMd(child);
        }
      };
      walk(node);
      text = text.trim().replace(/\n\s*\n/g, '\n');
      if (!text && !below.length) continue;
      if (number !== null) marker = `${number++}. `;
      const [first, ...rest] = text.split('\n');
      lines.push(marker + first, ...rest.flatMap(indented));
      for (const child of below) lines.push(...indented(this._listMd(child)));
    }
    return lines.filter(line => line.trim()).join('\n');
  },

  _inlineMd(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent.replace(/[ \t]*\n[ \t]*/g, ' ');
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const inner = () => [...node.childNodes].map(child => this._inlineMd(child)).join('');
    // Markers must touch the text: "** a**" is not bold.
    const wrap = (mark) => inner().replace(/^(\s*)([^]*?)(\s*)$/, (_, before, text, after) => before + (text && mark + text + mark) + after);
    switch (node.nodeName) {
      case 'STRONG': case 'B': return wrap('**');
      case 'EM': case 'I':     return wrap('*');
      case 'CODE':             return node.textContent && `\`${node.textContent}\``;
      case 'A':                return `[${inner()}](${node.getAttribute('href') || ''})`;
      case 'IMG':              return `![${node.getAttribute('alt') || ''}](${node.getAttribute('src') || ''})`;
      case 'BR':               return '\n';
      default:                 return inner();
    }
  },

  _codeText(node) {
    let text = '';
    (function walk(parent) {
      for (const child of parent.childNodes) {
        if (child.nodeName === 'BR') text += '\n';
        else if (child.nodeType === Node.TEXT_NODE) text += child.textContent;
        else {
          if (child.nodeName === 'DIV' && text && !text.endsWith('\n')) text += '\n';
          walk(child);
        }
      }
    })(node);
    return text.replace(/\n$/, '');
  },

  _tableMd(table) {
    const rows = [...table.rows].map(row => [...row.cells].map(cell =>
      this._inlineMd(cell).trim().replace(/\s*\n\s*/g, ' ').replace(/(?<!\\)\|/g, '\\|')));
    if (!rows.length) return '';
    const line = (cells) => `| ${cells.join(' | ')} |`;
    const rule = table.dataset.rule; // holds the alignment
    const fits = rule && splitRow(rule).length === rows[0].length;
    return [line(rows[0]), fits ? rule : line(rows[0].map(() => '---')), ...rows.slice(1).map(line)].join('\n');
  },

  // Convert HTML to plain text
  toPlainText(html) {
    if (!html) return '';
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return doc.body.textContent || '';
  }
};

const LIST_LINE = /^(\s*)([-*]|\d{1,9}\.) (.*\S.*)$/;
const splitRow = (line) => line.trim().slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim());

// ---- Links ----
// The full address of a web or mail link, or null for anything else. Item text can come
// from imported files, so links like javascript: and file: must never be followed.
function externalUrl(text) {
  let url = (text || '').trim();
  if (/^[\w.-]+(:\d+)?([/?#]|$)/.test(url)) url = 'https://' + url; // example.com/page
  if (!/^(https?|mailto):/i.test(url)) return null;
  // Parentheses would end a Markdown link too early.
  try { return new URL(url).href.replace(/\(/g, '%28').replace(/\)/g, '%29'); }
  catch { return null; }
}

// ---- Clipboard utilities for multiple formats ----
const ClipboardUtils = {
  // Copy to clipboard with multiple formats (HTML primary, plain text also)
  async copyHtml(html, markdown) {
    const plain = MarkdownUtils.toPlainText(html);
    try {
      // Modern API: write multiple formats
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([plain], { type: 'text/plain' })
        })
      ]);
      return true;
    } catch {
      // Fallback: plain text only
      await navigator.clipboard.writeText(plain);
      return true;
    }
  },

  async copyMarkdown(markdown) {
    await navigator.clipboard.writeText(markdown);
    return true;
  },

  async copyPlainText(html) {
    const plain = MarkdownUtils.toPlainText(html);
    await navigator.clipboard.writeText(plain);
    return true;
  }
};

// ---- Item IDs ----
// IDs are computed, not stored in the file: the same file always gives the same IDs.
// They depend on the parent, the title, and a counter for siblings with equal titles.

// 53-bit string hash (cyrb53, public domain).
function hash53(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

const itemId = (parentId, title, n) => 'i-' + hash53(`${parentId}\n${n}\n${title}`).toString(36);

// Set the ID of every item, in place.
function assignIds(items, parentId = '') {
  const seen = new Map();
  for (const it of items) {
    const n = seen.get(it.title) || 0;
    seen.set(it.title, n + 1);
    it.id = itemId(parentId, it.title, n);
    if (it.children?.length) assignIds(it.children, it.id);
  }
}

// The IDs the items will have once the file is read again, by their IDs now. They differ after
// an item was renamed or moved: IDs come from the titles.
function idsInFile(entries) {
  const ids = new Map();
  (function add(items, parentId) {
    const seen = new Map();
    for (const it of items) {
      const n = seen.get(it.title) || 0;
      seen.set(it.title, n + 1);
      const id = itemId(parentId, it.title, n);
      ids.set(it.id, id);
      if (it.children?.length) add(it.children, id);
    }
  })(entries, '');
  return ids;
}

// ID for an item about to be added to siblings; never one already in use there.
function newItemId(siblings, title, parentId = '') {
  const used = new Set(siblings.map(it => it.id));
  let n = siblings.filter(it => it.title === title).length;
  while (used.has(itemId(parentId, title, n))) n++;
  return itemId(parentId, title, n);
}

// ---- Archive Helpers ----
// These return new trees and never change their input, so a failed save loses nothing.

function planArchive(entries, archiveEntries, ids, date) {
  entries = structuredClone(entries);
  const wanted = new Set(ids);
  const moved  = [];
  // A selected item takes its whole subtree along, so do not look inside it.
  const chosen = new Set();
  (function pick(items) {
    for (const it of items) wanted.has(it.id) ? chosen.add(it) : pick(it.children || []);
  })(entries);
  assignIds(entries); // restore paths must hold the IDs that the next load will compute

  function take(items, path) {
    return items.filter(it => {
      if (chosen.has(it)) {
        moved.push({ ...it, archived: date, restorePath: path.join('/') || null });
        return false;
      }
      if (it.children?.length) it.children = take(it.children, [...path, it.id]);
      return true;
    });
  }
  entries = take(entries, []);
  return { entries, archive: [...structuredClone(archiveEntries), ...moved], moved };
}

function planRestore(entries, archiveEntries, ids) {
  entries = structuredClone(entries);
  assignIds(entries);
  const wanted   = new Set(ids);
  const restored = structuredClone(archiveEntries.filter(it => wanted.has(it.id)));
  const archive  = structuredClone(archiveEntries.filter(it => !wanted.has(it.id)));
  const orphans  = []; // items whose parent no longer exists; they go to the root
  for (const it of restored) {
    if (!insertAtPath(entries, it, it.restorePath)) orphans.push(it);
    delete it.archived;
    delete it.restorePath;
  }
  assignIds(entries); // items get the IDs of their new place
  return { entries, archive, restored, orphans };
}

function insertAtPath(entries, item, restorePath) {
  // Insert item at the path specified by parent IDs
  if (!restorePath) {
    entries.push(item);
    return true;
  }
  const pathIds = restorePath.split('/').filter(Boolean);
  let current = entries;
  for (const pid of pathIds) {
    const parent = current.find(it => it.id === pid);
    if (!parent) {
      // Parent not found: insert at root and tell the caller
      entries.push(item);
      return false;
    }
    if (!parent.children) parent.children = [];
    current = parent.children;
  }
  current.push(item);
  return true;
}

Object.assign(window, {
  STATUSES, STATUS_BY_KEY, STATUS_ORDER, PRIORITIES,
  parseDate, daysBetween, isOverdue, dueRelative, fmtTimestamp, fmtBytes, fmtRelative, fmtShortDate,
  walkTree, findItem, allTags, countAll, countByStatus,
  editItem, removeItem, moveItem, shortTag, withNote, searchText, matchItems, parentsOf, openedItem, flattenRows,
  Icon, StatusIcon, ColorStatusIcon, STATUS_COLORS, STATUS_EMOJI, StatusStyleContext,
  PROGRESS_STEPS, snapProgress, progressFor, shouldShowProgress, cycleProgress, ProgressGauge,
  MarkdownUtils, ClipboardUtils, externalUrl,
  assignIds, idsInFile, newItemId, planArchive, planRestore, insertAtPath
});
