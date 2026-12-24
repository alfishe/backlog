// What agents can do in the desktop app: the methods of src-tauri/agent/methods.json.
// The change to the data is the same in both modes. "visible" only plays it on screen first.

const MAX_LEVELS = 4;
// Time to look. Nobody does while the window is hidden. The page's own timers can stand still
// for half a minute when the system thinks nobody looks, so the app does the waiting.
const pause = (ms) => document.hidden ? tick() : Storage.backend.pause(ms);
const tick = () => new Promise(done => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => { port1.close(); done(); };
  port2.postMessage(null);
});
const agentError = (code, message) => Object.assign(new Error(message), { code });
const invalid = (message) => agentError('invalid_argument', message);

// ---- Changes to the data. No screen here, so these are easy to test. ----

const ITEM_FIELDS = ['title', 'body', 'priority', 'status', 'due', 'tags', 'reason', 'progress'];

// Check the fields of one item and bring them into the form the app uses.
function readFields(args) {
  const out = {};
  for (const key of ITEM_FIELDS) if (args[key] !== undefined) out[key] = args[key];
  const oneLine = (key) => {
    if (typeof out[key] !== 'string') throw invalid(`${key} must be text`);
    out[key] = out[key].trim();
    if (/[\r\n]/.test(out[key])) throw invalid(`${key} must be one line; put the rest into body`);
  };
  if ('title' in out) {
    oneLine('title');
    if (!out.title) throw invalid('title must not be empty');
    // The file format would read these as something else.
    if (/^\[P\d\]/.test(out.title) || /\*\([^)]*\)\*$/.test(out.title)) {
      throw invalid('title must not start with a priority like [P1] or end with *(...)*; use the fields');
    }
  }
  if ('body' in out) {
    if (typeof out.body !== 'string') throw invalid('body must be text');
    out.body = out.body.replace(/\r\n?/g, '\n').trimEnd() || null;
  }
  if ('reason' in out) { oneLine('reason'); out.reason = out.reason || null; }
  if ('priority' in out && !PRIORITIES.includes(out.priority)) throw invalid(`priority must be one of ${PRIORITIES.join(', ')}`);
  if ('status' in out && !STATUS_BY_KEY[out.status]) throw invalid(`status must be one of ${STATUS_ORDER.join(', ')}`);
  if ('due' in out) {
    if (out.due && !(/^\d{4}-\d\d-\d\d$/.test(out.due) && parseDate(out.due).toJSON()?.startsWith(out.due))) {
      throw invalid('due must be a date like 2027-01-31');
    }
    out.due = out.due || null;
  }
  if ('tags' in out) out.tags = readTags(out.tags);
  if ('progress' in out) {
    if (!(out.progress >= 0 && out.progress <= 100)) throw invalid('progress must be 0 to 100');
    out.progress = snapProgress(out.progress);
  }
  return out;
}

