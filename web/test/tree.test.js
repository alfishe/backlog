// J8: the fast versions of edit, filter and sort give the same result as the simple ones
// they replaced. Those copied the whole tree each time; they are kept here as the reference.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadApp, item, plain, random } = require('./load');
const { generate } = require('./generate');

const { Parser, assignIds, walkTree, findItem, isOverdue, daysBetween, parseDate, PRIORITIES,
  editItem, removeItem, moveItem, moveBefore, matchItems, flattenRows, openedItem } = loadApp();

const old = {
  filter(items, f) {
    const matches = it => {
      if (f.statuses.length && !f.statuses.includes(it.status)) return false;
      if (f.priorities.length && !f.priorities.includes(it.priority)) return false;
      if (f.tags.length && !(it.tags || []).some(t => f.tags.includes(t))) return false;
      if (f.dueRange) {
        const d = it.due ? daysBetween(parseDate(it.due), new Date()) : null;
        if (f.dueRange === 'overdue' && !isOverdue(it)) return false;
        if (f.dueRange === 'month' && !(d !== null && d >= 0 && d <= 30)) return false;
      }
      const hay = [it.title, it.body, it.reason, ...(it.tags || [])].filter(Boolean).join(' ').toLowerCase();
      return !f.text || hay.includes(f.text.toLowerCase());
    };
    return items.flatMap(it => {
      const children = old.filter(it.children, f), _matches = matches(it);
      return _matches || children.length ? [{ ...it, children, _matches }] : [];
    });
  },
  rows(entries, f, byPriority, expandedMap) {
    const none = !f.statuses.length && !f.priorities.length && !f.tags.length && !f.dueRange && !f.text;
    let tree = structuredClone(none ? entries : old.filter(entries, f));
    if (byPriority) (function sort(list) {
      list.sort((a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority));
      list.forEach(it => sort(it.children));
    })(tree);
    if (f.scope === 'top') tree = tree.map(it => ({ ...it, children: [] }));
    let count = 0;
    walkTree(tree, () => count++);
    const rows = [];
    (function add(list, depth) {
      for (const it of list) {
        const hasChildren = it.children.length > 0;
        const open = !!((expandedMap[it.id] ?? !it.collapsed) || (f.text && it._matches !== true && hasChildren));
        const same = list.filter(x => x.priority === it.priority), at = same.indexOf(it);
        rows.push([it.id, depth, open, hasChildren, !!(f.text && it._matches === false), at > 0, at < same.length - 1]);
        if (open && hasChildren) add(it.children, depth + 1);
      }
    })(tree, 0);
    return { rows, count };
  },
  parentList(items, id) {
    for (const it of items) {
      if (it.id === id) return items;
      const found = old.parentList(it.children, id);
      if (found) return found;
    }
    return null;
  },
  move(entries, id, dir) {
    const list = old.parentList(entries, id), i = list.findIndex(x => x.id === id);
    let j = i + dir;
    while (j >= 0 && j < list.length && list[j].priority !== list[i].priority) j += dir;
    if (j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
  },
  reorder(entries, id, targetId) {
    const list = old.parentList(entries, id);
    if (id === targetId || list !== old.parentList(entries, targetId)) return;
    const [dragged] = list.splice(list.findIndex(x => x.id === id), 1);
    list.splice(list.findIndex(x => x.id === targetId), 0, dragged);
  },
  remove(entries, id) {
    const list = old.parentList(entries, id);
    list.splice(list.findIndex(x => x.id === id), 1);
  },
};

const allItems = entries => { const all = []; walkTree(entries, it => all.push(it)); return all; };
function backlog(seed) {
  const { entries } = generate({ items: 120, seed });
  assignIds(entries);
  return entries;
}
function freeze(items) { items.forEach(it => { freeze(it.children); Object.freeze(it); }); return Object.freeze(items); }

test('J8: rows are the same for random filters, sorting and collapsed items', () => {
  let filtered = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const next = random(seed), entries = freeze(backlog(seed)), all = allItems(entries);
    const some = (list, p) => next() < p ? list.filter(() => next() < 0.4) : [];
    const f = {
      statuses: some(['open', 'done', 'blocked', 'cancelled'], 0.3), priorities: some(PRIORITIES, 0.3),
      tags: some(['tag1', 'urgent', 'café', 'fix'], 0.2), dueRange: next() < 0.2 ? (next() < 0.5 ? 'overdue' : 'month') : null,
      text: next() < 0.5 ? ['fix', 'ОТЧЁТ', 'task 1', 'n', 'zzz'][Math.floor(next() * 5)] : '', scope: next() < 0.2 ? 'top' : 'all',
    };
    const expandedMap = Object.fromEntries(all.filter(() => next() < 0.3).map(it => [it.id, next() < 0.5]));
    const byPriority = next() < 0.5, topOnly = f.scope === 'top';
    const expected = old.rows(entries, f, byPriority, expandedMap);
    const matches = matchItems(entries, f);
    const rows = flattenRows(entries, { matches, byPriority, topOnly, expandedMap, searching: !!f.text });
    assert.deepEqual(plain(rows.map(r => [r.item.id, r.depth, r.expanded, r.hasChildren, r.dimmed, r.canMoveUp, r.canMoveDown])),
      plain(expected.rows), `seed ${seed}`);
    assert.equal(topOnly ? rows.length : matches ? matches.size : all.length, expected.count, `seed ${seed}`);
    if (matches) filtered++;
  }
  assert.ok(filtered > 50 && filtered < 150);
});

