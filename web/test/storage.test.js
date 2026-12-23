const test = require('node:test');
const assert = require('node:assert/strict');
const { loadApp, item } = require('./load');

// In-memory folder with the File System Access API calls that DirectBackend uses.
function fakeFolder(files = {}) {
  const dir = {
    files, writes: [], failRead: null, failWrite: null,
    async getFileHandle(name, opts) {
      if (dir.failRead === name) throw Object.assign(new Error('disk error'), { name: 'NotReadableError' });
      if (!(name in files) && !opts?.create) throw Object.assign(new Error('missing'), { name: 'NotFoundError' });
      return {
        getFile: async () => ({ text: async () => files[name], size: files[name].length, lastModified: 0 }),
        createWritable: async () => {
          let text;
          return {
            write: async t => { text = t; },
            close: async () => {
              if (dir.failWrite === name) throw new Error('disk full');
              dir.writes.push(name);
              files[name] = text;
            },
          };
        },
      };
    },
    getDirectoryHandle: async () => (dir.backups ??= fakeFolder()),
  };
  return dir;
}

async function setup(titles = ['A']) {
  const app = loadApp();
  const md = (...t) => app.Parser.serialize({ entries: t.map(x => item(x)), history: [] });
  const dir = fakeFolder({ 'backlog.md': await md(...titles) });
  app.DirectBackend.dirHandle = dir;
  app.Storage.backend = app.DirectBackend;
  app.Storage.mode = 'direct';
  return { ...app, app, dir, md };
}

const poller = (SyncPoller, state) => SyncPoller.start({
  isDirty: () => state.dirty,
  onChange: async parsed => { state.seen.push(parsed.entries.map(e => e.title).join()); return true; },
});

test('J3: an edit that keeps the old marker is reloaded, once', async () => {
  const { Storage, SyncPoller, dir } = await setup();
  await Storage.open();
  const state = { dirty: false, seen: [] };
  poller(SyncPoller, state);
  await SyncPoller._tick();
  dir.files['backlog.md'] = dir.files['backlog.md'].replace('] A', '] Edited');
  await SyncPoller._tick();
  await SyncPoller._tick();
  assert.deepEqual(state.seen, ['Edited']);
});

test('J3: our own saves and new line endings are not external changes', async () => {
  const { Storage, SyncPoller, dir, md } = await setup();
  await Storage.open();
  const state = { dirty: false, seen: [] };
  poller(SyncPoller, state);
  await Storage.save(await md('A', 'B'));
  await SyncPoller._tick();
  dir.files['backlog.md'] = dir.files['backlog.md'].replace(/\n/g, '\r\n');
  await SyncPoller._tick();
  assert.deepEqual(state.seen, []);
  await Storage.save(await md('C'));
});

test('J3: a poll during a save waits for it', async () => {
  const { Storage, SyncPoller, md } = await setup();
  await Storage.open();
  const state = { dirty: false, seen: [] };
  poller(SyncPoller, state);
  const text = await md('B');
  await Promise.all([Storage.save(text), SyncPoller._tick()]);
  assert.deepEqual(state.seen, []);
});

test('J3: saving over an external edit is refused, and "keep mine" backs it up', async () => {
  const { Storage, dir, md } = await setup();
  await Storage.open();
  const external = await md('External');
  dir.files['backlog.md'] = external;
  const mine = await md('Mine');
  await assert.rejects(Storage.save(mine), { code: 'conflict' });
  assert.equal(dir.files['backlog.md'], external);
  await Storage.save(mine, { force: true });
  assert.equal(dir.files['backlog.md'], mine);
  assert.ok(Object.values(dir.backups.files).includes(external));
});

test('J4: after a read error nothing can be written', async () => {
  const { Storage, dir, md } = await setup();
  const before = dir.files['backlog.md'];
  dir.failRead = 'backlog.md';
  await assert.rejects(Storage.open(), /disk error/);
  dir.failRead = null;
  await assert.rejects(Storage.save(await md('X')), /not loaded/);
  await assert.rejects(Storage.save(await md('X'), { force: true }), /not loaded/);
  await assert.rejects(Storage.saveArchive(await md(), await md('X')), /not loaded/);
  assert.equal(dir.files['backlog.md'], before);
  await Storage.open(); // retry
  await Storage.save(await md('X'));
});

test('J4: a file whose items cannot be read is not treated as empty', async () => {
  const { Storage, dir, md } = await setup();
  const good = dir.files['backlog.md'];
  for (const bad of [good.replace('- [ ]', '* ( )'), 'shopping: milk']) {
    dir.files['backlog.md'] = bad;
    await assert.rejects(Storage.open(), /no items could be read/);
    await assert.rejects(Storage.save(good), /not loaded/);
  }
  for (const fine of ['', '# Backlog\n', await md()]) {
    dir.files['backlog.md'] = fine;
    await Storage.open();
  }
  delete dir.files['backlog.md'];
  await Storage.open();
  await Storage.save(good);
});

test('J4: archive actions need a readable, unchanged archive.md', async () => {
  const { Storage, dir, md } = await setup(['A', 'B']);
  dir.files['archive.md'] = await md('Old');
  await Storage.open();
  const plan = [await md('A'), await md('Old', 'B')];
  await assert.rejects(Storage.saveArchive(...plan), /archive.md was not loaded/);
  dir.failRead = 'archive.md';
  await assert.rejects(Storage.openArchive(), /disk error/);
  dir.failRead = null;
  await assert.rejects(Storage.saveArchive(...plan), /archive.md was not loaded/);
  await Storage.openArchive();
  const external = dir.files['archive.md'] = await md('Old', 'External');
  await assert.rejects(Storage.saveArchive(...plan), { code: 'conflict' });
  assert.equal(dir.files['archive.md'], external);
  assert.deepEqual(dir.writes, []);
});

