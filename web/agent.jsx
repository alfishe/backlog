// What agents can do in the desktop app: the methods of src-tauri/agent/methods.json.
// The change to the data is the same in both modes. "visible" only plays it on screen first.

const MAX_LEVELS = 10;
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
  if (args.note !== undefined) out.notes = withNote([], readNote(args.note));
  if ('tags' in out) out.tags = readTags(out.tags);
  if ('progress' in out) {
    if (!(out.progress >= 0 && out.progress <= 100)) throw invalid('progress must be 0 to 100');
    out.progress = snapProgress(out.progress);
  }
  return out;
}

function readNote(text) {
  if (typeof text !== 'string' || !text.trim()) throw invalid('a note must be text');
  return text;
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
  const unknown = Object.keys(args).find(k => ![...ITEM_FIELDS, 'note', 'children', 'parent'].includes(k));
  if (unknown) throw invalid(`unknown field ${unknown}; known: ${ITEM_FIELDS.join(', ')}, note, children`);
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

// Where an item dropped on another one goes. `zone`: before, inside or after the target.
// The space below an open item is where its first sub-item is.
function dropPlace(target, zone, open) {
  const first = open && target.children?.[0];
  if (zone === 'after' && first) return { before: first.id };
  return zone === 'inside' ? { parent: target.id } : { [zone]: target.id };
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
  if (it.notes?.length) out.note_count = it.notes.length;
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
  if (args.scope !== undefined)    filters.scope      = args.scope;
  return filters;
}

const NO_FILTERS = { statuses: [], priorities: [], tags: [], dueRange: null, scope: 'all', text: '' };

// What follows after this part of a list, so that agents need not work it out. Nothing at the end.
const more = (total, offset, shown) => offset + shown < total
  ? { more: { left: total - offset - shown, next_offset: offset + shown } } : {};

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
  return { total, items, ...more(total, offset, items.length) };
}

// Settings by the name agents use, and the app's own name.
const SETTINGS = {
  mode: 'agent_mode', sort: 'sort_mode', theme: 'theme', status_icons: 'status_style',
  density: 'density', accent_hue: 'accent_hue', paper_texture: 'paper_texture',
};

const subItems = (list) => (list || []).map(c => ({ ...brief(c), ...(c.children?.length && { children: subItems(c.children) }) }));

