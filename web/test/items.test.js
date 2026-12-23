const test = require('node:test');
const assert = require('node:assert/strict');
const { loadApp, item, plain } = require('./load');

const { Parser, planArchive, planRestore, newItemId, assignIds, walkTree } = loadApp();
const save = entries => Parser.serialize({ entries, history: [] });
const reload = async entries => (await Parser.parse(await save(entries))).entries;
const allIds = entries => { const ids = []; walkTree(entries, it => ids.push(it.id)); return ids; };
const titles = entries => { const t = []; walkTree(entries, it => t.push(it.title)); return t; };

const sample = () => reload([
  item('Work', { children: [item('Same'), item('Same', { status: 'done', children: [item('Deep')] }), item('Other')] }),
  item('Home', { children: [item('Same')] }),
  item('Work'),
]);

test('J6: the same file always gives the same unique IDs', async () => {
  const a = await sample();
  const ids = allIds(a);
  assert.deepEqual(allIds(await reload(a)), ids);
  assert.equal(new Set(ids).size, ids.length);
});

test('J6: a new item gets the ID that the next load computes', async () => {
  const entries = await sample();
  const parent = entries[0];
  const id = newItemId(parent.children, 'Same', parent.id);
  parent.children.push(item('Same', { id }));
  assert.equal((await reload(entries))[0].children[3].id, id);
});

test('J6: a new item never reuses the ID of a renamed or remaining sibling', async () => {
  const entries = await sample();
  entries[0].title = 'Renamed'; // keeps its ID until the next load
  const id = newItemId(entries, 'Work');
  assert.ok(!entries.some(it => it.id === id));
});

test('J6: restore after a reload finds the original parent', async () => {
  const entries = await sample();
  const target = entries[0].children[1];
  const a = planArchive(entries, [], [target.id], '2026-12-23');
  const b = planRestore(await reload(a.entries), await reload(a.archive), allIds(await reload(a.archive)));
  assert.equal(b.orphans.length, 0);
  assert.equal(b.archive.length, 0);
  assert.deepEqual(plain(titles(b.entries).sort()), plain(titles(entries).sort()));
  assert.ok(b.entries[0].children.some(it => it.children.some(c => c.title === 'Deep')));
  assert.equal(new Set(allIds(b.entries)).size, allIds(b.entries).length);
});

test('J6: archiving under an item renamed in this session still restores correctly', async () => {
  const entries = await sample();
  entries[0].title = 'Renamed';
  const a = planArchive(entries, [], [entries[0].children[2].id], '2026-12-23');
  const archive = await reload(a.archive);
  assert.equal(planRestore(await reload(a.entries), archive, [archive[0].id]).orphans.length, 0);
});

test('J6: a parent renamed after archiving gives a warning, not a loss', async () => {
  const entries = await sample();
  const a = planArchive(entries, [], [entries[1].children[0].id], '2026-12-23');
  a.entries[1].title = 'Renamed';
  const archive = await reload(a.archive);
  const b = planRestore(await reload(a.entries), archive, [archive[0].id]);
  assert.equal(b.orphans.length, 1);
  assert.equal(b.entries.at(-1).title, 'Same');
});

test('selecting a parent and its child archives each item once', async () => {
  const entries = await sample();
  const { archive, entries: left } = planArchive(entries, [], allIds(entries), '2026-12-23');
  assert.equal(left.length, 0);
  assert.deepEqual(plain(titles(archive)), plain(titles(entries)));
});

test('planning a move does not change the data on screen', async () => {
  const entries = await sample();
  const before = JSON.stringify(entries);
  const a = planArchive(entries, [], [entries[0].children[1].id], '2026-12-23');
  assert.equal(JSON.stringify(entries), before);
  const [e, ar] = [JSON.stringify(a.entries), JSON.stringify(a.archive)];
  planRestore(a.entries, a.archive, [a.archive[0].id]);
  assert.deepEqual([JSON.stringify(a.entries), JSON.stringify(a.archive)], [e, ar]);
});

test('imported items get IDs even if the file has none', () => {
  const entries = [{ title: 'A', children: [{ title: 'B' }] }, { title: 'A' }];
  assignIds(entries);
  assert.equal(new Set(allIds(entries)).size, 3);
});