test('J5: the destination file is written first, so a failure loses nothing', async () => {
  for (const [method, order] of [['saveArchive', ['archive.md', 'backlog.md']],
                                 ['restoreFromArchive', ['backlog.md', 'archive.md']]]) {
    const { Storage, dir, md } = await setup();
    dir.files['archive.md'] = await md('Old');
    await Storage.open();
    await Storage.openArchive();
    const source = dir.files[order[1]];
    dir.failWrite = order[1];
    const contents = [await md('new backlog'), await md('new archive')];
    await assert.rejects(Storage[method](...contents), /disk full/);
    assert.deepEqual(dir.writes, [order[0]]);
    assert.equal(dir.files[order[1]], source);
    assert.deepEqual([...order].sort(), ['archive.md', 'backlog.md']);
  }
});

test('a backend that reports failure makes the save fail', async () => {
  const { Storage, md } = await setup();
  const text = await md('A');
  Storage.backend = { load: async () => ({ content: text }), save: async () => ({ ok: false, error: 'quota' }) };
  await Storage.open();
  await assert.rejects(Storage.save(text), /quota/);
});

// Fake of the Rust side: same commands, revisions and error shape.
function fakeTauri(files = {}) {
  const calls = [], rev = doc => (doc in files ? `rev:${files[doc]}` : '');
  const conflict = doc => { throw { code: 'conflict', message: `${doc} changed` }; };
  const commands = {
    current_folder: () => '/data',
    choose_folder: () => null,
    load: ({ doc }) => ({ exists: doc in files, content: files[doc] ?? '', rev: rev(doc) }),
    changed: a => a.rev !== rev('backlog'),
    save: ({ content, expected }) => {
      if (expected !== rev('backlog')) conflict('backlog');
      files.backlog = content;
      return { rev: rev('backlog'), backup_error: files.backupError ?? null };
    },
    move_items: a => {
      if (a.expectedBacklog !== rev('backlog')) conflict('backlog');
      if (a.expectedArchive !== rev('archive')) conflict('archive');
      Object.assign(files, { backlog: a.backlog, archive: a.archive });
      return { backlog: { rev: rev('backlog'), backup_error: null }, archive_rev: rev('archive') };
    },
  };
  return { files, calls, core: { invoke: async (name, args) => { calls.push(name); return commands[name](args); } } };
}

test('J7: inside the desktop app its backend wins, whatever else seems available', async () => {
  const { Storage, TauriBackend } = loadApp({
    __TAURI__: fakeTauri(), location: { protocol: 'http:' }, indexedDB: {},
    fetch: async () => ({ ok: true }), showDirectoryPicker: () => {},
  });
  assert.equal(await Storage.detect(), 'desktop');
  assert.equal(Storage.backend, TauriBackend);
  assert.notEqual(await loadApp().Storage.detect(), 'desktop');
});

test('J7: the desktop backend loads, saves, moves and reports conflicts', async () => {
  const tauri = fakeTauri();
  const { Storage, Parser } = loadApp({ __TAURI__: tauri });
  const md = (...t) => Parser.serialize({ entries: t.map(x => item(x)), history: [] });
  await Storage.detect();
  await Storage.open(); // no file yet
  await Storage.save(await md('A', 'B'));
  await Storage.openArchive();
  await Storage.saveArchive(await md('A'), await md('B'));
  await Storage.restoreFromArchive(await md('A', 'B'), await md());

  tauri.calls.length = 0;
  assert.equal(await Storage.poll(), null);
  assert.deepEqual(tauri.calls, ['changed'], 'an unchanged file is not transferred');

  const external = tauri.files.backlog = await md('External');
  await assert.rejects(Storage.save(await md('Mine')), { code: 'conflict' });
  assert.equal(tauri.files.backlog, external);
  await Storage.save(await md('Mine'), { force: true });

  tauri.files.backupError = 'disk full';
  assert.match((await Storage.save(await md('X'))).warning, /disk full/);
  await assert.rejects(Storage.connect(), /No folder/);
  await Storage.save(await md('Still connected'));
});

test('J7: a change on disk that was not taken over is still a conflict', async () => {
  const tauri = fakeTauri();
  const { Storage, Parser } = loadApp({ __TAURI__: tauri });
  const md = (...t) => Parser.serialize({ entries: t.map(x => item(x)), history: [] });
  await Storage.detect();
  await Storage.open();
  await Storage.save(await md('A'));

  tauri.calls.length = 0;
  await Storage.save(await md('B'));
  assert.deepEqual(tauri.calls, ['changed', 'save'], 'saving does not read the whole file back');

  const external = tauri.files.backlog = await md('External');
  assert.ok(await Storage.poll()); // the page was being edited, so it did not call accept()
  await assert.rejects(Storage.save(await md('Mine')), { code: 'conflict' });
  assert.ok(await Storage.poll(), 'offered again');
  assert.equal(tauri.files.backlog, external);

  (await Storage.poll()).accept();
  tauri.files.backlog = '';
  assert.equal(await Storage.poll(), null);
  await assert.rejects(Storage.save(await md('Mine')), { code: 'conflict' }, 'an emptied file is a change too');
});
