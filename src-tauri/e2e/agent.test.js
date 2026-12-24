// End-to-end tests of agent access. Build the app first: cargo build --features e2e
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { App, until, sleep, binary } = require('./driver');
const { loadApp, item, random } = require('../../web/test/load');

const { Parser, walkTree } = loadApp();
const backlog = async (...entries) => ({ 'backlog.md': await Parser.serialize({ entries, history: [] }) });
const titles = text => [...text.matchAll(/^\s*- \[.\] \[P\d\] (.+?)(?: \*\(.*)?$/gm)].map(m => m[1]);
const withoutTimes = text => text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T').replace(/<!-- saved.*-->/, '');
const id = async (app, query) => (await app.agent('items.find', { query })).items[0]?.id;

// The same work in both modes. Every change must be in the file when the answer arrives.
async function work(app) {
  const check = (text) => assert.ok(app.read().includes(text), `the file has "${text}"`);
  const { id: project } = await app.agent('items.add', { title: 'Проект', children: [{ title: 'Step 1' }, { title: 'Step 2', tags: ['ui'] }] });
  check('Step 2');
  const bug = await app.agent('items.add', { title: 'Bug', parent: project, body: 'See **log**\n\n- one\n- two', priority: 'P0', due: '2030-01-31', tags: ['ui', 'urgent'] });
  assert.deepEqual(bug.path, ['Проект']);
  check('due: 2030-01-31');
  const { items: [edited] } = await app.agent('items.edit', { ids: [bug.id], title: 'Big bug', status: 'blocked', reason: 'no access', remove_tags: ['ui'], progress: 50 });
  assert.deepEqual(edited.tags, ['urgent']);
  check('reason: no access');
  await app.agent('items.edit', { ids: [await id(app, 'Step 1'), await id(app, 'Step 2')], status: 'done' });
  check('[x] [P2] Step 1');
  const moved = await app.agent('items.move', { id: await id(app, 'Step 2'), before: await id(app, 'Step 1') });
  assert.equal(moved.title, 'Step 2');
  const top = await app.agent('items.move', { id: edited.id, parent: '' });
  assert.equal(top.path, undefined);
  assert.equal((await app.agent('items.get', { id: top.id })).body, 'See **log**\n\n- one\n- two');
  await app.agent('items.delete', { ids: [await id(app, 'Old two')] });
  assert.ok(!app.read().includes('Old two *') && titles(app.read()).indexOf('Old two') < 0);
  const { archived } = await app.agent('archive.add', { ids: [project] });
  assert.deepEqual(titles(app.read('archive.md')), ['Проект', 'Step 2', 'Step 1']);
  assert.equal((await app.agent('archive.find', { query: 'проект' })).items[0].id, archived[0].id);
  const { restored } = await app.agent('archive.restore', { ids: [archived[0].id] });
  assert.equal(restored[0].title, 'Проект');
  assert.deepEqual(titles(app.read()), ['Old', 'Big bug', 'Проект', 'Step 2', 'Step 1']);
  return withoutTimes(app.read());
}

describe('agent access', { concurrency: Number(process.env.E2E_CONCURRENCY) || 3 }, () => {
  test('A4, A5: quiet and visible changes give the same file', async t => {
    const files = await backlog(item('Old'), item('Old two'));
    const results = await Promise.all(['quiet', 'visible'].map(async mode => {
      const app = await new App(t, `agent-${mode}`, files).start();
      await app.agent('view.set', { mode });
      await app.run(() => { // note what appears on screen
        window.seen = new Set();
        new MutationObserver(() => {
          const dialog = document.querySelector('[role=dialog]');
          if (dialog) window.seen.add(dialog.querySelector('h3').textContent);
          if (document.querySelector('.row.marked')) window.seen.add('marked');
        }).observe(document.body, { subtree: true, childList: true, attributes: true });
      });
      const text = await work(app);
      const seen = await app.run(() => [...window.seen].sort());
      assert.deepEqual(seen, mode === 'quiet' ? [] : ['Create item', 'Delete 1 item?', 'Edit details', 'marked']);
      assert.ok(await app.run(() => !document.querySelector('[role=dialog]')));
      return text;
    }));
    assert.equal(results[0], results[1]);
  });

  test('A5: the view follows the agent', async t => {
    const many = Array.from({ length: 300 }, (_, i) => item(`Item ${i}`, { priority: i % 2 ? 'P1' : 'P3', children: i === 299 ? [item('Deep')] : [] }));
    const app = await new App(t, 'agent-view', await backlog(...many)).start();
    const first = async () => (await app.agent('view.get')).on_screen[0].title;
    await app.agent('view.set', { sort: 'manual' });
    assert.equal(await first(), 'Item 0');
    await app.agent('view.set', { sort: 'priority', theme: 'dark' });
    assert.equal(await first(), 'Item 1');
    assert.equal(await app.run(() => document.documentElement.dataset.theme), 'dark');
    const { rows } = await app.agent('view.set', { priority: ['P3'], query: 'item 1' });
    assert.equal(rows, 55); // 10..18, 100..198, and only the even ones
    await app.agent('view.show', { id: await id(app, 'Deep') }); // hidden by the filter, collapsed, far below
    const view = await app.agent('view.get');
    assert.ok(view.on_screen.some(r => r.title === 'Deep'));
    assert.equal(view.filters.query, '');
    await app.agent('view.set', { collapse: ['all'] });
    assert.equal((await app.agent('view.get')).rows, 300);
    await app.agent('view.set', { page: 'admin' });
    await app.shows('Let agents on this computer control the app');
  });

  test('A5: an agent does not wait for a window that nobody sees', async t => {
    const app = await new App(t, 'agent-idle', await backlog(item('One'))).start();
    if (!await app.run(() => document.hidden)) return t.skip('the window is visible');
    const one = await id(app, 'One');
    await sleep(Number(process.env.E2E_IDLE) || 5000); // systems put such pages to sleep
    const start = Date.now();
    await app.agent('items.edit', { ids: [one], title: 'Two', body: 'x', priority: 'P0', status: 'blocked', reason: 'r', tags: ['a'], due: '2030-01-01' });
    await app.agent('items.delete', { ids: [one] });
    assert.ok(Date.now() - start < 10000, String(Date.now() - start));
  });

  test('A5: a page that the system puts to sleep during a call wakes up again', async t => {
    const app = await new App(t, 'agent-nap', await backlog(item('One'))).start();
    await app.run(() => { Object.defineProperty(document, 'hidden', { value: false }); }); // so it pauses
    const start = Date.now();
    await app.agent('items.edit', { ids: [await id(app, 'One')], title: 'Two', body: 'x', priority: 'P0', status: 'blocked', reason: 'r', tags: ['a'], due: '2030-01-01' });
    assert.ok(Date.now() - start < 15000, String(Date.now() - start));
    assert.ok(app.read().includes('Two'));
  });

  // Many calls at once, in both modes, while the person edits, too. Nothing may get lost.
  test('M4: random calls leave the file and the screen in agreement', async t => {
    const app = await new App(t, 'agent-random', await backlog(item('Old', { children: [item('Sub')] }))).start();
    const next = random(Number(process.env.SEED) || 11);
    const pick = list => list[Math.floor(next() * list.length)];
    const all = async () => (await app.agent('items.find', { limit: 500 })).items;
    const known = new Set(['invalid_argument', 'not_found', 'busy']);
    const count = {};
    for (let round = 0; round < 12; round++) {
      await app.agent('view.set', { mode: pick(['quiet', 'quiet', 'visible']), sort: pick(['manual', 'priority']) });
      const items = await all();
      const id = () => items.length ? pick(items).id : 'none';
      const calls = Array.from({ length: 8 }, (_, i) => pick([
        () => ['items.add', { title: `R${round}.${i}`, body: pick(['', '- a\n- b', '> quote | <!-- x -->']), parent: pick([id(), undefined]) }],
        () => ['items.add', { title: `R${round}.${i}`, children: [{ title: 'same' }, { title: 'same', tags: ['t'] }] }],
        () => ['items.edit', { ids: [id(), id()], status: pick(['done', 'open', 'blocked']), reason: 'why | (not)' }],
        () => ['items.edit', { ids: [id()], title: `E${round}.${i}` }],
        () => ['items.move', { id: id(), ...pick([{ parent: id() }, { before: id() }, { after: id() }, { parent: '' }]) }],
        () => ['items.delete', { ids: [id()] }],
        () => ['archive.add', { ids: [id()] }],
        () => ['archive.restore', { ids: [id()] }],
      ])());
      await Promise.all([
        ...calls.map(([method, args]) => app.agent(method, args).then(
          () => { count[method] = (count[method] || 0) + 1; },
          e => assert.ok(known.has(e.code), `${method} ${JSON.stringify(args)}: ${e.code} ${e.message}`))),
        app.shortcut('n').then(() => app.shortcut('Escape')),
      ]);
      await app.run(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); }); // the person's dialog
      const inFile = (await Parser.parse(app.read())).entries;
      const list = [];
      walkTree(inFile, it => list.push(`${it.title} ${it.status}`));
      const { rows } = await app.agent('view.set', { sort: 'manual', expand: ['all'], clear_filters: true });
      assert.equal(rows, list.length);
      assert.deepEqual((await all()).map(it => `${it.title} ${it.status}`), list);
    }
    assert.ok(Object.keys(count).length >= 5, JSON.stringify(count));
  });

  test('A6: the person comes first', async t => {
    const app = await new App(t, 'agent-busy', await backlog(item('One', { children: [item('Child')] }), item('Two'))).start();
    const busy = (call, message) => assert.rejects(call, e => e.code === 'busy' && message.test(e.message));
    const one = await id(app, 'One'), two = await id(app, 'Two'), child = await id(app, 'Child');
    await app.run(() => document.querySelectorAll('[aria-label="Edit item"]')[1].click()); // Child
    await app.find('[role=dialog]');
    await busy(app.agent('items.edit', { ids: [two], status: 'done' }), /dialog open/);
    await busy(app.agent('view.show', { id: two }), /dialog open/);
    await app.agent('view.set', { mode: 'quiet' });
    await app.agent('items.edit', { ids: [two], status: 'done' });
    await busy(app.agent('items.edit', { ids: [child], status: 'done' }), /editing/);
    await busy(app.agent('items.delete', { ids: [one] }), /editing/);
    await busy(app.agent('items.move', { id: one, after: two }), /editing/);
    await app.type('[role=dialog] input', ' mine');
    await app.click('Save changes');
    await until('saved', () => app.read().includes('Child mine'));
    assert.ok(app.read().includes('[x] [P1] Two'));

    // Typing in the search field.
    await app.type('.search-input', 'tw');
    await busy(app.agent('view.set', { query: 'one' }), /typing/);
    await app.agent('view.set', { sort: 'manual' });

    // Escape stops an agent. In a hidden test window there would be no time for it.
    await app.run(() => { Object.defineProperty(document, 'hidden', { value: false }); });
    await app.agent('view.set', { mode: 'visible' });
    const call = app.agent('items.edit', { ids: [two], title: 'Three', body: 'x', status: 'open', priority: 'P0', tags: ['a'], due: '2030-01-01' });
    const stopped = busy(call, /closed the dialog/);
    await until('the agent works', () => app.run(() => /agent is working/i.test(document.querySelector('[role=dialog]')?.textContent)
      && (document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)));
    await stopped;
    assert.ok(!app.read().includes('Three'));
  });

  test('A6: problems with the file reach the agent', async t => {
    const app = await new App(t, 'agent-conflict', await backlog(item('Old'))).start();
    await app.agent('view.set', { mode: 'quiet' });
    fs.writeFileSync(app.file(), await Parser.serialize({ entries: [item('Theirs')], history: [] }));
    await assert.rejects(app.agent('items.add', { title: 'Mine' }), e => e.code === 'busy' && /another program/.test(e.message));
    await assert.rejects(app.agent('items.add', { title: 'Next' }), { code: 'busy' });
    assert.deepEqual(titles(app.read()), ['Theirs']);
    await app.click('Load from disk');
    await app.shows('Theirs');
    await app.agent('items.add', { title: 'Next' });
    fs.rmSync(app.file());
    fs.mkdirSync(app.file());
    await assert.rejects(app.agent('items.add', { title: 'Lost?' }), e => e.code === 'internal' && /could not be saved/.test(e.message));
  });

  test('A3: mistakes are explained, and many calls at once are fine', async t => {
    const app = await new App(t, 'agent-errors', await backlog(item('Old'))).start();
    await app.agent('view.set', { mode: 'quiet' });
    const rejects = (method, args, code, message) => assert.rejects(app.agent(method, args), e => e.code === code && message.test(e.message));
    await rejects('items.get', { id: 'nope' }, 'not_found', /items\.find/);
    await rejects('items.add', { title: 'x', due: 'soon' }, 'invalid_argument', /date/);
    await rejects('items.edit', { ids: [await id(app, 'Old')] }, 'invalid_argument', /at least one field/);
    await rejects('items.ad', {}, 'not_found', /items\.add/);
    await rejects('backups.restore', { name: '../x' }, 'not_found', /backups\.list/);
    await Promise.all(Array.from({ length: 30 }, (_, i) => app.agent('items.add', { title: `N${i}` })));
    assert.equal(titles(app.read()).length, 31);
    const { backups } = await app.agent('backups.list');
    const oldest = backups[backups.length - 1].name;
    const { items } = await app.agent('backups.restore', { name: oldest });
    assert.equal((await app.agent('app.info')).items, items);
    assert.ok((await app.agent('history.list')).rows.length <= 50);
  });

  test('A7: an MCP client connects through the bridge, and the switch closes the port', async t => {
    const app = await new App(t, 'agent-mcp', await backlog(item('Old'))).start();
    await app.agent('app.info');
    const bridge = spawn(path.join(path.dirname(binary), 'personal-backlog-mcp' + (process.platform === 'win32' ? '.exe' : '')), [], {
      env: { ...process.env, PERSONAL_BACKLOG_INSTANCES_DIR: path.join(app.dir, 'instances') }, stdio: ['pipe', 'pipe', 'inherit'],
    });
    t.after(() => bridge.kill());
    let out = '';
    bridge.stdout.on('data', d => { out += d; });
    const ask = async (n, method, params) => {
      bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
      return until(`answer ${n}`, () => out.split('\n').filter(Boolean).map(l => JSON.parse(l)).find(m => m.id === n)?.result);
    };
    const start = await ask(1, 'initialize', { protocolVersion: '2025-06-18' });
    assert.match(start.instructions, /items\.find/);
    assert.ok((await ask(2, 'tools/list')).tools.some(x => x.name === 'invoke'));
    const call = await ask(3, 'tools/call', { name: 'invoke', arguments: { name: 'items.add', arguments: { title: 'Через мост' } } });
    assert.ok(!call.isError, JSON.stringify(call));
    assert.ok(app.read().includes('Через мост'));

    await app.click('Admin');
    await app.shows('claude mcp add');
    await app.run(() => document.querySelector('.agent-switch input').click());
    await until('the port is closed', () => fetch(app.agentUrl + '/health').then(() => false, () => true));
    assert.deepEqual(fs.readdirSync(path.join(app.dir, 'instances')), []);
    await app.close();
    await app.hasExited();
    await app.start();
    await sleep(500);
    assert.deepEqual(fs.readdirSync(path.join(app.dir, 'instances')), [], 'still off after a restart');
  });
});
