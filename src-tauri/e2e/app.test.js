// End-to-end tests of the desktop app. Build it first: cargo build --features e2e
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { App, until, sleep } = require('./driver');
const { loadApp, item, random } = require('../../web/test/load');

const { Parser } = loadApp();
const markdown = (...entries) => Parser.serialize({ entries, history: [] });
const backlog = async (...entries) => ({ 'backlog.md': await markdown(...entries) });
const titles = text => [...text.matchAll(/^\s*- \[.\] \[P\d\] (.+?)(?: \*\(.*)?$/gm)].map(m => m[1]);

describe('desktop app', { concurrency: Number(process.env.E2E_CONCURRENCY) || 3 }, () => {
  test('E1: a new item is there after a restart', async t => {
    const app = await new App(t, 'start').start();
    await app.shortcut('n');
    await app.type('[role=dialog] input', 'Купить хлеб\uE007'); // Enter
    await until('saved', () => app.read().includes('Купить хлеб'));
    await app.close();
    assert.equal(await app.hasExited(), 0);
    await app.start();
    await app.shows('Купить хлеб');
  });

  test('E10: the text editor keeps what nobody touched', async t => {
    const texts = [
      '**b** and *i*, 2 * 3 * 4, snake_case_name, a__b__c', '# H1\n\n## H2\n\n### H3\ntext at once\n\n#### small', 'Intro:\n- a\n- b\nafter',
      '1. a\n2. b\n3. c', '3. three\n4. four', '- a\n  - b\n    - c\n  - d\n- e', '1. a\n   - b\n   - c\n2. d\n   1. e', '- a\n1. b',
      '- [ ] open\n- [x] done', '- a\n  more of a\n- b', '- a\n\n- b', '1. a\n\n2. b',
      '```js\nx = "1"\n\n  y **not bold**\n```', 'use `**code**` and `<b>`', 'one\ntwo\n\nthree\n\nfour',
      '| A | B |\n| :--- | ---: |\n| **1** |  |\n|  | [t](https://example.com/a_b_c) |', '| a \\| b | c |\n|---|---|\n| 1 | 2 |',
      '> quote\n> more', '---', '![i](data:image/png;base64,iVBORw0KGgo=) [**t**](https://example.com/__a__?b=1&c="2")', '<b>x</b> & &amp; "q"', 'Привет 確認 🎉',
    ];
    texts.push(texts.join('\n\n'));
    const next = random(Number(process.env.SEED) || 5);
    const pick = list => list[Math.floor(next() * list.length)];
    for (let n = 0; n < 300; n++) texts.push(Array.from({ length: 1 + Math.floor(next() * 5) }, () => pick(texts.slice(0, 22))).join('\n\n'));
    const app = await new App(t, 'editor', await backlog(item('Text', { body: '1. one\n2. two\n   - deep\n\nLast **line**' }))).start();
    const changed = await app.run(texts => texts.map(text => [text, MarkdownUtils.toMarkdown(MarkdownUtils.toHtml(text))]).filter(([a, b]) => a !== b).slice(0, 3), texts);
    assert.deepEqual(changed, []);

    // HTML as editors and other programs make it.
    const made = await app.run(list => list.map(html => MarkdownUtils.toMarkdown(html)), [
      '<div>a</div><div><br></div><div>b</div>', 'a<div>b</div>', '<ul><li>a</li><ul><li>b</li></ul></ul>', '<ol><li><p>a</p></li><li><br></li><li>b<br></li></ol>',
      '<p>a</p><p><br></p><p>b<b> c </b>d</p>', '<ul>\n  <li>a</li>\n  <li>b</li>\n</ul>\n', '<pre><code>a<br>b</code></pre><p><br></p>', '<p data-tight="1">a</p><p data-tight="1">b</p>',
    ]);
    assert.deepEqual(made, ['a\n\nb', 'a\nb', '- a\n  - b', '1. a\n2. b', 'a\n\nb **c** d', '- a\n- b', '```\na\nb\n```', 'a\n\nb']);

    // For real: add a word at the end, save, look at the file.
    await app.click('Edit item');
    await app.find('.rte-editor strong');
    await app.run(() => {
      const editor = document.querySelector('.rte-editor');
      editor.focus();
      getSelection().selectAllChildren(editor);
      getSelection().collapseToEnd();
      document.execCommand('insertText', false, '!');
    });
    await app.click('Save changes');
    const body = await until('saved', async () => {
      const { body } = (await Parser.parse(app.read())).entries[0];
      return body.includes('!') && body;
    });
    assert.ok(body.startsWith('1. one\n2. two\n   - deep\n\nLast **line'), body);
  });

  // Alt selects the menu bar, and this window has none: the app used to stop until the next key.
  // Only on CI, because the key goes to whatever window is in front.
  test('E11: the app goes on after Alt', { skip: process.platform !== 'win32' || !process.env.CI }, async t => {
    const app = await new App(t, 'alt', await backlog(item('Old'))).start();
    await app.agent('app.info');
    execFileSync('powershell', ['-NoProfile', '-Command', `$shell = New-Object -ComObject WScript.Shell
      if (-not $shell.AppActivate(${app.process.pid})) { throw 'no window' }
      Start-Sleep -Milliseconds 700; $shell.SendKeys('%')`]);
    await sleep(500);
    const start = Date.now();
    await app.agent('items.add', { title: 'After Alt' });
    assert.ok(Date.now() - start < 10000, String(Date.now() - start));
    assert.ok(app.read().includes('After Alt'));
  });

  test('E9: the status bar shows version, commit and time of the build', async t => {
    const app = await new App(t, 'statusbar', await backlog(...Array.from({ length: 60 }, (_, i) => item(`Item ${i}`)))).start();
    const { version } = JSON.parse(fs.readFileSync(path.join(__dirname, '../tauri.conf.json'), 'utf8'));
    for (const page of ['Backlog', 'Admin']) {
      await app.click(page);
      const bar = await app.run(() => {
        const bar = document.querySelector('.status-bar'), box = bar.getBoundingClientRect();
        return { text: bar.innerText, below: Math.abs(box.bottom - innerHeight) < 2 };
      });
      assert.ok(bar.below, `at the bottom on the page ${page}`);
      assert.match(bar.text, /Version \d+\.\d+\.\d+/);
      if (version) assert.ok(bar.text.includes(version));
      assert.match(bar.text, /Built .*20\d\d/);
      if (fs.existsSync(path.join(__dirname, '../../.git'))) assert.match(bar.text, /\b[0-9a-f]{7,}\b/);
    }
  });

  test('E2: an edit made just before closing is saved', async t => {
    const app = await new App(t, 'close', await backlog(item('Old'))).start();
    await app.add('Last second');
    await app.close();
    assert.equal(await app.hasExited(), 0);
    assert.deepEqual(titles(app.read()), ['Old', 'Last second']);
  });

  test('E2: the app stays open if the last edit cannot be saved', async t => {
    const app = await new App(t, 'closefail', await backlog(item('Old'))).start();
    fs.rmSync(app.file());
    fs.mkdirSync(app.file()); // reading and writing now fail on every system
    await app.add('Unsaved');
    await app.close();
    await app.shows('Your last changes are not saved');
    assert.equal(app.process.exitCode, null);
    await app.click('Cancel');
    await app.shows('Unsaved');
    await app.close(); // asks again
    await app.click('Close without saving');
    assert.equal(await app.hasExited(), 0);
  });

  test('E2: closing during a conflict asks which version to keep', async t => {
    const app = await new App(t, 'closeconflict', await backlog(item('Old'))).start();
    const theirs = await markdown(item('Theirs'));
    await app.add('Mine', () => app.replaceFile(theirs));
    await app.close();
    await app.shows('changed on disk');
    assert.deepEqual(titles(app.read()), ['Theirs']);
    await app.click('Keep mine');
    await until('saved', () => app.read().includes('Mine'));
    await app.close();
    assert.equal(await app.hasExited(), 0);
    assert.ok(app.backups().some(text => text.includes('Theirs')));
  });

  test('E3: after a conflict the version on disk can be used', async t => {
    const app = await new App(t, 'conflict', await backlog(item('Old'))).start();
    const theirs = await markdown(item('Theirs'));
    await app.add('Mine', () => app.replaceFile(theirs));
    await app.click('Load from disk');
    await app.shows('Theirs');
    await app.add('Next');
    await until('saved', () => app.read().includes('Next'));
    assert.deepEqual(titles(app.read()), ['Theirs', 'Next']);
  });

  test('E3: closing while the version on disk is being loaded does not overwrite it', async t => {
    const app = await new App(t, 'reload', await backlog(item('Old'))).start();
    await app.run(() => { // make the moment between reading and showing the file long
      const list = Storage.listBackups;
      Storage.listBackups = async function () { await new Promise(done => setTimeout(done, 1500)); return list.call(this); };
    });
    const theirs = await markdown(item('Theirs'));
    await app.add('Mine', () => app.replaceFile(theirs));
    await app.click('Load from disk');
    await app.shows('Loading…'); // an edit made now would be lost
    assert.ok(await app.run(() => !document.querySelector('.content-title')));
    await app.close();
    assert.equal(await app.hasExited(), 0);
    assert.equal(app.read(), theirs);
  });

  test('E3: an edit made while items are being archived is kept', async t => {
    const app = await new App(t, 'archiving', await backlog(item('Finished', { status: 'done' }), item('Open'))).start();
    await app.click('Admin');
    await app.click('Select all');
    await app.run(() => { // make the moment before writing long
      const save = Storage.saveArchive;
      Storage.saveArchive = async function (...args) { await new Promise(done => setTimeout(done, 2500)); return save.apply(this, args); };
    });
    await app.click('Archive (1)');
    await app.click('Backlog');
    await app.add('Meanwhile');
    await until('archived', () => fs.existsSync(app.file('archive.md')));
    await app.close();
    assert.equal(await app.hasExited(), 0);
    assert.deepEqual(titles(app.read()), ['Open', 'Meanwhile']);
    assert.deepEqual(titles(app.read('archive.md')), ['Finished']);
  });

  test('E4: a link is inserted without closing the item', async t => {
    const app = await new App(t, 'link', await backlog(item('Item', { body: 'see docs' }))).start();
    await app.click('Edit item');
    await app.find('.rte-editor p');
    await until('the title has the focus', () => app.run(() => document.activeElement.matches('[role=dialog] input')));
    await app.run(() => getSelection().selectAllChildren(document.querySelector('.rte-editor')));
    await app.click('Link');
    await app.type('.rte-link input', 'javascript:alert(1)\uE007');
    assert.ok(await app.run(() => !!document.querySelector('.rte-link')), 'an unsafe address is not accepted');
    await app.type('.rte-link input', '\uE00C'); // Escape
    assert.ok(await app.run(() => !!document.querySelector('[role=dialog] .rte-editor')), 'only the field closed');
    await app.click('Link');
    await app.type('.rte-link input', 'example.com/a_(b)\uE007');
    await app.click('Save');
    await until('saved', () => app.read().includes('[see docs](https://example.com/a_%28b%29)'));
  });

  test('E4: typing in the details keeps the title and the existing text', async t => {
    const app = await new App(t, 'details', await backlog(item('Keep me', { body: 'old text' }))).start();
    await app.click('Edit item');
    await app.type('.rte-editor', 'n'); // also a shortcut, but not here
    await app.click('Save');
    await until('saved', () => /old textn|nold text/.test(app.read()));
    assert.deepEqual(titles(app.read()), ['Keep me']);
  });

  test('E4: a new item starts empty and takes the keys at once', async t => {
    const app = await new App(t, 'fresh', await backlog(item('Old', { body: 'old text' }))).start();
    await app.add('One');
    await app.run(() => { // look at the dialog the moment it appears
      new MutationObserver((_, observer) => {
        const input = document.querySelector('[role=dialog] input');
        if (!input) return;
        observer.disconnect();
        window.first = { title: input.value, focus: document.activeElement === input };
      }).observe(document.body, { childList: true, subtree: true });
    });
    await app.shortcut('n');
    assert.deepEqual(await until('the dialog', () => app.run(() => window.first)), { title: '', focus: true });
  });

  test('E4: a broken import changes nothing and says why', async t => {
    const app = await new App(t, 'import', await backlog(item('Precious'))).start();
    const before = app.read();
    await app.click('Import/Export');
    for (const [name, content, message] of [
      ['a.json', '{ broken', 'Import failed'], ['b.json', '{"entries":[]}', 'no items found in b.json'],
      ['c.md', 'Just some text', 'no items found in c.md'],
    ]) {
      await app.run((name, content) => {
        const files = new DataTransfer();
        files.items.add(new File([content], name));
        const input = document.querySelector('input[type=file]');
        input.files = files.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }, name, content);
      await app.shows(message);
    }
    await sleep(800); // longer than the save delay
    assert.equal(app.read(), before);
  });

  test('E5: exports', async t => {
    const app = await new App(t, 'export', await backlog(item('Экспорт'))).start();
    await app.click('Import/Export');
    await app.click('Download'); // no answer from the save dialog: cancelled
    await sleep(300);
    const exports = path.join(app.dir, 'exports');
    fs.mkdirSync(exports);
    await app.click('Download');
    await app.shows('Exported backlog.md');
    assert.match(fs.readFileSync(path.join(exports, 'backlog.md'), 'utf8'), /Экспорт/);
    await app.click('Close');
    await app.add('Second');
    await until('a backup', () => app.backups().length);
    await app.close();
    assert.equal(await app.hasExited(), 0);
    await app.start(); // the list of backups is read at the start
    await app.click('Admin');
    await app.click('Download');
    await app.shows('Backup exported');
    assert.ok(fs.readdirSync(exports).some(name => name.startsWith('backlog_')));
  });

  test('E5: web links open outside the app, others not at all', async t => {
    const body = '[web](https://example.com/x) [script](javascript:document.title=1) [file](file:///etc/passwd)';
    const app = await new App(t, 'open', await backlog(item('Item', { body }))).start();
    const opened = path.join(app.dir, 'opened.txt');
    const follow = (text, ctrlKey) => app.run((text, ctrlKey) => {
      [...document.querySelectorAll('.rte-editor a')].find(a => a.innerText === text)
        .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey }));
    }, text, ctrlKey);
    await app.click('Edit item');
    await app.find('.rte-editor a');
    for (const text of ['script', 'file']) {
      await follow(text, true);
      await app.shows('This link cannot be opened');
    }
    await follow('web', false);
    await sleep(300);
    assert.ok(!fs.existsSync(opened));
    await follow('web', true);
    await until('opened', () => fs.existsSync(opened) && fs.readFileSync(opened, 'utf8')); // it is empty at first
    assert.equal(fs.readFileSync(opened, 'utf8'), 'https://example.com/x');
  });

  test('E6: reorder with the buttons and by drag and drop', async t => {
    const app = await new App(t, 'order', await backlog(item('A'), item('B'), item('C'))).start();
    await app.click('Move up'); // the last enabled one: C
    await until('moved', () => titles(app.read()).join('') === 'ACB');
    // Scripted events: they test the page, not the system's drag and drop.
    await app.run(() => {
      const row = title => [...document.querySelectorAll('.row')].find(r => r.querySelector('.title').innerText === title);
      const dataTransfer = new DataTransfer();
      const send = (type, title) => row(title).dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
      send('dragstart', 'B');
      setTimeout(() => { send('dragover', 'A'); send('drop', 'A'); }, 100);
    });
    await until('dropped', () => titles(app.read()).join('') === 'BAC');
  });

  test('E6: sorted by hand, the arrows move an item past other priorities; tags leave room for the title', async t => {
    const tags = ['ai', 'import-2026-12-24', 'agents', 'mcp', 'server', 'knowledge', 'agent:agent-knowledge-system', 'uuid:532da959-ce89-4c35-ab21-c39186c950b0'];
    tags.push(...tags.slice(0, 6).map(tag => `${tag}-and-one-more-long-tag`));
    const app = await new App(t, 'arrows', await backlog(item('Knowledge system', { priority: 'P2', tags }), item('Proxy', { priority: 'P3', status: 'in-progress', progress: 50, notes: [{ at: '2026-12-01T10:00:00Z', text: 'n' }] }), item('Agent', { priority: 'P1' }))).start();
    await app.agent('view.set', { sort: 'manual' });
    await app.shows('Knowledge system');
    await app.click('Move up'); // the last enabled one: Agent
    await until('moved', () => titles(app.read()).join() === 'Knowledge system,Agent,Proxy');
    const row = await app.run(() => {
      const row = [...document.querySelectorAll('.row')].find(r => r.querySelector('.tags'));
      const title = row.querySelector('.title'), tags = row.querySelector('.tags');
      const text = document.createRange();
      text.selectNodeContents(title);
      return { cut: text.getBoundingClientRect().width > title.getBoundingClientRect().width + 0.001, text: tags.innerText, out: row.scrollWidth > row.clientWidth };
    });
    assert.equal(row.cut, false, 'the whole title is visible');
    assert.equal(row.out, false, 'nothing sticks out of the row');
    assert.ok(row.text.includes('#uuid:532da959') && !row.text.includes('ce89'));

    // One popover: the full tag first, then the item. Without that part next to the tags, and none on the buttons.
    const hover = async css => {
      await app.run(css => {
        const row = [...document.querySelectorAll('.row')].find(r => r.querySelector('.tags'));
        (css ? [...row.querySelectorAll(css)].pop() : row).dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 400, clientY: 300 }));
      }, css);
      await sleep(1300);
      return app.run(() => [...document.querySelectorAll('.peek')].map(p => [p.querySelector('.peek-hint')?.textContent ?? null, p.querySelector('.peek-title').textContent]));
    };
    // Again if it does not come: on a busy computer a real event can get in between.
    const shows = (css, expected) => until(`popover ${JSON.stringify(expected)}`, async () => {
      const seen = JSON.stringify(await hover(css));
      if (seen !== JSON.stringify(expected)) throw new Error(`there is ${seen}`);
      return true;
    });
    await shows('.tag:nth-child(8)', [[`#${tags[7]}`, 'Knowledge system']]);
    await shows(null, [[null, 'Knowledge system']]);
    await shows('.icon-btn', []);
    assert.equal(await app.run(() => document.querySelectorAll('.row [title], .row[title]').length), 0, 'no second tooltip from the system');
  });

  test('E6: an item is dropped into another one, and too deep is refused', async t => {
    const chain = n => item(`L${n}`, { children: n < 10 ? [chain(n + 1)] : [] });
    const app = await new App(t, 'nest', await backlog(chain(1), item('A'), item('B'))).start();
    const drop = (from, to, at) => app.run((from, to, at) => {
      const row = title => [...document.querySelectorAll('.row')].find(r => r.querySelector('.title').innerText === title);
      const dataTransfer = new DataTransfer();
      const send = (type, title) => {
        const { top, height } = row(title).getBoundingClientRect();
        row(title).dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, clientY: top + height * at }));
      };
      send('dragstart', from);
      setTimeout(() => { send('dragover', to); send('drop', to); }, 100);
    }, from, to, at);
    await drop('B', 'A', 0.5);
    await until('B is in A', () => /^- .*A.*\n {2}- .*B/m.test(app.read()));
    await drop('A', 'L10', 0.5);
    await app.shows('10 levels deep');
    const canAdd = title => app.run(title => {
      const row = [...document.querySelectorAll('.row')].find(r => r.querySelector('.title').innerText === title);
      return !!row.querySelector('[aria-label="Add sub-item"]');
    }, title);
    assert.deepEqual([await canAdd('L9'), await canAdd('L10')], [true, false], 'no level 11');
    await drop('B', 'A', 0.1);
    await until('B is out again', () => /^- .*B.*\n- .*A/m.test(app.read()));
  });

  test('V1: collapsed rows and sorting are in view.json, and there after a restart', async t => {
    const app = await new App(t, 'view', await backlog(item('A', { children: [item('a1')] }), item('B', { priority: 'P0', children: [item('b1')] }))).start();
    const rows = () => app.run(() => [...document.querySelectorAll('.row .title')].map(e => e.innerText).join(' '));
    await until('all is open', async () => await rows() === 'B b1 A a1');
    const find = async title => (await app.agent('items.find', { query: title })).items.find(i => i.title === title).id;
    const view = () => JSON.parse(app.read('view.json'));
    const a = await find('A');
    await app.agent('view.set', { collapse: [a], sort: 'manual' });
    await until('saved', () => view().collapsed.join() === a && view().sort === 'manual');
    // Renamed: the file gets the ID of the next load.
    await app.agent('items.edit', { ids: [a], title: 'AA' });
    await until('renamed', () => view().collapsed.length === 1 && view().collapsed[0] !== a);
    await app.close();
    assert.equal(await app.hasExited(), 0);
    await app.start();
    await until('as before', async () => await rows() === 'AA B b1');
    // Another program changes it.
    fs.writeFileSync(app.file('view.json'), JSON.stringify({ sort: 'manual', collapsed: [await find('B')] }));
    await until('taken over', async () => await rows() === 'AA a1 B', 20000);
    // A click just before closing.
    await app.agent('view.set', { collapse: ['all'] });
    await app.close();
    assert.equal(await app.hasExited(), 0);
    assert.equal(view().collapsed.length, 2);
  });

  test('E6: a long list has only the rows on screen, and works with the others', async t => {
    // All kinds of content, because every row must have the same height.
    const items = Array.from({ length: 400 }, (_, i) => item(`N${i}`, [
      {}, { status: 'done', progress: 100 }, { status: 'blocked', reason: 'waiting for a long reason '.repeat(9) },
      { tags: ['a', 'b', 'c'], progress: 50 }, { due: '2030-01-01', status: 'in-progress', progress: 25 },
      { title: `N${i} ${'long title '.repeat(40)}` }, { title: `N${i} 見積 ✅ é`, status: 'cancelled' },
    ][i % 7]));
    const app = await new App(t, 'long', await backlog(...items)).start();
    const rowState = () => app.run(() => {
      const rows = [...document.querySelectorAll('.row')];
      return {
        count: rows.length, last: rows.at(-1).querySelector('.title').innerText,
        heights: [...new Set(rows.slice(0, -1).map(r => r.getBoundingClientRect().height.toFixed(2)))],
        gap: document.querySelector('.tree').getBoundingClientRect().height - 400 * rows[0].getBoundingClientRect().height,
      };
    });
    const top = await rowState();
    assert.ok(top.count > 10 && top.count < 150, `${top.count} rows`);
    assert.equal(top.heights.length, 1, `different heights: ${top.heights}`);
    assert.ok(Math.abs(top.gap) < 5, `the list is ${top.gap}px too high`);

    const scrollTo = part => app.run(part => {
      const list = document.querySelector('.content-scroll');
      list.scrollTop = list.scrollHeight * part;
    }, part);
    const hasRow = title => app.run(title => [...document.querySelectorAll('.row .title')].some(x => x.innerText === title), title);

    // The focus survives scrolling away, and the next row is there for the Tab key.
    await app.run(() => document.querySelector('.row [aria-label="Edit item"]').focus());
    await scrollTo(1);
    await until('the last row', () => hasRow('N399'));
    assert.deepEqual(await app.run(() => [document.activeElement.ariaLabel,
      document.activeElement.closest('.row').nextElementSibling.querySelector('.title').innerText]), ['Edit item', 'N1']);
    assert.ok(!(await hasRow('N20 見積 ✅ é')), 'other rows are gone');

    // Drag a row to a place that was not on screen at the start.
    await scrollTo(0);
    await until('the third row', () => hasRow('N3'));
    const send = (type, title) => app.run((type, title) => {
      window.transfer = type === 'dragstart' ? new DataTransfer() : window.transfer;
      [...document.querySelectorAll('.row')].find(r => r.querySelector('.title').innerText === title)
        .dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: window.transfer }));
    }, type, title);
    await send('dragstart', 'N3');
    await scrollTo(1);
    await until('the last row', () => hasRow('N399'));
    assert.ok(await hasRow('N3'), 'the dragged row stays: removing it would end the drag');
    await send('dragover', 'N399');
    await send('drop', 'N399');
    await until('dropped', () => titles(app.read()).at(-2) === 'N3');
    assert.equal(titles(app.read()).length, 400);
  });

  test('F1: a click on a title opens the item with everything in it, at any level', async t => {
    const deep = item('Feature', { children: [item('Task 1', { status: 'done', progress: 100, body: 'Checked **twice**' }), item('Task 2')] });
    const app = await new App(t, 'open', await backlog(
      item('Other', { children: [item('Task 1')] }),
      item('ZZ9000', { body: 'A graphics card', priority: 'P0', children: [item('Epic', { collapsed: true, children: [deep] }), item('Driver', { status: 'cancelled' })] }),
    )).start();
    const page = () => app.run(() => ({
      title: document.querySelector('.opened-title')?.innerText ?? null,
      crumbs: [...document.querySelectorAll('.crumbs button')].map(b => b.innerText),
      rows: [...document.querySelectorAll('.row .title')].map(x => x.innerText),
    }));
    const shows = async (title, crumbs, rows) => {
      await until(`${title} is open`, async () => (await page()).title === title);
      assert.deepEqual(await page(), { title, crumbs, rows });
    };
    // A real click of the driver, so that the page gets it like from a mouse.
    const open = async (title) => {
      const xpath = `//span[contains(@class,"title") and @role="button" and .="${title}"]`;
      const element = await until(title, () => app.command('POST', '/element', { using: 'xpath', value: xpath }));
      await app.command('POST', `/element/${Object.values(element)[0]}/click`, {});
    };

    // Found with a search and a filter that hide most of it.
    await app.click('Open');
    await app.type('.search-input', 'zz9000');
    await until('found', async () => (await page()).rows.join() === 'ZZ9000');
    // The old search must not hide the list even for a moment.
    await app.run(() => {
      window.empty = 0;
      new MutationObserver(() => {
        if (document.querySelector('.opened-title')?.innerText === 'ZZ9000' && !document.querySelector('.row')) window.empty++;
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await open('ZZ9000');
    await shows('ZZ9000', ['Backlog'], ['Epic', 'Feature', 'Task 1', 'Task 2', 'Driver']);
    await app.shows('A graphics card');
    assert.equal(await app.run(() => window.empty), 0);
    await open('Epic');
    await shows('Epic', ['Backlog', 'ZZ9000'], ['Feature', 'Task 1', 'Task 2']);
    await open('Feature');
    await shows('Feature', ['Backlog', 'ZZ9000', 'Epic'], ['Task 1', 'Task 2']);
    await open('Task 1');
    await shows('Task 1', ['Backlog', 'ZZ9000', 'Epic', 'Feature'], []);
    await app.shows('Checked twice');

    // Up one level, a new item in what is open, and a rename that changes the ID.
    await app.shortcut('Escape');
    await shows('Feature', ['Backlog', 'ZZ9000', 'Epic'], ['Task 1', 'Task 2']);
    await app.shortcut('n');
    await app.type('[role=dialog] input', 'Task 3');
    await app.click('Create item');
    await until('saved', () => /^ {6}- \[ \] \[P2\] Task 3/m.test(app.read()));
    await shows('Feature', ['Backlog', 'ZZ9000', 'Epic'], ['Task 1', 'Task 2', 'Task 3']);
    await app.click('Edit details of the opened item');
    await app.type('[role=dialog] input', ' two');
    await app.click('Save changes');
    await until('renamed', async () => /two/.test((await page()).title));
    await app.shortcut('Escape'); // the dialog is closed, so this goes up
    await until('Epic is open', async () => (await page()).title === 'Epic');

    // The search and the filter are back on the way out.
    await app.click('Backlog path');
    await until('the whole backlog', async () => (await page()).title === null);
    assert.equal(await app.run(() => document.querySelector('.search-input').value), 'zz9000');
    assert.deepEqual((await page()).rows, ['ZZ9000']);
  });

  test('F1: an opened item that goes away leaves its parent open', async t => {
    const app = await new App(t, 'open-gone', await backlog(item('P', { children: [item('E', { children: [item('T')] })] }), item('Q'))).start();
    const find = async title => (await app.agent('items.find', { query: title })).items.find(x => x.title === title).id;
    const opened = async () => (await app.agent('view.get')).opened?.title ?? null;
    await app.agent('view.set', { mode: 'quiet', open: await find('E') });
    assert.deepEqual([await opened(), (await app.agent('view.get')).opened.path], ['E', ['P']]);
    await app.agent('items.edit', { ids: [await find('P')], title: 'P2' }); // changes all IDs below
    assert.equal(await opened(), 'E');
    await app.agent('items.delete', { ids: [await find('E')] });
    await until('the parent', async () => await opened() === 'P2');
    await app.agent('items.delete', { ids: [await find('P2')] });
    await until('the backlog', async () => await opened() === null);
    await assert.rejects(app.agent('view.set', { open: 'nope' }), { code: 'not_found' });
  });

  test('F2: notes in the dialog, on the page of an item, in the search and in the archive', async t => {
    const app = await new App(t, 'notes', await backlog(item('Other'), item('Ship', { status: 'done', progress: 100, body: 'Details' }))).start();
    const noteTexts = () => app.run(() => [...document.querySelectorAll('.opened .note-text')].map(x => x.innerText.trim()));
    const inFile = name => app.read(name).match(/^ +>> .*$/gm)?.map(l => l.trim()).filter(l => !/>> \*\*\d{4}-.*Z\*\*$/.test(l)) || [];
    const times = () => app.read().match(/>> \*\*\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\*\*$/gm)?.length || 0;

    // A new item with a note. n in the field is a letter there, not a shortcut.
    await app.click('New item');
    await app.type('[role=dialog] input', 'Ferry');
    await app.type('[role=dialog] textarea', 'number nine');
    await app.click('Create item');
    await until('saved', () => inFile().join() === '>> number nine');

    // On the page of the item: at once, newest first.
    await app.agent('view.set', { mode: 'quiet', open: (await app.agent('items.find', { query: 'ship' })).items[0].id });
    await app.type('.note-add textarea', 'first try');
    await app.click('Add note');
    await app.type('.note-add textarea', '**second** <img src=x onerror="window.hacked=1">');
    await app.click('Add note');
    await until('both notes', async () => (await noteTexts()).length === 2);
    const shown = await noteTexts();
    assert.ok(shown[0].startsWith('second') && shown[1] === 'first try', shown.join('|'));
    await until('saved', () => times() === 3);
    if (process.env.E2E_SHOT) fs.writeFileSync(process.env.E2E_SHOT, Buffer.from(await app.command('GET', '/screenshot'), 'base64'));

    // The dialog removes one and adds one, and closing it without saving does neither.
    await app.click('Edit details of the opened item');
    await app.click('Remove note'); // the last one: the oldest
    await app.click('Cancel');
    assert.equal((await noteTexts()).length, 2);
    await app.click('Edit details of the opened item');
    await app.click('Remove note');
    await app.type('[role=dialog] textarea', 'third try');
    await app.click('Save changes');
    await until('saved', () => /third try/.test(app.read()) && !/first try/.test(app.read()));
    assert.ok(app.read().includes('  > Details\n  >> **'));
    assert.equal(await app.run(() => window.hacked), null);

    // The search, the mark in the row, and the way through the archive.
    await app.shortcut('Escape');
    await app.type('.search-input', 'third try');
    await until('found', () => app.run(() => [...document.querySelectorAll('.row')].map(r => r.querySelector('.title').innerText + r.querySelector('.note-mark').innerText).join() === 'Ship2'));
    const before = inFile().filter(l => !/nine/.test(l));
    const [{ id }] = (await app.agent('items.find', { query: 'ship' })).items;
    const { archived } = await app.agent('archive.add', { ids: [id] });
    assert.deepEqual(inFile('archive.md'), before);
    assert.equal((await app.agent('archive.get', { id: archived[0].id })).notes.length, 2);
    await app.agent('archive.restore', { ids: [archived[0].id] });
    assert.deepEqual(inFile().filter(l => !/nine/.test(l)), before);
  });

  test('E7: hostile text runs nothing, and the page stays in the app', async t => {
    const body = '[x](a" onfocus="window.hacked=1" autofocus="1) ![x](x" onerror="window.hacked=2)\n\n<img src=x onerror="window.hacked=3">';
    const app = await new App(t, 'hostile', await backlog(item('<img src=x onerror="window.hacked=4">', { body }))).start();
    await app.click('Edit item');
    await app.find('.rte-editor');
    // The page itself must refuse these, in case bad markup ever gets through.
    await app.run(() => {
      const div = document.body.appendChild(document.createElement('div'));
      div.innerHTML = '<img src="x" onerror="window.hacked=5"><iframe src="https://example.com"></iframe>';
      window.open('https://example.com');
    });
    await sleep(500);
    const denied = await app.run(() => {
      const failed = window.denied = {};
      for (const command of ['plugin:dialog|open', 'plugin:event|emit', 'plugin:window|close', 'plugin:webview|create_webview_window']) {
        window.__TAURI__.core.invoke(command, {}).then(() => { failed[command] = false; }, e => { failed[command] = String(e); });
      }
    }).then(() => until('answers', () => app.run(() => Object.keys(window.denied).length === 4 && window.denied)));
    for (const [command, error] of Object.entries(denied)) assert.match(String(error), /not allowed/, command);
    const before = await app.run(() => location.href);
    await app.run(() => { setTimeout(() => { location.href = 'https://example.com/'; }, 0); });
    await sleep(1000);
    assert.equal(await app.run(() => location.href), before);
    assert.equal(await app.run(() => window.hacked ?? null), null);
    await app.shows('<img src=x');
  });

  test('E8: a second start leaves the first app running', async t => {
    const app = await new App(t, 'second', await backlog(item('Only one'))).start();
    const second = app.spawn(1);
    t.after(() => second.child.kill('SIGKILL'));
    assert.equal(await Promise.race([second.exited, sleep(15000).then(() => 'still running')]), 0);
    await app.shows('Only one');
    assert.equal(app.process.exitCode, null);
  });
});
