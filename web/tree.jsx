// Backlog tree view: rows, expand/collapse, status cycling, drag handle, add/delete.

const { useState, useRef, useEffect, useMemo } = React;

// Inline priority popover
function PriorityPicker({ value, onChange, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    const close = (e) => { if (!ref.current?.contains(e.target)) onClose(); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [onClose]);
  return (
    <div className="pri-pop" ref={ref} onClick={(e) => e.stopPropagation()}>
      {PRIORITIES.map(p => (
        <button key={p} className={`pri-pop-item pri-${p} ${value === p ? "active" : ""}`}
          onClick={() => { onChange(p); onClose(); }}>
          {p === "P0" && <span className="p0-dot"/>}
          <span>{p}</span>
          <span className="pri-pop-hint">{p === "P0" ? "Burning" : p === "P1" ? "High" : p === "P2" ? "Normal" : "Low"}</span>
        </button>
      ))}
    </div>
  );
}

// Inline status popover (replaces ●●● menu)
function StatusPopover({ value, style, onChange, onClose, anchorRect }) {
  const ref = useRef(null);
  useEffect(() => {
    const close = (e) => { if (!ref.current?.contains(e.target)) onClose(); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [onClose]);
  return (
    <div className="status-pop" ref={ref} onClick={(e) => e.stopPropagation()}>
      {STATUSES.map(s => (
        <button key={s.key} className={`status-pop-item ${value === s.key ? "active" : ""}`}
          onClick={() => { onChange(s.key); onClose(); }}>
          <StatusIcon status={s.key} style={style} size={14}/>
          <span>{s.label}</span>
        </button>
      ))}
    </div>
  );
}

// Detail popover shown after the mouse rests on a row for HOVER_PEEK_DELAY ms. It is the only
// one there: what the mouse is on says its part in data-hint, which comes first in the popover.
// The buttons at the end of a row have labels of their own (data-tip) and no popover.
const HOVER_PEEK_DELAY = 1000;
const DOUBLE_CLICK_DELAY = 250;

function ItemPeek({ item, statusStyle, anchor, hint }) {
  const ref = useRef(null);
  const [pos, setPos] = useState({ left: anchor.x, top: anchor.y, below: true });

  useEffect(() => {
    const el = ref.current; if (!el) return;
    const r = el.getBoundingClientRect();
    const pad = 12, gap = 14;
    let left = anchor.x + gap, top = anchor.y + gap, below = true;
    if (left + r.width > window.innerWidth - pad) left = Math.max(pad, anchor.x - r.width - gap);
    if (top + r.height > window.innerHeight - pad) {
      top = Math.max(pad, anchor.y - r.height - gap); below = false;
    }
    setPos({ left, top, below });
  }, [anchor.x, anchor.y, item]);

  const status  = STATUS_BY_KEY[item.status];
  const overdue = isOverdue(item);
  const kids    = item.children?.length || 0;
  const doneKids = (item.children || []).filter(c => c.status === "done").length;
  const progress = shouldShowProgress(item) ? progressFor(item) : null;
  const bodyHtml = item.body ? MarkdownUtils.toHtml(item.body) : "";

  return (
    <div ref={ref} className={`peek ${pos.below ? "" : "peek-above"}`} style={{ left: pos.left, top: pos.top }} role="tooltip">
      {hint && <div className="peek-hint">{hint}</div>}
      <div className="peek-head">
        <span className={`pri pri-${item.priority}`}>{item.priority === "P0" && <span className="p0-dot"/>}{item.priority}</span>
        <span className="peek-title">{item.title}</span>
      </div>
      <dl className="peek-meta">
        <dt>Status</dt>
        <dd><span className="peek-status"><StatusIcon status={item.status} style={statusStyle} size={13}/> {status.label}</span></dd>
        {item.due && (<>
          <dt>Due</dt>
          <dd className={overdue ? "overdue" : ""}>{item.due} <span className="muted">({dueRelative(item)})</span></dd>
        </>)}
        {progress !== null && (<>
          <dt>Progress</dt>
          <dd><span className="peek-bar"><span style={{ width: `${progress}%` }}/></span> {progress}%</dd>
        </>)}
        {kids > 0 && (<>
          <dt>Sub-items</dt>
          <dd>{doneKids} / {kids} done</dd>
        </>)}
        {item.tags?.length > 0 && (<>
          <dt>Tags</dt>
          <dd className="tags">{item.tags.map(t => <span key={t} className="tag">#{t}</span>)}</dd>
        </>)}
        {item.reason && (<>
          <dt>{item.status === "blocked" ? "Blocked by" : "Reason"}</dt>
          <dd>{item.reason}</dd>
        </>)}
      </dl>
      {bodyHtml && <div className="peek-body rte-editor" dangerouslySetInnerHTML={{ __html: bodyHtml }}/>}
      {item.notes?.length > 0 && <div className="peek-body"><NoteList notes={item.notes.slice(-1)}/></div>}
    </div>
  );
}

// Single tree row. `actions` never changes, so a row renders again only if its own data does.
const ItemRow = React.memo(function ItemRow({ item, depth, expanded, hasChildren, statusStyle, actions,
  level, canMoveUp, canMoveDown, dimmed, query, drop, marked }) {
  const [statusOpen, setStatusOpen] = useState(false);
  const [priOpen, setPriOpen] = useState(false);
  const [peek, setPeek] = useState(null); // { x, y, hint } once the mouse has rested for HOVER_PEEK_DELAY
  const peekTimer = useRef(null);

  const clearPeek = () => { clearTimeout(peekTimer.current); peekTimer.current = null; setPeek(null); };
  const onRowMouseMove = (e) => {
    // Any movement resets the idle timer; the popover appears only once the mouse rests.
    if (statusOpen || priOpen) return;
    const { clientX: x, clientY: y } = e;
    clearTimeout(peekTimer.current);
    setPeek(null);
    if (e.target.closest(".row-actions")) return;
    const hint = e.target.closest("[data-hint]")?.dataset.hint;
    peekTimer.current = setTimeout(() => setPeek({ x, y, hint }), HOVER_PEEK_DELAY);
  };
  // A click opens the item. It waits a moment, because a double click edits it.
  const clickTimer = useRef(null);
  const openSoon = (e) => {
    clearTimeout(clickTimer.current);
    if (e.detail === 0) actions.open(item.id); // not from a mouse
    if (e.detail === 1) clickTimer.current = setTimeout(() => actions.open(item.id), DOUBLE_CLICK_DELAY);
  };
  useEffect(() => () => { clearTimeout(peekTimer.current); clearTimeout(clickTimer.current); }, []);
  useEffect(() => { if (statusOpen || priOpen) clearPeek(); }, [statusOpen, priOpen]);

  const overdue = isOverdue(item);
  const isP0 = item.priority === "P0" && item.status !== "done" && item.status !== "cancelled";
  const isDone = item.status === "done" || item.status === "cancelled";

  const renderTitle = () => {
    if (!query) return item.title;
    const i = item.title.toLowerCase().indexOf(query.toLowerCase());
    if (i < 0) return item.title;
    return (<>
      {item.title.slice(0, i)}
      <mark className="hl">{item.title.slice(i, i + query.length)}</mark>
      {item.title.slice(i + query.length)}
    </>);
  };

  return (
    <div
      className={`row level-${depth} ${dimmed ? "dimmed" : ""} ${isP0 ? "p0" : ""} ${drop ? "drop-" + drop : ""} ${marked ? "marked" : ""}`}
      data-id={item.id}
      draggable
      onDragStart={(e) => actions.dragStart(e, item)}
      onDragOver={(e) => actions.dragOver(e, item, hasChildren && !expanded)}
      onDrop={(e) => actions.drop(e, item, expanded)}
      onDragEnd={actions.dragEnd}
      onMouseMove={onRowMouseMove}
      onMouseLeave={clearPeek}
      onMouseDown={clearPeek}
      onDragStartCapture={clearPeek}
    >
      {peek && ReactDOM.createPortal(<ItemPeek item={item} statusStyle={statusStyle} anchor={peek} hint={peek.hint}/>, document.body)}
      <span className="row-rail" style={{ width: depth * 18 }}/>

      <button
        className={`twisty ${hasChildren ? "" : "empty"}`}
        onClick={hasChildren ? () => actions.toggle(item.id, !expanded) : undefined}
        aria-label={expanded ? "Collapse" : "Expand"}
        tabIndex={hasChildren ? 0 : -1}
      >
        {hasChildren && <Icon name={expanded ? "chevron" : "chevronRight"} size={12}/>}
      </button>

      <span className="drag-handle" data-hint="Drag to the edge of a row to put the item next to it, to the middle to put it inside"><Icon name="drag" size={14}/></span>

      <span className="status-wrap">
        <button
          className="status-btn"
          onClick={() => setStatusOpen(v => !v)}
          data-hint={`${STATUS_BY_KEY[item.status].label} — click to change`}
          aria-label={`${STATUS_BY_KEY[item.status].label} — click to change`}
        >
          <StatusIcon status={item.status} style={statusStyle} size={14}/>
        </button>
        {statusOpen && (
          <StatusPopover value={item.status} style={statusStyle}
            onChange={(s) => actions.setStatus(item.id, s)} onClose={() => setStatusOpen(false)}/>
        )}
      </span>

      <span className="pri-wrap">
        <button className={`pri pri-${item.priority}`} onClick={() => setPriOpen(v => !v)} data-hint={`${item.priority} — click to change`} aria-label="Change priority">
          {item.priority === "P0" && <span className="p0-dot"/>}
          {item.priority}
        </button>
        {priOpen && (
          <PriorityPicker value={item.priority}
            onChange={(p) => actions.setPriority(item.id, p)}
            onClose={() => setPriOpen(false)}/>
        )}
      </span>

      <span className={`title ${isDone ? "done" : ""}`} role="button" tabIndex={0}
        onClick={openSoon} onDoubleClick={() => actions.edit(item.id)}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); actions.open(item.id); } }}>
        {renderTitle()}
      </span>

      {item.notes?.length > 0 && (
        <span className="note-mark" data-hint={`${item.notes.length} note${item.notes.length > 1 ? "s" : ""}`}><Icon name="note" size={12}/>{item.notes.length}</span>
      )}

      {shouldShowProgress(item) && (
        <ProgressGauge value={progressFor(item)} inRow/>
      )}

      {item.due && (
        <span className={`due ${overdue ? "overdue" : ""}`}>{dueRelative(item)}</span>
      )}

      {item.tags?.length > 0 && (
        <span className="tags">
          {item.tags.map(t => <span key={t} className="tag" data-hint={`#${t}`}>#{shortTag(t)}</span>)}
        </span>
      )}

      {item.status === "blocked" && item.reason && (
        <span className="reason" data-hint={item.reason}>↳ {item.reason}</span>
      )}

      <span className="row-spacer"/>

      <span className="row-actions">
        <button className="icon-btn" onClick={() => actions.move(item.id, -1)} disabled={!canMoveUp} data-tip="Move up" aria-label="Move up">
          <svg width="14" height="14" viewBox="0 0 16 16"><polyline points="4,10 8,5 12,10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>
        </button>
        <button className="icon-btn" onClick={() => actions.move(item.id, +1)} disabled={!canMoveDown} data-tip="Move down" aria-label="Move down">
          <svg width="14" height="14" viewBox="0 0 16 16"><polyline points="4,6 8,11 12,6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>
        </button>
        <span className="action-sep"/>
        {level < MAX_LEVELS && (
          <button className="icon-btn" onClick={() => actions.addChild(item.id)} data-tip="Add sub-item" aria-label="Add sub-item">
            <Icon name="addChild" size={14}/>
          </button>
        )}
        <button className="icon-btn" onClick={() => actions.edit(item.id)} data-tip="Edit item" aria-label="Edit item">
          <Icon name="edit" size={13}/>
        </button>
        <button className="icon-btn danger" onClick={() => actions.remove(item.id)} data-tip="Delete" aria-label="Delete">
          <Icon name="trash" size={13}/>
        </button>
      </span>
    </div>
  );
});

const HOVER_OPEN_DELAY = 700; // ms

// Rows rendered above and below the visible part, so that scrolling does not show gaps.
const OVERSCAN = 12;

// The visible rows of the tree. Only those on screen are in the DOM: the space of the
// others is filled with empty blocks. This needs all rows to have the same height.
// `shown` ({ ids, at }) marks these items and scrolls to the first.
function BacklogTree({ rows, setExpanded, onOpen, onMutate, query, statusStyle, shown: pointed }) {
  const treeRef = useRef(null);
  const [rowHeight, setRowHeight] = useState(39);
  const [range, setRange]         = useState([0, 60]); // first row, and the one after the last
  const [draggedId, setDraggedId] = useState(null);
  const [target, setTarget]       = useState(null); // where the dragged item would go: { id, zone }
  const [focusedId, setFocusedId] = useState(null);

  const latest = useRef();
  latest.current = { setExpanded, onOpen, onMutate, draggedId, rowHeight };

  const actions = useMemo(() => {
    const mutate = (name) => (...args) => latest.current.onMutate[name](...args);
    const hover = { id: null, timer: null }; // a collapsed row opens when an item is held over it
    const setHover = (id, open) => {
      if (hover.id === id) return;
      clearTimeout(hover.timer);
      hover.id = id;
      hover.timer = id && setTimeout(open, HOVER_OPEN_DELAY);
    };
    const endDrag = () => { setHover(null); setDraggedId(null); setTarget(null); };
    const zoneOf = (e) => {
      const { top, height } = e.currentTarget.getBoundingClientRect();
      const at = (e.clientY - top) / height;
      return at < 0.25 ? 'before' : at > 0.75 ? 'after' : 'inside';
    };
    return {
      toggle:      (id, open) => latest.current.setExpanded(id, open),
      open:        (id) => latest.current.onOpen(id),
      setStatus:   mutate('setStatus'),
      setPriority: mutate('setPriority'),
      move:        mutate('move'),
      addChild:    mutate('addChild'),
      edit:        mutate('editItem'),
      remove:      mutate('deleteItem'),
      dragStart: (e, item) => {
        setDraggedId(item.id);
        e.dataTransfer.effectAllowed = "move";
        try { e.dataTransfer.setData("text/plain", item.id); } catch (_) {}
      },
      dragOver: (e, item, closed) => {
        const { draggedId } = latest.current;
        if (!draggedId) return;
        const zone = zoneOf(e);
        setHover(closed && zone === 'inside' && draggedId !== item.id ? item.id : null, () => latest.current.setExpanded(item.id, true));
        if (draggedId === item.id) { setTarget(null); return; }
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setTarget(t => t?.id === item.id && t.zone === zone ? t : { id: item.id, zone });
      },
      drop: (e, item, open) => {
        e.preventDefault();
        const { draggedId } = latest.current;
        if (draggedId && draggedId !== item.id) latest.current.onMutate.drop(draggedId, item.id, zoneOf(e), open);
        endDrag();
      },
      dragEnd: endDrag,
    };
  }, []);

  // Which rows are on screen now?
  const updateRange = () => {
    const tree = treeRef.current;
    if (!tree) return;
    const clip   = tree.closest('.content-scroll').getBoundingClientRect();
    const top    = tree.getBoundingClientRect().top;
    const height = latest.current.rowHeight;
    const from = (Math.max(clip.top, 0) - top) / height;
    const to   = (Math.min(clip.bottom, window.innerHeight) - top) / height;
    // Steps of 4 rows, so that not every scroll event renders.
    const first = Math.max(0, Math.floor((from - OVERSCAN) / 4) * 4);
    const end   = Math.max(first, Math.ceil((to + OVERSCAN) / 4) * 4);
    setRange(r => (r[0] === first && r[1] === end) ? r : [first, end]);
  };

  // The height depends on the density, the font and the zoom.
  React.useLayoutEffect(() => {
    const height = treeRef.current.querySelector('.row')?.getBoundingClientRect().height;
    if (height && Math.abs(height - rowHeight) > 0.01) setRowHeight(height);
  });
  React.useLayoutEffect(updateRange, [rows, rowHeight]);
  useEffect(() => {
    document.addEventListener('scroll', updateRange, { capture: true, passive: true });
    window.addEventListener('resize', updateRange);
    const observer = new ResizeObserver(updateRange);
    observer.observe(treeRef.current.closest('.content-scroll'));
    return () => {
      document.removeEventListener('scroll', updateRange, { capture: true });
      window.removeEventListener('resize', updateRange);
      observer.disconnect();
    };
  }, []);

  // Scroll to the item to show. Its row can appear a moment later, when the filter has changed.
  const doneRef = useRef(0);
  React.useLayoutEffect(() => {
    if (!pointed || doneRef.current === pointed.at || Date.now() - pointed.at > 1000) return;
    const at = rows.findIndex(r => r.item.id === pointed.ids[0]);
    if (at < 0) return;
    doneRef.current = pointed.at;
    const tree = treeRef.current;
    const clip = tree.closest('.content-scroll').getBoundingClientRect();
    const top  = tree.getBoundingClientRect().top + at * rowHeight;
    if (top >= Math.max(clip.top, 0) && top + rowHeight <= Math.min(clip.bottom, window.innerHeight)) return;
    // The row may not be in the DOM, so scroll to something in its place.
    const place = document.createElement('div');
    place.style.cssText = `position:absolute;top:${at * rowHeight}px;height:${rowHeight}px;width:1px`;
    tree.append(place);
    place.scrollIntoView({ block: 'center' });
    place.remove();
    updateRange();
  }, [pointed, rows]);

  // Rows that must stay even when scrolled away: the one with the focus and its
  // neighbours, so that Tab continues from there, and the one being dragged, because
  // removing it would end the drag.
  const shown = new Set();
  for (let i = range[0]; i < Math.min(range[1], rows.length); i++) shown.add(i);
  const keep = (id, around) => {
    const at = id === null ? -1 : rows.findIndex(r => r.item.id === id);
    if (at >= 0) for (let i = at - around; i <= at + around; i++) if (rows[i]) shown.add(i);
  };
  keep(focusedId, 1);
  keep(draggedId, 0);

  const out = [];
  let next = 0;
  const gap = (until) => {
    if (until > next) out.push(<div key={`gap-${out.length}`} style={{ height: (until - next) * rowHeight }}/>);
  };
  for (const i of [...shown].sort((a, b) => a - b)) {
    const { item, ...row } = rows[i];
    gap(i);
    next = i + 1;
    out.push(<ItemRow key={item.id} item={item} {...row} statusStyle={statusStyle} query={query} actions={actions}
      marked={!!pointed?.ids.includes(item.id)} drop={target?.id === item.id ? target.zone : null}/>);
  }
  gap(rows.length);

  return (
    <div className="tree" ref={treeRef}
      onFocus={(e) => setFocusedId(e.target.closest('.row')?.dataset.id ?? null)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocusedId(null); }}>
      {out}
    </div>
  );
}

// Notes, newest first. With onRemove, each has a button for that.
function NoteList({ notes, onRemove }) {
  return (
    <ul className="notes">
      {[...notes].reverse().map(n => (
        <li key={n.at}>
          <div className="note-head">
            <time dateTime={n.at}>{new Date(n.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</time>
            {onRemove && <button type="button" onClick={() => onRemove(n.at)} aria-label="Remove note" title="Remove note">×</button>}
          </div>
          <div className="rte-editor note-text" dangerouslySetInnerHTML={{ __html: MarkdownUtils.toHtml(n.text) }}/>
        </li>
      ))}
    </ul>
  );
}

// What an opened item says itself, above the list of what is in it.
function OpenedItem({ item, statusStyle, onEdit, onAddNote }) {
  const [note, setNote] = useState("");
  const addNote = () => { if (note.trim()) { onAddNote(item.id, note); setNote(""); } };
  const status = STATUS_BY_KEY[item.status];
  const total = countAll(item.children || []);
  const done  = total && countByStatus(item.children).done;
  return (
    <article className="opened">
      <div className="opened-meta">
        <span className="opened-status"><StatusIcon status={item.status} style={statusStyle} size={14}/> {status.label}</span>
        <span className={`pri pri-${item.priority}`}>{item.priority === "P0" && <span className="p0-dot"/>}{item.priority}</span>
        {shouldShowProgress(item) && <ProgressGauge value={progressFor(item)}/>}
        {item.due && <span className={`due ${isOverdue(item) ? "overdue" : ""}`}>{item.due} · {dueRelative(item)}</span>}
        {total > 0 && <span className="muted">{done} of {total} done</span>}
        {item.tags?.length > 0 && <span className="tags">{item.tags.map(t => <span key={t} className="tag">#{t}</span>)}</span>}
      </div>
      {item.reason && <div className="opened-reason">↳ {item.reason}</div>}
      {item.body
        ? <div className="rte-editor opened-body" onDoubleClick={() => onEdit(item.id)} dangerouslySetInnerHTML={{ __html: MarkdownUtils.toHtml(item.body) }}/>
        : <div className="muted opened-body">No details.</div>}
      <div className="note-add">
        <textarea className="text-input" rows={1} value={note} aria-label="New note" placeholder="Add a note: what was tried, found, agreed…"
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); addNote(); } }}/>
        <button type="button" className="btn-secondary" disabled={!note.trim()} onClick={addNote}>Add note</button>
      </div>
      {item.notes?.length > 0 && <NoteList notes={item.notes}/>}
    </article>
  );
}

// The way to the opened item. Every step can be clicked.
function Breadcrumbs({ opened: { parents }, onOpen }) {
  return (
    <nav className="crumbs" aria-label="Path">
      <button type="button" aria-label="Backlog path" onClick={() => onOpen(null)}>Backlog</button>
      {parents.map(p => <React.Fragment key={p.id}><span aria-hidden="true">›</span><button type="button" onClick={() => onOpen(p.id)}>{p.title}</button></React.Fragment>)}
    </nav>
  );
}

Object.assign(window, { BacklogTree, OpenedItem, Breadcrumbs, NoteList });