// These work without a loaded backlog: they are the way to get one.
const WITHOUT_DATA = ['app.set_folder', 'data.resolve'];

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

  // For changes that replace everything: a dialog would lose its item, in either mode.
  const mayReplace = () => {
    mayChange();
    if (app().open.dialog || app().open.question) throw agentError('busy', 'the user has a dialog open; try again later');
  };

  // Show a question for a moment. The user can stop the agent there.
  const ask = async (title, message, confirmLabel, danger = true) => {
    if (!visible()) return;
    if (!(await app().playQuestion({ title, message, confirmLabel, danger }))) throw agentError('busy', 'the user cancelled, so nothing was changed');
  };

  // Files that the agent names. `call` tells the app which path that was.
  const file = async (work) => {
    try { return await work; }
    catch (e) { throw e.opened ? agentError('internal', `The folder is open now, but: ${e.message}`) : invalid(e.message); }
  };

  const needBackup = async (name) => {
    if (!(await app().listBackups()).some(b => b.name === name)) throw agentError('not_found', `no backup ${name}; backups.list has the names`);
  };

  const saved = async (save = app().saveAll) => {
    const error = await save();
    if (!error) return;
    if (error.code === 'conflict') {
      throw agentError('busy', 'Not saved yet: backlog.md was changed by another program, and the user has to choose a version');
    }
    throw agentError('internal', `The change is on screen but could not be saved: ${error.message}`);
  };

  // After a change to items. In a quick series the file follows up to 3 s after the answer.
  const savedSoon = () => saved(app().saveOrLater);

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
      const { has_body, note_count, ...rest } = brief(it, pathOf(id));
      return {
        ...rest, body: it.body || '', notes: it.notes || [], children: subItems(it.children),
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
      await savedSoon();
      return answer(node.id);
    },

    'items.edit': async ({ ids, add_tags, remove_tags, add_note, remove_notes, ...args }) => {
      mayChange(ids);
      ids = [...new Set(ids)];
      if (args.title !== undefined && ids.length > 1) throw invalid('title can only be changed for one item at a time');
      const patch = readFields(args);
      const add = readTags(add_tags || []), remove = readTags(remove_tags || []);
      if (add_note !== undefined) readNote(add_note);
      const editsNotes = add_note !== undefined || remove_notes?.length > 0, now = Date.now();
      if (!Object.keys(patch).length && !add.length && !remove.length && !editsNotes) throw invalid('give at least one field to change');
      const notesFor = (it) => withNote((it.notes || []).filter(n => !remove_notes?.includes(n.at)), add_note, now);
      const patchFor = (it) => ({ ...tagsFor(it), ...(editsNotes && { notes: notesFor(it) }) });
      const tagsFor = (it) => !add.length && !remove.length ? patch
        : { ...patch, tags: [...new Set([...(patch.tags || it.tags || []), ...add])].filter(t => !remove.includes(t)) };
      for (const id of ids) {
        const missing = remove_notes?.find(at => !need(id).notes?.some(n => n.at === at));
        if (missing) throw agentError('not_found', `item ${id} has no note from ${missing}; items.get has the times`);
      }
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
        if (add_note !== undefined) log.push({ itemId: id, action: 'note_added', details: 'by an agent' });
        next = editItem(next, id, () => item);
      }
      app().edit(() => next, log, 'Changed by an agent');
      if (visible()) app().show(ids);
      await savedSoon();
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
      await savedSoon();
      return answer(moved.id);
    },

    'items.delete': async ({ ids }) => {
      mayChange(ids, true);
      ids.forEach(need);
      if (visible()) {
        await show(ids);
        mayChange();
        const items = topmost(entries(), ids);
        await ask(`Delete ${items.length} item${items.length > 1 ? 's' : ''}?`,
          items.slice(0, 5).map(it => it.title).join(', ') + (items.length > 5 ? ', …' : ''), 'Delete');
      }
      const items = topmost(entries(), ids);
      app().edit(all => items.reduce((list, it) => removeItem(list, it.id), all),
        items.map(it => ({ itemId: it.id, action: 'item_deleted', details: `final: ${it.status}` })), 'Deleted by an agent');
      await savedSoon();
      return { deleted: items.map(it => ({ id: it.id, title: it.title })) };
    },

    'archive.find': async ({ query, limit = 50, offset = 0 }) => {
      const archive = await app().loadArchive();
      const items = [];
      let total = 0;
      walkTree(archive, (it, depth) => {
        if (query && !searchText(it).includes(query.trim().toLowerCase())) return;
        if (++total > offset && items.length < limit) items.push({ ...brief(it), archived: it.archived, ...(depth && { inside_archived_item: true }) });
      });
      return { total, items, ...more(total, offset, items.length) };
    },

    'archive.get': async ({ id }) => {
      const it = findItem(await app().loadArchive(), id);
      if (!it) throw agentError('not_found', `no item ${id} in the archive; look it up with archive.find`);
      const { has_body, note_count, ...rest } = brief(it);
      return { ...rest, archived: it.archived, body: it.body || '', notes: it.notes || [], children: subItems(it.children) };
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
      const { view, filters, tweaks, open, rows, opened } = app();
      const list = document.querySelector('.content-scroll')?.getBoundingClientRect();
      const onScreen = !list ? [] : [...document.querySelectorAll('.content-scroll .row[data-id]')].filter(row => {
        const box = row.getBoundingClientRect();
        return box.bottom > list.top && box.top < Math.min(list.bottom, window.innerHeight);
      }).map(row => row.dataset.id);
      const byId = new Map(rows.map(r => [r.item.id, r]));
      return {
        page: view, ...Object.fromEntries(Object.entries(SETTINGS).map(([name, key]) => [name, tweaks[key]])),
        filters: { query: filters.text, status: filters.statuses, priority: filters.priorities, tags: filters.tags, due: filters.dueRange, scope: filters.scope },
        opened: opened ? { id: opened.item.id, title: opened.item.title, path: opened.parents.map(p => p.title) } : null,
        dialog: open.dialog ? { kind: open.dialog.mode, id: open.dialog.itemId } : open.question ? { kind: 'question' } : null,
        rows: rows.length,
        on_screen: onScreen.map(id => byId.get(id)).filter(Boolean)
          .map(r => ({ id: r.item.id, title: r.item.title, status: r.item.status, level: r.level, ...(r.hasChildren && { expanded: r.expanded }) })),
      };
    },

    'view.set': async (args) => {
      const filters = toFilters(args);
      if ((Object.keys(filters).length || args.clear_filters) && app().typing()) {
        throw agentError('busy', 'the user is typing a search');
      }
      if (args.open) need(args.open);
      const all = (list) => list?.includes('all');
      const change = {};
      if (all(args.expand) || all(args.collapse)) {
        walkTree(entries(), it => { if (it.children?.length) change[it.id] = !!all(args.expand); });
      }
      for (const [list, open] of [[args.expand, true], [args.collapse, false]]) {
        for (const id of list || []) if (id !== 'all') { need(id); change[id] = open; }
      }
      app().set({
        page: args.page ?? (args.open !== undefined ? 'backlog' : undefined), expanded: change, open: args.open,
        settings: Object.fromEntries(Object.entries(SETTINGS).filter(([name]) => args[name] !== undefined).map(([name, key]) => [key, args[name]])),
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

    'history.list': ({ id, limit = 50, offset = 0 }) => {
      const rows = app().data().history.filter(h => !id || h.itemId === id);
      const page = rows.slice(offset, offset + limit).map(({ timestamp, itemId, action, details }) => ({ timestamp, id: itemId, action, details }));
      return { total: rows.length, rows: page, ...more(rows.length, offset, page.length) };
    },

    'backups.list': async ({ limit = 20, offset = 0 }) => {
      const list = await app().listBackups();
      const page = list.slice(offset, offset + limit);
      return { total: list.length, backups: page, ...more(list.length, offset, page.length) };
    },

    'backups.restore': async ({ name }) => {
      mayReplace();
      await needBackup(name);
      await ask('Restore this backup?', name, 'Restore', false);
      await saved(); // unsaved edits would be missing in the backup of the current version
      await app().restoreBackup(name);
      return { restored: name, items: countAll(entries()) };
    },

    'stats.get': ({ range = 'week' }) => {
      const { stats, history } = app().data();
      const { labels, series, kpis } = computeRangeStats(range, stats, history);
      const value = (k) => ({ value: k.value, change: k.delta });
      return {
        range, created: value(kpis.created), done: value(kpis.completed), done_per_week: value(kpis.throughput),
        completion_rate: value(kpis.rate), days_in_progress: stats.avgInProgressDays, most_active: stats.mostActiveProject,
        chart: labels.map((label, i) => ({ label, ...Object.fromEntries(Object.entries(series).map(([k, list]) => [k, list[i]]).filter(([, n]) => n)) })),
      };
    },

    'data.export': async ({ format = 'md', backup, path }, call) => {
      if (backup) await needBackup(backup);
      const text = backup ? await Storage.readBackup(backup) : await exportText(app().data(), format);
      if (path !== undefined) {
        await file(Storage.backend.agentWriteFile(call, text));
        return { path, characters: text.length };
      }
      if (text.length > PREVIEW_LENGTH) throw agentError('too_large', `${text.length} characters; give a path to write it to a file`);
      return { text };
    },

    'data.import': async ({ format = 'md', text, path }, call) => {
      mayReplace();
      if ((text === undefined) === (path === undefined)) throw invalid('give either text or path');
      const content = path === undefined ? text : await file(Storage.backend.agentReadFile(call));
      const data = await file(readImport(content, format, path ?? 'the text'));
      const count = countAll(data.entries);
      await ask('Replace the whole backlog?', `${count} imported items replace the ${countAll(entries())} items here.`, 'Import');
      app().import(data);
      await saved();
      return { items: count };
    },

    'data.save': async () => {
      mayChange();
      app().forceSave();
      await saved();
      const list = await app().listBackups();
      return { saved: true, backups: list.length, newest_backup: list[0]?.name };
    },

    'data.compact_history': async () => {
      mayChange();
      const before = app().data().history.length;
      await ask('Compact the history?', `Only the latest 200 of ${before} rows stay.`, 'Compact');
      app().compactHistory();
      await saved();
      return { before, after: app().data().history.length };
    },

    'data.resolve': async ({ keep }) => {
      const { open, hasData } = app();
      if (open.dialog || (open.question && !open.conflict)) throw agentError('busy', 'the user has a dialog open; try again later');
      if (keep === 'mine') {
        if (!open.conflict) throw invalid('there is no conflict; keep "mine" only answers that question');
        app().keepMine();
        await saved();
      } else {
        if (hasData && !open.conflict) await saved();
        try { await app().loadFromDisk(); }
        catch (e) { throw agentError('internal', `The backlog could not be loaded: ${e.message}`); }
        finally { await settled(); }
      }
      return { kept: keep, items: countAll(entries()) };
    },

    'app.set_folder': async ({ path }, call) => {
      mayReplace();
      if (app().hasData) await saved();
      await ask('Open another folder?', path, 'Open', false);
      try { await file(app().openFolder(() => Storage.backend.agentOpenFolder(call))); }
      finally { await settled(); }
      return { file: app().data().health.masterPath, items: countAll(entries()) };
    },

    'app.open_link': async ({ url }) => {
      const link = externalUrl(url);
      if (!link) throw invalid('only web and mail links can be opened');
      await Storage.openExternal(link);
      return { opened: link };
    },

    'app.info': async () => {
      const { saveState, dirty, build } = app();
      const { health } = app().data();
      const files = await Storage.getHealthInfo();
      return {
        version: build?.version, commit: build?.commit,
        file: app().data().health.masterPath, items: countAll(entries()), by_status: countByStatus(entries()),
        tags: allTags(entries()).slice(0, 50), unsaved_changes: dirty(), last_saved: saveState.lastSaved,
        integrity_ok: health.integrityOk, bytes: files.masterSize, archive_bytes: files.archiveSize,
        backups_folder: files.backupsPath, history_rows: app().data().history.length,
      };
    },
  };
}

// Runs calls one after another. `app()` as above.
function createAgent(app) {
  const methods = agentMethods(app);
  let queue = Promise.resolve();
  return (method, args, call) => {
    const run = queue.then(async () => {
      if (!methods[method]) throw agentError('not_found', `no method ${method}`);
      const { settled, notReady } = app();
      const problem = WITHOUT_DATA.includes(method) && settled ? null : notReady();
      if (problem) throw agentError('busy', problem);
      return methods[method](args, call);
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

Object.assign(window, { createAgent, agentMethods, AgentCard, NO_FILTERS, MAX_LEVELS, changedItem, newItem, placeItem, dropPlace, findItems });
