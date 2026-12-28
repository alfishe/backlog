// The data side of the agent methods (A3).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { loadApp, item, plain, random, web } = require('./load');

const app = loadApp({ document: { hidden: true } });
const { Parser, changedItem, newItem, placeItem, dropPlace, findItems, findItem, assignIds, walkTree } = app;
const tree = (...entries) => { assignIds(entries); return entries; };
const fails = (fn, message) => assert.throws(fn, e => e.code === 'invalid_argument' && message.test(e.message));

test('A3: the page has exactly the methods that agents are told about', () => {
  const listed = JSON.parse(fs.readFileSync(path.join(web, '../src-tauri/agent/methods.json'), 'utf8')).map(m => m.name);
  assert.deepEqual(Object.keys(app.agentMethods(() => {})).sort(), listed.sort());
});

test('A3: new items are checked and get what the dialog would give them', () => {
  const made = newItem({ title: ' A ', due: '', tags: ['#x', 'x'], children: [{ title: 'B', status: 'done' }] }, [], '', 1);
  assert.equal(made.title, 'A');
  assert.deepEqual(plain(made.tags), ['x']);
  assert.equal(made.priority, 'P2');
  assert.equal(made.children[0].progress, 100);
  const make = (args, level = 1) => () => newItem({ title: 'A', ...args }, [], '', level);
  fails(make({ title: '  ' }), /empty/);
  fails(make({ title: 'a\nb' }), /one line/);
  fails(make({ title: '[P0] a' }), /priority/);
  fails(make({ title: 'a *(due: x)*' }), /fields/);
  fails(make({ due: '2026-02-30' }), /date/);
  fails(make({ due: 'tomorrow' }), /date/);
  fails(make({ tags: ['two words'] }), /one word/);
  fails(make({ children: [{ title: 'b', stauts: 'done' }] }), /unknown field stauts/);
  fails(make({ children: [{}] }), /title/);
  fails(make({ children: [{ title: 'too deep' }] }, 10), /10 levels/);
});

test('A3: status, progress and reason belong together', () => {
  const change = (old, patch) => changedItem(item('A', old), patch);
  assert.equal(change({ progress: 50 }, { status: 'done' }).progress, 100);
  assert.equal(change({ status: 'done', progress: 100 }, { status: 'open' }).progress, 75);
  assert.equal(change({ status: 'done', progress: 100 }, { status: 'open', progress: 0 }).progress, 0);
  assert.equal(change({ status: 'blocked', reason: 'x' }, { status: 'open' }).reason, null);
  assert.equal(change({ status: 'blocked', reason: 'x' }, { priority: 'P0' }).reason, 'x');
});

test('A3: moving keeps everything and refuses what is impossible', () => {
  const entries = tree(item('A', { children: [item('A1', { children: [item('A2')] })] }), item('B'), item('C', { children: [item('A1')] }));
  const [a, b, c] = entries;
  const before = plain(entries);
  const { entries: next, moved, ids } = placeItem(entries, a.children[0].id, { parent: c.id });
  assert.deepEqual(plain(entries), before, 'the old tree is not touched');
  const target = next[2];
  assert.deepEqual(plain(target.children.map(it => it.title)), ['A1', 'A1']);
  assert.equal(new Set(target.children.map(it => it.id)).size, 2);
  assert.equal(ids[a.children[0].id], moved.id);
  assert.equal(moved.children[0].title, 'A2');

  const order = (args) => placeItem(entries, a.id, args).entries.map(it => it.title).join('');
  assert.equal(order({ after: c.id }), 'BCA');
  assert.equal(order({ before: c.id }), 'BAC');
  assert.equal(order({ parent: '' }), 'BCA');

  const place = (id, to) => () => placeItem(entries, id, to);
  fails(place(a.id, { parent: a.children[0].id }), /below itself/);
  fails(place(a.id, { after: a.id }), /next to itself/);
  fails(place(a.id, {}), /parent, before or after/);
  fails(place(a.id, { before: b.id, after: c.id }), /not both/);
  fails(place(a.id, { before: b.id, parent: c.id }), /below that parent/);
  const chain = (n) => item(`level ${n}`, { children: n < 9 ? [chain(n + 1)] : [] });
  const deep = tree(chain(1), item('x', { children: [item('y')] }), item('z'));
  let ninth = deep[0];
  while (ninth.children.length) ninth = ninth.children[0];
  fails(() => placeItem(deep, deep[1].id, { parent: ninth.id }), /10 levels/);
  assert.equal(placeItem(deep, deep[2].id, { parent: ninth.id }).moved.level, 10);
  assert.throws(place(a.id, { parent: 'nope' }), { code: 'not_found' });
});