function readTags(tags) {
  if (!Array.isArray(tags)) throw invalid('tags must be a list');
  return [...new Set(tags.map(t => {
    const tag = String(t).trim().replace(/^#/, '');
    if (!/^[^\s,()]+$/.test(tag)) throw invalid(`tag "${t}" must be one word without commas or brackets`);
    return tag;
  }))];
}

// The item after a change, with the same rules as in the item dialog and the status menu.
function changedItem(old, patch) {
  const next = { ...old, ...patch };
  if (next.status !== 'blocked') next.reason = null;
  if (next.status === 'done') next.progress = 100;
  else if (old.status === 'done' && patch.progress === undefined && (old.progress ?? 0) >= 100) next.progress = 75;
  return next;
}

// A new item with everything below it. Throws if the tree would get too deep.
function newItem(args, siblings, parentId, level) {
  if (typeof args !== 'object' || args === null) throw invalid('each child must be an object with a title');
  if (level > MAX_LEVELS) throw invalid(`items can be ${MAX_LEVELS} levels deep`);
  const unknown = Object.keys(args).find(k => ![...ITEM_FIELDS, 'children', 'parent'].includes(k));
  if (unknown) throw invalid(`unknown field ${unknown}; known: ${ITEM_FIELDS.join(', ')}, children`);
  if (args.title === undefined) throw invalid('every item needs a title');
  const node = changedItem({
    status: 'open', priority: 'P2', due: null, reason: null, tags: [], progress: 0, body: null,
    level, collapsed: false,
  }, readFields(args));
  node.id = newItemId(siblings, node.title, parentId || undefined);
  if (args.children !== undefined && !Array.isArray(args.children)) throw invalid('children must be a list');
  node.children = [];
  for (const child of args.children || []) node.children.push(newItem(child, node.children, node.id, level + 1));
  return node;
}

function depthOf(item) {
  return 1 + Math.max(0, ...(item.children || []).map(depthOf));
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

// Move an item with everything below it. Its ID depends on the parent, so it can change.
// Returns the new entries, the moved item, and the new IDs by the old ones.
function placeItem(entries, id, { parent, before, after }) {
  const item = findItem(entries, id);
  if (before && after) throw invalid('give before or after, not both');
  const sibling = before || after;
  if (parent === undefined && !sibling) throw invalid('give parent, before or after');
  if (sibling === id) throw invalid('an item cannot be next to itself');
  const parents = sibling ? parentsOf(entries, sibling) : null;
  if (sibling && !parents) throw notFound(sibling);
  const parentId = sibling ? parents[parents.length - 1]?.id || '' : parent;
  if (parent !== undefined && parent !== parentId) throw invalid('before and after must be below that parent');
  const above = parentId ? parentsOf(entries, parentId) : [];
  if (!above) throw notFound(parentId);
  if (parentId === id || above.some(p => p.id === id)) throw invalid('an item cannot be below itself');
  const level = parentId ? above.length + 2 : 1;
  if (level - 1 + depthOf(item) > MAX_LEVELS) throw invalid(`items can be ${MAX_LEVELS} levels deep`);

  const rest = removeItem(entries, id);
  const siblings = parentId ? findItem(rest, parentId).children || [] : rest;
  const ids = {};
  const copy = (it, itemId, itemLevel) => {
    ids[it.id] = itemId;
    const children = [];
    for (const child of it.children || []) children.push(copy(child, newItemId(children, child.title, itemId), itemLevel + 1));
    return { ...it, id: itemId, level: itemLevel, children };
  };
  const moved = copy(item, newItemId(siblings, item.title, parentId || undefined), level);
  const at = sibling ? siblings.findIndex(it => it.id === sibling) + (after ? 1 : 0) : siblings.length;
  const list = [...siblings.slice(0, at), moved, ...siblings.slice(at)];
  return { entries: parentId ? editItem(rest, parentId, p => ({ ...p, children: list })) : list, moved, ids };
}

const notFound = (id) => agentError('not_found', `no item ${id}; IDs change when an item is renamed or moved, look it up with items.find`);

// Selected items that are not below another selected one: those go along anyway.
function topmost(entries, ids) {
  const wanted = new Set(ids);
  const out = [];
  (function pick(list) {
    for (const it of list) wanted.has(it.id) ? out.push(it) : pick(it.children || []);
  })(entries);
  return out;
}

// ---- Answers ----

// Only what is set, to keep answers short.
function brief(it, path = []) {
  const out = { id: it.id, title: it.title, status: it.status, priority: it.priority };
  if (path.length) out.path = path;
  if (it.due) out.due = it.due;
  if (it.tags?.length) out.tags = it.tags;
  if (it.reason) out.reason = it.reason;
  if (it.progress > 0 && it.status !== 'done') out.progress = it.progress;
  if (it.body) out.has_body = true;
  if (it.children?.length) out.children = it.children.length;
  return out;
}

function toFilters(args) {
  const filters = {};
  if (args.query !== undefined)    filters.text       = args.query;
  if (args.status !== undefined)   filters.statuses   = args.status;
  if (args.priority !== undefined) filters.priorities = args.priority;
  if (args.tags !== undefined)     filters.tags       = args.tags;
  if (args.due !== undefined)      filters.dueRange   = args.due;
  return filters;
}

const NO_FILTERS = { statuses: [], priorities: [], tags: [], dueRange: null, scope: 'all', text: '' };

function findItems(entries, args, byPriority) {
  const root = args.parent ? findItem(entries, args.parent) : null;
  if (args.parent && !root) throw notFound(args.parent);
  const start = root ? [...parentsOf(entries, root.id), root].map(p => p.title) : [];
  const list  = root ? root.children || [] : entries;
  const found = matchItems(list, toFilters(args));
  const offset = args.offset ?? 0, limit = args.limit ?? 50;
  const items = [];
  let total = 0;
  (function walk(items_, path) {
    for (const it of byPriority ? sortByPriority(items_) : items_) {
      if (found && !found.has(it)) continue;
      if (!found || found.get(it)) {
        if (total >= offset && items.length < limit) items.push(brief(it, path));
        total++;
      }
      if (it.children?.length) walk(it.children, [...path, it.title]);
    }
  })(list, start);
  return { total, items };
}

// ---- The methods ----
// `app()` gives the current state and actions of the App component.
function agentMethods(app) {
  const visible = () => app().tweaks.agent_mode !== 'quiet';
  const entries = () => app().data().entries;
  const need = (id) => findItem(entries(), id) || (() => { throw notFound(id); })();
  const pathOf = (id) => (parentsOf(entries(), id) || []).map(p => p.title);
  const answer = (id) => { const it = findItem(entries(), id); return it ? brief(it, pathOf(id)) : { id }; };

  // Changes wait for the user where both would work on the same thing.
  // `ids` are the items the call changes, `below` tells whether that includes everything below them.
  const mayChange = (ids = [], below = false) => {
    const { dialog, question, conflict } = app().open;
    if (conflict) throw agentError('busy', 'backlog.md was changed by another program, and the user has to choose a version first');
    if (visible() && (dialog || question)) {
      throw agentError('busy', 'the user has a dialog open; try again later, or use view.set {"mode":"quiet"}');
    }
    const edited = dialog?.itemId;
    if (edited && (ids.includes(edited) || (below && (parentsOf(entries(), edited) || []).some(p => ids.includes(p.id))))) {
      throw agentError('busy', 'the user is editing this item');
    }
  };

  const saved = async () => {
    const error = await app().saveAll();
    if (!error) return;
    if (error.code === 'conflict') {
      throw agentError('busy', 'Not saved yet: backlog.md was changed by another program, and the user has to choose a version');
    }
    throw agentError('internal', `The change is on screen but could not be saved: ${error.message}`);
  };

  // The list can follow a moment after the filters.
  const settled = async () => { do await tick(); while (!app().settled); };

  const show = async (ids) => { if (visible()) { app().show(ids); await pause(350); } };

  // Play the change in the item dialog. The user can stop it by closing the dialog.
  const play = async (dialog, patch) => {
    mayChange();
    if (!(await app().playDialog(dialog, patch))) throw agentError('busy', 'the user closed the dialog, so nothing was changed');
  };

  return {
    'items.find': (args) => findItems(entries(), args, app().tweaks.sort_mode === 'priority'),

    'items.get': ({ id }) => {
      const it = need(id);
      const tree = (list) => list.map(c => ({ ...brief(c), ...(c.children?.length && { children: tree(c.children) }) }));
      const { has_body, ...rest } = brief(it, pathOf(id));
      return {
        ...rest, body: it.body || '', children: tree(it.children || []),
        history: app().data().history.filter(h => h.itemId === id).slice(0, 20)
          .map(({ timestamp, action, details }) => ({ timestamp, action, details })),
      };
    },

    'items.add': async (args) => {
      mayChange();
      const build = () => {
        const parent = args.parent ? need(args.parent) : null;
        const siblings = parent ? parent.children || [] : entries();
        const level = parent ? parentsOf(entries(), parent.id).length + 2 : 1;
        return { parent, siblings, node: newItem(args, siblings, parent?.id, level) };
      };
      const plan = build(); // report mistakes before anything moves on screen
      if (visible()) {
        if (plan.parent) await show([plan.parent.id]);
        await play({ mode: plan.parent ? 'add-child' : 'add', initial: null }, readFields(args));
      }
      const { parent, siblings, node } = build(); // the user may have changed something meanwhile
      app().edit(items => parent
        ? editItem(items, parent.id, old => ({ ...old, children: [...siblings, node] }))
        : [...items, node],
        [{ itemId: node.id, action: 'item_created', details: node.title }], 'Added by an agent');
      if (visible()) app().show([node.id]);
      await saved();
      return answer(node.id);
    },

    'items.edit': async ({ ids, add_tags, remove_tags, ...args }) => {
      mayChange(ids);
      ids = [...new Set(ids)];
      if (args.title !== undefined && ids.length > 1) throw invalid('title can only be changed for one item at a time');
      const patch = readFields(args);
      const add = readTags(add_tags || []), remove = readTags(remove_tags || []);
      if (!Object.keys(patch).length && !add.length && !remove.length) throw invalid('give at least one field to change');
      const patchFor = (it) => !add.length && !remove.length ? patch
        : { ...patch, tags: [...new Set([...(patch.tags || it.tags || []), ...add])].filter(t => !remove.includes(t)) };
      ids.forEach(need);
      if (visible()) {
        await show(ids);
        if (ids.length === 1) {
          const it = need(ids[0]);
          await play({ mode: 'edit', itemId: it.id, initial: it }, patchFor(it));
        }
      }
      const log = [];
      let next = entries();
      for (const id of ids) {
        const old = need(id);
        const item = changedItem(old, patchFor(old));
        if (old.status !== item.status)     log.push({ itemId: id, action: 'status_changed',   details: `${old.status} → ${item.status}` });
        if (old.priority !== item.priority) log.push({ itemId: id, action: 'priority_changed', details: `${old.priority} → ${item.priority}` });
        next = editItem(next, id, () => item);
      }
      app().edit(() => next, log, 'Changed by an agent');
      if (visible()) app().show(ids);
      await saved();
      return { items: ids.map(answer) };
    },

    'items.move': async ({ id, ...to }) => {
      mayChange([id], true);
      need(id);
      placeItem(entries(), id, to); // report mistakes before anything moves on screen
      await show([id]);
      need(id);
      const { entries: next, moved, ids } = placeItem(entries(), id, to);
      app().edit(() => next, [{ itemId: moved.id, action: 'item_moved', details: 'moved by an agent' }], 'Moved by an agent');
      app().renameExpanded(ids);
      if (visible()) app().show([moved.id]);
      await saved();
      return answer(moved.id);
    },

    'items.delete': async ({ ids }) => {
      mayChange(ids, true);
      ids.forEach(need);
      if (visible()) {
        await show(ids);
        mayChange();
        if (!(await app().playQuestion(topmost(entries(), ids)))) throw agentError('busy', 'the user cancelled, so nothing was deleted');
      }
      const items = topmost(entries(), ids);
      app().edit(all => items.reduce((list, it) => removeItem(list, it.id), all),
        items.map(it => ({ itemId: it.id, action: 'item_deleted', details: `final: ${it.status}` })), 'Deleted by an agent');
      await saved();
      return { deleted: items.map(it => ({ id: it.id, title: it.title })) };
    },

    'archive.find': async ({ query, limit = 50 }) => {
      const archive = await app().loadArchive();
      const items = [];
      let total = 0;
      walkTree(archive, (it, depth) => {
        if (query && !searchText(it).includes(query.trim().toLowerCase())) return;
        if (++total <= limit) items.push({ ...brief(it), archived: it.archived, ...(depth && { inside_archived_item: true }) });
      });
      return { total, items };
    },

    'archive.add': async ({ ids }) => {
      mayChange(ids, true);
      ids.forEach(need);
      await show(ids);
      const plan = await app().archive(ids);
      if (!plan) throw notFound(ids[0]); // the user was faster
      return { archived: plan.archive.slice(-plan.moved.length).map(it => ({ id: it.id, title: it.title })) };
    },

    'archive.restore': async ({ ids }) => {
      mayChange();
      const archive = await app().loadArchive();
      for (const id of ids) {
        if (!archive.some(it => it.id === id)) throw agentError('not_found', `no item ${id} at the top level of the archive; look it up with archive.find`);
      }
      const plan = await app().restore(ids);
      if (!plan) throw agentError('not_found', 'the items are no longer in the archive');
      const { restored, orphans } = plan;
      const now = restored.map(it => it.id);
      if (visible()) app().show(now);
      return { restored: now.map(answer), ...(orphans.length && { note: `${orphans.length} went to the top level, because the old parent is gone` }) };
    },

    'view.get': () => {
      const { view, filters, tweaks, open, rows } = app();
      const list = document.querySelector('.content-scroll')?.getBoundingClientRect();
      const onScreen = !list ? [] : [...document.querySelectorAll('.content-scroll .row[data-id]')].filter(row => {
        const box = row.getBoundingClientRect();
        return box.bottom > list.top && box.top < Math.min(list.bottom, window.innerHeight);
      }).map(row => row.dataset.id);
      const byId = new Map(rows.map(r => [r.item.id, r]));
      return {
        page: view, mode: tweaks.agent_mode, sort: tweaks.sort_mode, theme: tweaks.theme,
        filters: { query: filters.text, status: filters.statuses, priority: filters.priorities, tags: filters.tags, due: filters.dueRange },
        dialog: open.dialog ? { kind: open.dialog.mode, id: open.dialog.itemId } : open.question ? { kind: 'question' } : null,
        rows: rows.length,
        on_screen: onScreen.map(id => byId.get(id)).filter(Boolean)
          .map(r => ({ id: r.item.id, title: r.item.title, status: r.item.status, level: r.depth + 1, ...(r.hasChildren && { expanded: r.expanded }) })),
      };
    },

    'view.set': async (args) => {
      const filters = toFilters(args);
      if ((Object.keys(filters).length || args.clear_filters) && app().typing()) {
        throw agentError('busy', 'the user is typing a search');
      }
      const all = (list) => list?.includes('all');
      const change = {};
      if (all(args.expand) || all(args.collapse)) {
        walkTree(entries(), it => { if (it.children?.length) change[it.id] = !!all(args.expand); });
      }
      for (const [list, open] of [[args.expand, true], [args.collapse, false]]) {
        for (const id of list || []) if (id !== 'all') { need(id); change[id] = open; }
      }
      app().set({
        page: args.page, theme: args.theme, sort: args.sort, mode: args.mode, expanded: change,
        filters: args.clear_filters ? { ...NO_FILTERS, ...filters } : Object.keys(filters).length ? filters : undefined,
      });
      await settled();
      const { on_screen, ...now } = agentMethods(app)['view.get']();
      return now;
    },

    'view.show': async ({ id }) => {
      need(id);
      if (app().open.dialog || app().open.question) throw agentError('busy', 'the user has a dialog open');
      app().show([id], { always: true });
      await settled();
      return answer(id);
    },

    'history.list': ({ id, limit = 50 }) => {
      const rows = app().data().history.filter(h => !id || h.itemId === id);
      return { total: rows.length, rows: rows.slice(0, limit).map(({ timestamp, itemId, action, details }) => ({ timestamp, id: itemId, action, details })) };
    },

    'backups.list': async ({ limit = 20 }) => {
      const list = await app().listBackups();
      return { total: list.length, backups: list.slice(0, limit) };
    },

    'backups.restore': async ({ name }) => {
      mayChange();
      const list = await app().listBackups();
      if (!list.some(b => b.name === name)) throw agentError('not_found', `no backup ${name}; backups.list has the names`);
      await saved(); // unsaved edits would be missing in the backup of the current version
      await app().restoreBackup(name);
      return { restored: name, items: countAll(entries()) };
    },

    'app.info': () => {
      const { saveState, dirty } = app();
      return {
        file: app().data().health.masterPath, items: countAll(entries()), by_status: countByStatus(entries()),
        tags: allTags(entries()).slice(0, 50), unsaved_changes: dirty(), last_saved: saveState.lastSaved,
      };
    },
  };
}

// Runs calls one after another. `app()` as above.
function createAgent(app) {
  const methods = agentMethods(app);
  let queue = Promise.resolve();
  return (method, args) => {
    const run = queue.then(async () => {
      if (!methods[method]) throw agentError('not_found', `no method ${method}`);
      const problem = app().notReady();
      if (problem) throw agentError('busy', problem);
      return methods[method](args);
    });
    queue = run.catch(() => {});
    return run;
  };
}

// ---- Admin page ----

function AgentCard({ access, setAccess, mode, setMode, showToast }) {
  if (!access) return null;
  const turn = async (enabled) => {
    try { setAccess(await Storage.backend.setAgentAccess(enabled)); }
    catch (e) { showToast(e.message, 'err'); }
  };
  const commands = access.enabled && access.url ? [
    `claude mcp add --scope user --transport http backlog ${access.url}`,
    access.bridge && `claude mcp add --scope user backlog -- "${access.bridge}"`,
  ].filter(Boolean) : [];
  const copy = async (text) => { await ClipboardUtils.copyMarkdown(text); showToast('Copied'); };
  return (
    <section className="card">
      <div className="card-head"><h3>Agents</h3></div>
      <label className="agent-switch">
        <input type="checkbox" checked={access.enabled} onChange={e => turn(e.target.checked)}/>
        <span>Let agents on this computer control the app</span>
      </label>
      {access.error && <p className="agent-error">Not available: {access.error}</p>}
      {commands.length > 0 && (<>
        <div className="seg" style={{ margin: '10px 0' }}>
          <button className={`seg-btn ${mode !== 'quiet' ? 'active' : ''}`} onClick={() => setMode('visible')}>Show each change</button>
          <button className={`seg-btn ${mode === 'quiet' ? 'active' : ''}`} onClick={() => setMode('quiet')}>Only the result</button>
        </div>
        <p className="muted small">MCP address: <code className="mono">{access.url}</code>. For Claude Code, one of:</p>
        {commands.map(c => (
          <div key={c} className="agent-command">
            <code className="mono">{c}</code>
            <button className="icon-btn" onClick={() => copy(c)} aria-label="Copy command"><Icon name="copy" size={13}/></button>
          </div>
        ))}
      </>)}
    </section>
  );
}

Object.assign(window, { createAgent, agentMethods, AgentCard, NO_FILTERS, changedItem, newItem, placeItem, findItems });