test('J8: random edits give the same tree, and never change the previous one', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const next = random(seed), reference = backlog(seed);
    let entries = freeze(backlog(seed));
    for (let step = 0; step < 40; step++) {
      const all = allItems(entries), pick = () => all[Math.floor(next() * all.length)].id;
      const id = pick(), kind = Math.floor(next() * 5);
      if (kind === 0) {
        entries = editItem(entries, id, it => ({ ...it, status: 'done' }));
        findItem(reference, id).status = 'done';
      } else if (kind === 1) {
        entries = removeItem(entries, id);
        old.remove(reference, id);
      } else if (kind === 2) {
        const siblings = old.parentList(reference, id), target = siblings[Math.floor(next() * siblings.length)].id;
        entries = moveBefore(entries, id, target);
        old.reorder(reference, id, target);
      } else if (kind === 3) {
        const target = pick(); // often in another list
        entries = moveBefore(entries, id, target);
        old.reorder(reference, id, target);
      } else {
        const dir = next() < 0.5 ? -1 : 1;
        entries = moveItem(entries, id, dir);
        old.move(reference, id, dir);
      }
      freeze(entries);
      assert.deepEqual(plain(entries), plain(reference), `seed ${seed}, step ${step}`);
      if (all.length < 10) break;
    }
  }
});

test('J8: an edit copies only the way to the item', () => {
  const entries = freeze(backlog(3));
  const parent = entries.find(it => it.children.length > 1);
  const after = editItem(entries, parent.children[0].id, it => ({ ...it, status: 'done' }));
  assert.equal(after.filter((it, i) => it !== entries[i]).length, 1);
  assert.equal(after[entries.indexOf(parent)].children[1], parent.children[1]);
  assert.equal(moveItem(entries, 'missing', 1), entries);
  assert.equal(removeItem(entries, 'missing'), entries);
});

test('J1: an item with 200,000 sub-items can be saved', async () => {
  const children = Array.from({ length: 200000 }, (_, i) => item(`Sub ${i}`));
  const text = await Parser.serialize({ entries: [item('Parent', { children })], history: [] });
  const { entries, checksumOk } = await Parser.parse(text);
  assert.equal(entries[0].children.length, 200000);
  assert.ok(checksumOk);
});

test('F1: an opened item shows what is in it, or its nearest parent once it is gone', () => {
  const entries = [item('A'), item('B', { children: [item('C', { collapsed: true, children: [item('D')] }), item('E')] })];
  assignIds(entries);
  const [, b] = entries, [c, e] = b.children, d = c.children[0];
  const at = path => { const o = openedItem(entries, path); return o && [o.item.title, ...o.parents.map(p => p.title)]; };
  assert.deepEqual(at([b.id, c.id, d.id]), ['D', 'B', 'C']);
  assert.deepEqual(at([b.id, 'gone', 'gone too']), ['B']);
  assert.equal(at(['gone']), null);
  assert.equal(openedItem(entries, undefined), null);
  const rows = (options) => flattenRows(b.children, { level: 2, ...options }).map(r => `${r.item.title}${r.level}${r.depth}`);
  assert.deepEqual(plain(rows({ open: true })), ['C20', 'D31', 'E20'], 'everything is open at first');
  assert.deepEqual(plain(rows({ open: true, expandedMap: { [c.id]: false } })), ['C20', 'E20']);
  assert.deepEqual(plain(rows({})), ['C20', 'E20']);
});
