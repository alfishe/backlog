const test = require('node:test');
const assert = require('node:assert/strict');
const { loadApp, item, plain } = require('./load');

// One folder that several windows open, each in its own way.
const kinds = {
  desktop: disk => ({ __TAURI__: { core: { invoke: async (command, args) => {
    if (command === 'load') return { exists: disk.text !== null, content: disk.text ?? '', rev: '' };
    assert.equal(command, 'save_view');
    disk.write(args.content);
  } } } }),
  server: disk => ({ fetch: async (url, options) => {
    assert.equal(url, '/api/view');
    if (options) disk.write(JSON.parse(options.body).content);
    return { ok: true, status: 200, json: async () => ({ content: disk.text }) };
  } }),
  folder: () => ({}),
  browser: () => ({}),
};

function open(kind, disk, entries, collapsed = [], sort = 'priority') {
  const app = loadApp(kinds[kind](disk));
  app.Storage.backend = { desktop: app.TauriBackend, server: app.ApiBackend, folder: app.DirectBackend, browser: app.BrowserStorageBackend }[kind];
  if (kind === 'folder') {
    app.DirectBackend._readFile  = async name => { assert.equal(name, 'view.json'); return disk.text; };
    app.DirectBackend._writeFile = async (name, text) => disk.write(text);
  }
  if (kind === 'browser') {
    app.BrowserStorageBackend._get = async () => disk.text ?? undefined;
    app.BrowserStorageBackend._set = async (key, text) => { assert.equal(key, 'view'); disk.write(text); };
  }
  const win = { app, entries, sort, collapsed: new Set(collapsed), applied: 0 };
  win.ids = () => new Set(app.idsInFile(win.entries).values());
  win.sync = () => app.Storage.syncView(
    () => ({ sort: win.sort, collapsed: [...win.collapsed], ids: win.ids() }),
    change => {
      win.applied++;
      if (change.sort) win.sort = change.sort;
      for (const [id, open] of Object.entries(change.expanded)) open ? win.collapsed.delete(id) : win.collapsed.add(id);
    });
  win.shows = (...ids) => assert.deepEqual([...win.collapsed].sort(), ids.sort());
  return win;
}

const newDisk = (text = null) => ({ text, writes: 0, write(t) { this.text = t; this.writes++; } });
const app0 = loadApp();
function tree(...titles) {
  const entries = titles.map(t => item(t, { children: [item('child of ' + t)] }));
  app0.assignIds(entries);
  return entries;
}
const T = tree('A', 'B', 'C');
const [A, B, C] = T.map(it => it.id);
const parse = disk => JSON.parse(disk.text);

for (const kind of Object.keys(kinds)) {
  test(`V1 ${kind}: rows and sorting are there after a restart`, async () => {
    const disk = newDisk();
    const one = open(kind, disk, T);
    await one.sync();
    assert.equal(disk.writes, 0, 'nothing to remember, no file');
    one.collapsed.add(B); one.sort = 'manual';
    await one.sync();
    assert.deepEqual(parse(disk), { version: 1, sort: 'manual', collapsed: [B] });
    await one.sync();
    assert.equal(disk.writes, 1, 'written only after a change');
    const two = open(kind, disk, T, [A]); // this app remembered something else
    await two.sync();
    two.shows(B);
    assert.equal(two.sort, 'manual');
    assert.equal(disk.writes, 1);
  });

  test(`V2 ${kind}: two windows keep each other's changes`, async () => {
    const disk = newDisk();
    const one = open(kind, disk, T), two = open(kind, disk, T);
    await one.sync(); await two.sync();
    one.collapsed.add(A); two.collapsed.add(B);
    await one.sync(); await two.sync(); await one.sync();
    one.shows(A, B); two.shows(A, B);
    one.collapsed.delete(B); two.sort = 'manual';
    await one.sync(); await two.sync(); await one.sync();
    one.shows(A); two.shows(A);
    assert.equal(one.sort, 'manual');
    const { writes } = disk;
    for (let i = 0; i < 3; i++) { await one.sync(); await two.sync(); }
    assert.equal(disk.writes, writes, 'they come to rest');
  });

  test(`V3 ${kind}: a damaged file harms nothing and is replaced by the next change`, async () => {
    for (const text of ['', '{"collapsed": [', '[]', 'null', '7']) {
      const disk = newDisk(text);
      const one = open(kind, disk, T, [A]);
      await one.sync();
      one.shows(A);
      one.collapsed.add(B);
      await one.sync();
      assert.deepEqual(parse(disk).collapsed, [A, B].sort());
    }
  });
}