test('A3: a dropped item goes next to the row, into it, or first below an open one', () => {
  const entries = tree(item('A', { children: [item('a1'), item('a2')] }), item('B'));
  const [a, b] = entries;
  const drop = (id, target, zone, open) => {
    const names = list => list.map(it => it.title + (it.children.length ? `(${names(it.children)})` : '')).join(' ');
    return names(placeItem(entries, id, dropPlace(target, zone, open)).entries);
  };
  assert.equal(drop(b.id, a, 'before', true), 'B A(a1 a2)');
  assert.equal(drop(b.id, a, 'inside', true), 'A(a1 a2 B)');
  assert.equal(drop(b.id, a, 'after', true), 'A(B a1 a2)');
  assert.equal(drop(a.id, b, 'after', false), 'B A(a1 a2)');
  assert.equal(drop(a.children[0].id, b, 'before', false), 'A(a2) a1 B');
  assert.equal(drop(a.children[0].id, b, 'inside', false), 'A(a2) B(a1)');
});

test('A3: random moves lose nothing, keep IDs unique, and are the same after loading the file', async () => {
  const next = random(7);
  const pick = (list) => list[Math.floor(next() * list.length)];
  let entries = [];
  for (let i = 0; i < 40; i++) entries.push(newItem({ title: `T${i % 9}`, children: i % 3 ? [] : [{ title: 'c' }, { title: 'c' }] }, entries, '', 1));
  let moves = 0;
  for (let i = 0; i < 600; i++) {
    const all = [];
    walkTree(entries, it => all.push(it));
    const to = pick([{ parent: pick(all).id }, { parent: '' }, { before: pick(all).id }, { after: pick(all).id }]);
    try { ({ entries } = placeItem(entries, pick(all).id, to)); moves++; }
    catch (e) { assert.equal(e.code, 'invalid_argument', e.stack); }
    const ids = [];
    walkTree(entries, it => ids.push(it.id));
    assert.equal(ids.length, all.length);
    assert.equal(new Set(ids).size, ids.length);
  }
  assert.ok(moves > 200, String(moves));
  const parsed = await Parser.parse(await Parser.serialize({ entries, history: [] }));
  const shape = (list) => list.map(it => [it.title, shape(it.children || [])]);
  assert.deepEqual(plain(shape(parsed.entries)), plain(shape(entries)));
});

test('A8: importing takes only what a file would keep', async () => {
  const { readImport, exportText } = app;
  const data = { entries: tree(item('A', { body: 'x', tags: ['t'], children: [item('B')] })), history: [], meta: {} };
  for (const format of ['md', 'json']) {
    const { entries } = await readImport(await exportText(data, format), format, 'f');
    assert.deepEqual(plain(entries.map(it => [it.title, it.body, it.tags, it.children[0].title])), [['A', 'x', ['t'], 'B']]);
  }
  const { entries: [odd] } = await readImport('{"entries":[{"title":"A","evil":1,"children":[]}]}', 'json', 'f');
  assert.equal(odd.evil, undefined);
  assert.ok(Array.isArray(odd.tags));
  for (const text of ['{}', 'null', '{"entries":[]}', '{"entries":5}', '[]', '{']) await assert.rejects(readImport(text, 'json', 'f'));
  await assert.rejects(readImport('', 'md', 'f'), /no items/);
});

test('A3: finding gives pages, paths and only what is set', () => {
  const entries = tree(item('Low', { priority: 'P3' }), item('Work', { children: [item('Fix bug', { tags: ['ui'], body: 'x' }), item('Bug two', { status: 'done', progress: 100 })] }));
  const found = plain(findItems(entries, { query: 'BUG' }, false));
  assert.equal(found.total, 2);
  assert.deepEqual(found.items[0], { id: entries[1].children[0].id, title: 'Fix bug', status: 'open', priority: 'P1', path: ['Work'], tags: ['ui'], has_body: true });
  assert.equal(found.more, undefined);
  assert.deepEqual(plain(findItems(entries, { query: 'bug', limit: 1 }, false).more), { left: 1, next_offset: 1 });
  const last = findItems(entries, { query: 'bug', limit: 1, offset: 1 }, false);
  assert.deepEqual([last.items[0].title, last.more], ['Bug two', undefined]);
  assert.equal(findItems(entries, { status: ['done'], parent: entries[1].id }, false).items[0].path[0], 'Work');
  assert.equal(findItems(entries, {}, true).items[0].title, 'Work');
  assert.equal(findItems(entries, { parent: entries[1].id }, false).total, 2);
  assert.throws(() => findItems(entries, { parent: 'nope' }, false), { code: 'not_found' });
});
