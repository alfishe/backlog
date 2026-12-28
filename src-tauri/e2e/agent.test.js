// End-to-end tests of agent access. Build the app first: cargo build --features e2e
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { App, until, sleep, binary } = require('./driver');
const { loadApp, item, plain, random } = require('../../web/test/load');

const { Parser, walkTree } = loadApp();
const backlog = async (...entries) => ({ 'backlog.md': await Parser.serialize({ entries, history: [] }) });
const titles = text => [...text.matchAll(/^\s*- \[.\] \[P\d\] (.+?)(?: \*\(.*)?$/gm)].map(m => m[1]);
const withoutTimes = text => text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T').replace(/<!-- saved.*-->/, '');
const id = async (app, query) => (await app.agent('items.find', { query })).items[0]?.id;

// The same work in both modes. Every change must get into the file.
async function work(app) {
  const check = async (text) => { await app.saved(); assert.ok(app.read().includes(text), `the file has "${text}"`); };
  const { id: project } = await app.agent('items.add', { title: 'Проект', children: [{ title: 'Step 1' }, { title: 'Step 2', tags: ['ui'] }] });
  await check('Step 2');
  const bug = await app.agent('items.add', { title: 'Bug', parent: project, body: 'See **log**\n\n- one\n- two', priority: 'P0', due: '2030-01-31', tags: ['ui', 'urgent'] });
  assert.deepEqual(bug.path, ['Проект']);
  await check('due: 2030-01-31');
  const { items: [edited] } = await app.agent('items.edit', { ids: [bug.id], title: 'Big bug', status: 'blocked', reason: 'no access', remove_tags: ['ui'], progress: 50 });
  assert.deepEqual(edited.tags, ['urgent']);
  await check('reason: no access');
  await app.agent('items.edit', { ids: [await id(app, 'Step 1'), await id(app, 'Step 2')], status: 'done' });
  await check('[x] [P2] Step 1');
  const moved = await app.agent('items.move', { id: await id(app, 'Step 2'), before: await id(app, 'Step 1') });
  assert.equal(moved.title, 'Step 2');
  const top = await app.agent('items.move', { id: edited.id, parent: '' });
  assert.equal(top.path, undefined);
  assert.equal((await app.agent('items.get', { id: top.id })).body, 'See **log**\n\n- one\n- two');
  await app.agent('items.delete', { ids: [await id(app, 'Old two')] });
  await app.saved();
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

  test('F2: agents add, read and remove notes in both modes', async t => {
    await Promise.all(['quiet', 'visible'].map(async mode => {
      const app = await new App(t, `agent-notes-${mode}`, await backlog(item('One'), item('Two'))).start();
      await app.agent('view.set', { mode });
      const added = await app.agent('items.add', { title: 'P', note: 'start', children: [{ title: 'C', note: 'child' }] });
      assert.equal(added.note_count, 1);
      const ids = [await id(app, 'One'), await id(app, 'Two')];
      await app.agent('items.edit', { ids, add_note: 'both\nlines' });
      await app.agent('items.edit', { ids: [ids[0]], add_note: 'again', status: 'in-progress' });
      const { notes, history } = await app.agent('items.get', { id: ids[0] });
      assert.deepEqual(notes.map(n => n.text), ['both\nlines', 'again']);
      assert.ok(history.some(h => h.action === 'note_added'));
      await assert.rejects(app.agent('items.edit', { ids, remove_notes: [notes[1].at] }), { code: 'not_found' }); // not in Two
      await app.agent('items.edit', { ids: [ids[0]], remove_notes: [notes[0].at] });
      assert.deepEqual((await app.agent('items.get', { id: ids[0] })).notes, [notes[1]]);
      await assert.rejects(app.agent('items.edit', { ids, add_note: ' ' }), { code: 'invalid_argument' });
      await app.saved();
      const file = (await Parser.parse(app.read())).entries;
      const texts = [];
      walkTree(file, it => texts.push(...it.notes.map(n => n.text)));
      assert.deepEqual(texts.sort(), ['again', 'both\nlines', 'child', 'start']);
    }));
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
    const app = new App(t, 'agent-idle', await backlog(item('One')));
    app.wake = false; // let it sleep
    await app.start();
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
    await app.hide(false); // so it pauses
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
      await app.saved();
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
    await app.saved();
    assert.ok(app.read().includes('[x] [P1] Two'));

    // Typing in the search field.
    await app.type('.search-input', 'tw');
    await busy(app.agent('view.set', { query: 'one' }), /typing/);
    await app.agent('view.set', { sort: 'manual' });

    // Escape stops an agent. In a hidden test window there would be no time for it.
    await app.hide(false);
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
    await app.replaceFile(await Parser.serialize({ entries: [item('Theirs')], history: [] }));
    await assert.rejects(app.agent('items.add', { title: 'Mine' }), e => e.code === 'busy' && /another program/.test(e.message));
    await assert.rejects(app.agent('items.add', { title: 'Next' }), { code: 'busy' });
    assert.deepEqual(titles(app.read()), ['Theirs']);
    await app.click('Load from disk');
    await app.shows('Theirs');
    await app.agent('items.add', { title: 'Next' });
    await app.saved();
    fs.rmSync(app.file());
    fs.mkdirSync(app.file());
    // In a quick series the save, and so its error, can come after the answer. Then the next change gets it.
    const failed = e => e.code === 'internal' && /could not be saved/.test(e.message);
    await app.agent('items.add', { title: 'Lost?' }).catch(e => assert.ok(failed(e), e.message));
    await until('the save fails', () => app.run(() => !!document.querySelector('.save-dot.error')));
    await assert.rejects(app.agent('items.add', { title: 'Lost, too?' }), failed);
  });

  test('A5: a quick series shares a few saves, and nothing in the header moves', async t => {
    const app = await new App(t, 'agent-series', await backlog(item('Old'))).start();
    await app.hide(false); // see saveOrLater
    await app.agent('view.set', { mode: 'quiet' });
    await app.run(() => {
      window.places = {}; window.saves = 0;
      const save = Storage.save;
      Storage.save = function (...args) { window.saves++; return save.apply(this, args); };
      const look = () => {
        for (const css of ['.search-wrap', '.header-btn', '.header-btn + .header-btn', '.save-dot', '.content-title', '.tree', '.status-bar']) {
          const { x, y } = document.querySelector(css).getBoundingClientRect();
          (window.places[css] ??= {})[`${x},${y}`] = document.querySelector('.save-label').textContent;
        }
      };
      look();
      new MutationObserver(look).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    });
    const start = Date.now();
    let n = 0;
    while (Date.now() - start < 7000) { await app.agent('items.add', { title: `S${n++}` }); await sleep(50); }
    await until('the timer saves the rest', () => titles(app.read()).length === n + 1);
    const { places, saves } = await app.run(() => ({ places: window.places, saves: window.saves }));
    assert.ok(saves >= 3 && saves <= 5, `${saves} saves for ${n} changes`);
    for (const [css, seen] of Object.entries(places)) assert.equal(Object.keys(seen).length, 1, `${css} moved: ${JSON.stringify(seen)}`);
    // data.save waits for the file.
    await app.agent('items.add', { title: 'Last' });
    await app.agent('data.save');
    assert.ok(titles(app.read()).includes('Last'));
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
    await app.saved();
    assert.equal(titles(app.read()).length, 31);
    const { backups } = await app.agent('backups.list');
    const oldest = backups[backups.length - 1].name;
    const { items } = await app.agent('backups.restore', { name: oldest });
    assert.equal((await app.agent('app.info')).items, items);
    assert.ok((await app.agent('history.list')).rows.length <= 50);
  });

  test('A3: every status, field and kind of text can be set at every level', async t => {
    const chain = item('L1', { children: [item('L2', { children: [item('L3', { children: [item('L4')] })] })] });
    const app = await new App(t, 'agent-fields', await backlog(chain, item('Text'))).start();
    const ids = Object.fromEntries((await app.agent('items.find')).items.map(it => [it.title, it.id]));
    const inFile = async title => {
      await app.saved();
      let found;
      walkTree((await Parser.parse(app.read())).entries, it => { if (it.title === title) found = it; });
      return found;
    };
    const set = async (title, fields) => {
      await app.agent('items.edit', { ids: [ids[title]], ...fields });
      const now = await inFile(title);
      for (const [key, value] of Object.entries(fields)) assert.deepEqual(plain(now[key]), value || null, `${title}: ${key}`);
    };
    const statuses = ['open', 'in-progress', 'blocked', 'postponed', 'done', 'cancelled'];
    for (const mode of ['quiet', 'visible']) {
      await app.agent('view.set', { mode });
      for (const title of mode === 'quiet' ? ['L1', 'L2', 'L3', 'L4'] : ['L4']) {
        for (const from of statuses) for (const to of statuses) if (from !== to) {
          await set(title, { status: from });
          await set(title, { status: to });
        }
      }
      for (const priority of ['P0', 'P1', 'P2', 'P3']) await set('L4', { priority });
      await set('L4', { status: 'open' });
      for (const progress of [25, 50, 75, 100]) await set('L4', { progress });
      await set('Text', { due: '2030-02-03', tags: ['a', 'b'] });
      await app.agent('items.edit', { ids: [ids.Text], due: '', tags: [] });
      assert.deepEqual([(await inFile('Text')).due, plain((await inFile('Text')).tags)], [null, []]);
      for (const body of [
        '**b** and *i*', '# H1\n\n## H2\n\n### H3', '- a\n- b', '1. a\n2. b', '- a\n  - b', '[t](https://example.com/a)',
        '```\nx = 1\n  y\n```', 'use `code`', '| A | B |\n| --- | --- |\n| 1 | 2 |', 'one\n\ntwo\nthree', 'Привет 確認 🎉',
        '![i](data:image/png;base64,iVBORw0KGgo=)', '<b>x</b> & <script>1</script>', '',
      ]) {
        await set('Text', { body });
        assert.equal((await app.agent('items.get', { id: ids.Text })).body, body);
      }
    }
    for (const title of ['L4', 'L3', 'L2']) {
      const { id: itemId } = (await app.agent('items.find', { query: title })).items.find(it => it.title === title);
      const { archived: [there] } = await app.agent('archive.add', { ids: [itemId] });
      assert.equal(await inFile(title), undefined);
      const { restored: [back] } = await app.agent('archive.restore', { ids: [there.id] });
      assert.equal(back.path.at(-1), `L${title[1] - 1}`);
    }
  });

  test('A8: archive, look, numbers, export and import', async t => {
    const app = await new App(t, 'agent-all', await backlog(item('One', { body: 'Some **text**', children: [item('Sub')] }), item('Two'))).start();
    await app.hide(true);
    const rejects = (method, args, code, message) => assert.rejects(app.agent(method, args), e => e.code === code && message.test(e.message));
    const { archived: [{ id: old }] } = await app.agent('archive.add', { ids: [await id(app, 'One')] });
    const there = await app.agent('archive.get', { id: old });
    assert.deepEqual([there.body, there.children[0].title], ['Some **text**', 'Sub']);
    await rejects('archive.get', { id: 'nope' }, 'not_found', /archive\.find/);
    await app.agent('archive.restore', { ids: [old] });

    const look = { status_icons: 'emoji', density: 'compact', accent_hue: 200, paper_texture: false, theme: 'dark', scope: 'top' };
    const now = await app.agent('view.set', look);
    for (const key of ['status_icons', 'density', 'accent_hue', 'paper_texture', 'theme']) assert.equal(now[key], look[key], key);
    assert.deepEqual([now.filters.scope, now.rows], ['top', 2]);
    await app.agent('view.set', { expand: ['all'] });
    assert.equal((await app.agent('view.get')).rows, 2);
    assert.equal((await app.agent('view.set', { scope: 'all' })).rows, 3);
    assert.deepEqual(await app.run(() => ({ ...document.documentElement.dataset }.density)), 'compact');

    await app.agent('items.edit', { ids: [await id(app, 'Two')], status: 'done' });
    const stats = await app.agent('stats.get', { range: '7d' });
    assert.equal(stats.done.value, 1);
    assert.equal(stats.chart.at(-1).done, 1);

    const { text } = await app.agent('data.export');
    assert.equal(withoutTimes(text), withoutTimes(app.read()));
    const file = path.join(app.dir, 'Мой экспорт.json');
    await app.agent('data.export', { format: 'json', path: file });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries.length, 2);
    await rejects('data.export', { path: file }, 'invalid_argument', /overwrite/);
    await rejects('data.export', { path: 'x.md' }, 'invalid_argument', /absolute/);
    await app.agent('data.export', { path: file, overwrite: true });
    assert.equal(withoutTimes(fs.readFileSync(file, 'utf8')), withoutTimes(app.read()));

    const { newest_backup: backup } = await app.agent('data.save');
    assert.ok((await app.agent('data.export', { backup })).text.includes('One'));
    await app.click('Admin');
    await app.click('Preview');
    await until('the real backup', () => app.run(() => /SECTION: ENTRIES[^]*Two/.test(document.querySelector('.preview-body')?.textContent)));

    await rejects('data.import', {}, 'invalid_argument', /either text or path/);
    await rejects('data.import', { text: '# nothing' }, 'invalid_argument', /no items/);
    await rejects('data.import', { text: '{', format: 'json' }, 'invalid_argument', /JSON|expected/i);
    await rejects('data.import', { path: path.join(app.dir, 'missing.md') }, 'invalid_argument', /missing\.md/);
    assert.equal((await app.agent('app.info')).items, 3);
    await app.agent('data.import', { text: JSON.stringify({ entries: [{ title: 'New', status: 'open', priority: 'P1', tags: [], children: [] }] }), format: 'json' });
    assert.deepEqual(titles(app.read()), ['New']);
    assert.equal((await app.agent('data.import', { path: file })).items, 3);
    assert.deepEqual(titles(app.read()).sort(), ['One', 'Sub', 'Two']);

    await app.agent('app.open_link', { url: 'https://example.com/a' });
    assert.equal(fs.readFileSync(path.join(app.dir, 'opened.txt'), 'utf8'), 'https://example.com/a');
    await rejects('app.open_link', { url: 'file:///etc/passwd' }, 'invalid_argument', /web and mail/);
  });

  test('A8: history, conflicts and another folder', async t => {
    const history = Array.from({ length: 250 }, (_, i) => ({ timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, 250 - i)).toISOString(), itemId: 'x', action: 'item_moved', details: `row ${i}` }));
    const app = await new App(t, 'agent-folder', { 'backlog.md': await Parser.serialize({ entries: [item('Old')], history }) }).start();
    await app.hide(true);
    assert.deepEqual(await app.agent('data.compact_history'), { before: 250, after: 200 });
    const kept = (await Parser.parse(app.read())).history;
    assert.deepEqual([kept.length, kept[0].details], [200, 'row 0']);

    const theirs = async title => app.replaceFile(await Parser.serialize({ entries: [item(title)], history: [] }));
    await assert.rejects(app.agent('data.resolve', { keep: 'mine' }), { code: 'invalid_argument' });
    for (const keep of ['mine', 'disk']) {
      await app.agent('view.set', { mode: 'quiet' });
      await theirs(`Theirs ${keep}`);
      await assert.rejects(app.agent('items.add', { title: `Mine ${keep}` }), { code: 'busy' });
      await app.agent('data.resolve', { keep });
      assert.ok(app.read().includes(keep === 'mine' ? 'Mine mine' : 'Theirs disk'));
      assert.ok(!app.read().includes(keep === 'mine' ? 'Theirs mine' : 'Mine disk'));
      await app.agent('items.add', { title: `After ${keep}` });
    }
    assert.ok(app.backups().some(text => text.includes('Theirs mine')), 'the version that lost is in the backups');

    await app.agent('view.set', { mode: 'visible' });
    const other = path.join(app.dir, 'Другая папка');
    await assert.rejects(app.agent('app.set_folder', { path: other }), { code: 'invalid_argument' });
    await assert.rejects(app.agent('app.set_folder', { path: 'other' }), e => /absolute/.test(e.message));
    fs.mkdirSync(other);
    const before = app.read();
    assert.equal((await app.agent('app.set_folder', { path: other })).items, 0);
    await app.agent('items.add', { title: 'There' });
    assert.ok(fs.readFileSync(path.join(other, 'backlog.md'), 'utf8').includes('There'));
    assert.equal(app.read(), before, 'the old folder is not touched');

    // A damaged backlog blocks everything except the ways out.
    const broken = path.join(app.dir, 'broken');
    fs.mkdirSync(broken);
    fs.writeFileSync(path.join(broken, 'backlog.md'), 'not a backlog');
    await assert.rejects(app.agent('app.set_folder', { path: broken }), e => e.code === 'internal' && /open now/.test(e.message));
    await assert.rejects(app.agent('items.add', { title: 'x' }), e => e.code === 'busy' && /data\.resolve/.test(e.message));
    await assert.rejects(app.agent('data.resolve', { keep: 'disk' }), { code: 'internal' });
    assert.equal(fs.readFileSync(path.join(broken, 'backlog.md'), 'utf8'), 'not a backlog');
    await app.agent('app.set_folder', { path: app.data });
    assert.ok((await app.agent('items.find', { query: 'After disk' })).total === 1);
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

    // A long answer comes in pages that are valid and complete.
    await app.agent('items.add', { title: 'Many', children: Array.from({ length: 120 }, (_, i) => ({ title: `Part ${i} "é"`, body: 'x' })) });
    const seen = [];
    for (let offset = 0, n = 10; offset !== undefined; n++) {
      const { content: [{ text }] } = await ask(n, 'tools/call', { name: 'invoke', arguments: { name: 'items.find', arguments: { query: 'Part', limit: 100, offset }, max_chars: 3000 } });
      const page = JSON.parse(text);
      assert.ok(text.length <= 3000);
      seen.push(...page.items.map(x => x.title));
      assert.equal(page.more?.left ?? 0, 120 - seen.length);
      offset = page.more?.next_offset;
    }
    assert.deepEqual(seen, Array.from({ length: 120 }, (_, i) => `Part ${i} "é"`));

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