test('V3: a file that was fine and then breaks changes nothing on screen', async () => {
  const disk = newDisk();
  const one = open('server', disk, T, [A]);
  await one.sync();
  for (const text of ['{"coll', null]) {
    disk.text = text;
    await one.sync();
    one.shows(A);
  }
});

test('V3: wrong values are ignored', async () => {
  const one = open('server', newDisk(JSON.stringify({ sort: 'random', collapsed: [A, 5, null, {}] })), T);
  await one.sync();
  one.shows(A);
  assert.equal(one.sort, 'priority');
  const two = open('server', newDisk('\uFEFF{"collapsed": "all"}'), T);
  await two.sync();
  two.shows();
});

test('V4: fields of a newer version are kept', async () => {
  const disk = newDisk(JSON.stringify({ version: 2, filters: [{ name: 'Focus' }], collapsed: [A] }));
  const one = open('server', disk, T);
  await one.sync();
  one.collapsed.add(C);
  await one.sync();
  assert.deepEqual(parse(disk), { version: 2, filters: [{ name: 'Focus' }], sort: 'priority', collapsed: [A, C].sort() });
});

test('V5: a deleted item leaves the file, one that is not loaded yet stays', async () => {
  const disk = newDisk(JSON.stringify({ collapsed: [A, B, 'i-added-elsewhere'] }));
  const one = open('server', disk, T);
  await one.sync();
  one.entries = T.slice(1);
  await one.sync();
  assert.deepEqual(parse(disk).collapsed, [B, 'i-added-elsewhere'].sort());
});

test('V6: after renaming and moving, IDs are those of the next load', async () => {
  const entries = structuredClone(T);
  entries[0].title = 'New name';            // keeps its ID until the next load
  entries.push(entries.shift());
  const twin = structuredClone(entries[0]); // same title as another
  twin.id = 'i-twin'; twin.children[0].id = 'i-twin-child';
  entries.push(twin);
  const ids = app0.idsInFile(entries);
  const { entries: loaded } = await app0.Parser.parse(await app0.Parser.serialize({ entries, history: [] }));
  const now = [], next = [];
  app0.walkTree(entries, it => now.push(ids.get(it.id)));
  app0.walkTree(loaded, it => next.push(it.id));
  assert.equal(new Set(next).size, 8);
  assert.deepEqual(now, next);
});

test('V7: an old server, no backend and a failing disk', async () => {
  const old = open('server', newDisk(), T, [A]);
  old.app.fetch = async () => ({ ok: false, status: 404 });
  await old.sync();
  old.shows(A);
  old.app.Storage.backend = null;
  await old.sync();
  const disk = newDisk();
  const one = open('server', disk, T);
  await one.sync();
  one.collapsed.add(A);
  const { write } = disk;
  disk.write = () => { throw new Error('disk full'); };
  await assert.rejects(one.sync(), /disk full/);
  disk.write = write;
  await one.sync();
  assert.deepEqual(parse(disk).collapsed, [A], 'written by the next try');
});

test('V8: another folder starts from its own file', async () => {
  const disk = newDisk(JSON.stringify({ collapsed: [A] }));
  const one = open('server', disk, T);
  await one.sync();
  await one.app.Storage.connect(async () => { disk.text = JSON.stringify({ sort: 'manual', collapsed: [C] }); disk.writes = 0; });
  await one.sync();
  one.shows(C);
  assert.equal(one.sort, 'manual');
  assert.equal(disk.writes, 0);
});

test('V9: the poller syncs the view even while the backlog has unsaved edits', async () => {
  const { SyncPoller } = loadApp();
  let ticks = 0;
  SyncPoller.start({ isDirty: () => true, onChange: () => {}, onTick: async () => { ticks++; } });
  await SyncPoller._tick();
  assert.equal(ticks, 1);
});

test('V10: a change made just before the page was closed is not lost', async () => {
  const disk = newDisk();
  const one = open('server', disk, T);
  await one.sync();
  one.collapsed.add(A);
  await one.sync();
  one.collapsed.add(B); // and closed before the next sync
  const two = open('server', disk, T, one.collapsed);
  two.app.Storage.viewState = plain(one.app.Storage.viewState);
  disk.text = JSON.stringify({ collapsed: [A, C] }); // changed elsewhere meanwhile
  await two.sync();
  two.shows(A, B, C);
  assert.deepEqual(parse(disk).collapsed, [A, B, C].sort());
  for (const wrong of [undefined, null, 5, { sort: 'x', collapsed: [] }, { sort: 'manual' }]) {
    two.app.Storage.viewState = wrong;
    assert.equal(two.app.Storage.viewState, null);
  }
});
