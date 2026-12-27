// Long run of the real app: the same work again and again, looking for growth in memory,
// open files and page elements, for errors, and for wrong files. Build it first:
//   cargo build --release --features e2e
//   node src-tauri/e2e/soak.js [--minutes 120] [--items 10000] [--shape nested]
process.env.E2E_PROFILE ||= 'release';
process.env.E2E_TIMEOUT ||= '60000'; // a busy computer is no reason to stop
// WebView2 can collect garbage on request, which makes its numbers steady.
process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS ||= '--js-flags=--expose-gc';
const fs = require('fs');
const { App, until, sleep } = require('./driver');
const { measure } = require('./processes');
const { loadApp, item } = require('../../web/test/load');
const { generate } = require('../../web/test/generate');

const option = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? fallback : process.argv[at + 1];
};
const minutes = Number(option('minutes', 120));
const items = Number(option('items', 10000));
const ROUND = Math.min(60, minutes * 3) * 1000; // measure after each round
// Systems slow down hidden and idle windows at times, so the time may vary more.
const MAX_GROWTH = { memory: 1.1, files: 1.1, elements: 1.1, heap: 1.1, oneCycle: 2 };

const { Parser } = loadApp();
const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

// Runs in the page. Errors are collected until the next load.
const watchErrors = () => {
  if (window.errors) return true;
  window.errors = [];
  addEventListener('error', e => window.errors.push(String(e.message)));
  addEventListener('unhandledrejection', e => window.errors.push(String(e.reason)));
  const log = console.error;
  console.error = (...args) => { window.errors.push(args.map(String).join(' ').slice(0, 300)); log(...args); };
  return true;
};

// Everything a user does, ending with the same backlog as before.
async function cycle(app, n) {
  const title = `Soak ${n}`;
  const setInput = (css, text) => app.run((css, text) => {
    const input = document.querySelector(css);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, css, text);
  const firstRow = text => until(`first row "${text}"`, () =>
    app.run(text => document.querySelector('.row .title')?.innerText.startsWith(text), text));
  const saved = () => until('saved', () => app.run(() => !!document.querySelector('.save-indicator.saved')));

  await app.add(title);
  await setInput('.search-input', title);
  await firstRow(title);
  await app.run(() => document.querySelector('.row .status-btn').click());
  await until('the menu', () => app.run(() => {
    const done = [...document.querySelectorAll('.status-pop-item')].find(b => b.innerText.trim() === 'Done');
    done?.click();
    return !!done;
  }));
  await until('done', () => app.run(() => document.querySelector('.row .status-btn')?.ariaLabel.startsWith('Done')));
  await app.click('Edit item');
  await app.find('.rte-collapsed');
  await app.run(() => document.querySelector('.rte-collapsed').click());
  await app.type('.rte-editor', 'Some details');
  await app.click('Save');
  await setInput('.search-input', '');
  await firstRow('Round');

  for (const part of [0.3, 1, 0.6, 0]) {
    await app.run(part => { const list = document.querySelector('.content-scroll'); list.scrollTop = list.scrollHeight * part; }, part);
    await sleep(50);
  }
  for (const label of ['Expand', 'Collapse', 'Collapse', 'Expand']) {
    await app.run(label => document.querySelector(`.row .twisty:not(.empty)[aria-label=${label}]`)?.click(), label);
    await sleep(50);
  }
  // Move the second row to the first place and back.
  const drag = () => app.run(() => {
    const rows = document.querySelectorAll('.row.level-0');
    const dataTransfer = new DataTransfer();
    const send = (type, row) => row.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    send('dragstart', rows[1]);
    setTimeout(() => { send('dragover', rows[0]); send('drop', rows[0]); send('dragend', rows[1]); }, 50);
  });
  await drag();
  await firstRow('Second');
  await drag();
  await firstRow('Round');

  await app.click('Import/Export');
  await app.click('JSON');
  await app.click('Close');

  await saved();
  await app.click('Admin');
  await app.find('.archive-search');
  await setInput('.archive-search', title);
  await app.click('Select all');
  await app.click('Archive (1)');
  await app.shows('Archived items (1)');
  await app.click('Expand');
  await app.click('Restore'); // the last such button: the archived item
  await app.shows('Archived items (0)');
  await app.click('Backlog');

  await setInput('.search-input', title);
  await firstRow(title);
  await app.click('Delete');
  await app.shows('Delete this item?');
  await app.click('Delete'); // in the question
  await until('deleted', () => app.run(() => !document.querySelector('.row')));
  await setInput('.search-input', '');
  await firstRow('Round');
  await saved();
}

// An agent works, too: it reads all the time, and changes and removes something of its own.
async function agentCycle(app, n) {
  await app.agent('view.set', { mode: n % 5 ? 'quiet' : 'visible' });
  const { id } = await app.agent('items.add', { title: `Agent ${n}`, body: 'Some *details*', priority: 'P3', children: [{ title: 'Sub' }] });
  await app.agent('items.edit', { ids: [id], status: 'in-progress', add_tags: ['agent'] });
  await app.agent('view.show', { id });
  const { archived } = await app.agent('archive.add', { ids: [id] });
  const { restored } = await app.agent('archive.restore', { ids: [archived[0].id] });
  await app.agent('items.delete', { ids: [restored[0].id] });
  // Refused for some seconds after the person typed a search.
  await until('filters', () => app.agent('view.set', { mode: 'quiet', clear_filters: true }));
  await app.run(() => { document.querySelector('.content-scroll').scrollTop = 0; });
}

// Reads next to the person's work until `work` is done.
async function whileReading(app, work) {
  let working = true;
  const done = work.finally(() => { working = false; });
  const reading = (async () => {
    while (working) {
      for (const [method, args] of [['items.find', { query: 'soak' }], ['view.get'], ['app.info']]) await app.agent(method, args);
      await sleep(200);
    }
  })();
  await Promise.all([done, reading]);
}

(async () => {
  const data = generate({ items, shape: option('shape', 'nested') });
  // The first item tells which version of the file the app shows.
  const version = n => ({ ...data, entries: [item(`Round ${n % 2}`, { priority: 'P0' }), item('Second', { priority: 'P0' }), ...data.entries] });
  const files = [await Parser.serialize(version(0)), await Parser.serialize(version(1))];
  const entriesOf = async text => Parser._serializeEntries((await Parser.parse(text)).entries).toString();
  const expected = [await entriesOf(files[0]), await entriesOf(files[1])];

  const cleanup = [];
  const app = new App({ after: fn => cleanup.push(fn) }, `soak${items}`, { 'backlog.md': files[0] });
  const problems = [];
  const samples = [];
  let cycles = 0;
  try {
    // Scripts get lost while a page loads, so wait for them only when none does.
    const patience = ms => app.command('POST', '/timeouts', { script: ms });
    await app.start();
    await patience(60000);
    await app.run(watchErrors);
    const end = Date.now() + minutes * 60000;
    console.log('| Minute | Cycles | One cycle | Memory | Files | Processes | Page elements | JS heap |');
    console.log('|-------:|-------:|----------:|-------:|------:|----------:|--------------:|--------:|');
    for (let round = 0; Date.now() < end; round++) {
      const start = Date.now();
      let count = 0;
      do {
        await whileReading(app, cycle(app, ++cycles));
        await agentCycle(app, cycles);
        count++;
      } while (Date.now() - start < ROUND);
      const oneCycle = (Date.now() - start) / count;

      await app.saved();
      if (await entriesOf(app.read()) !== expected[round % 2]) throw new Error(`Round ${round}: backlog.md is not as expected`);
      if ((await Parser.parse(app.read('archive.md'))).entries.length) throw new Error(`Round ${round}: archive.md is not empty`);
      const errors = await app.run(() => window.errors.splice(0));
      problems.push(...errors.map(e => `Round ${round}: ${e}`));

      // Back to the start: history and backups grow by design. Sometimes the app finds the
      // new file itself, sometimes the page is loaded again.
      fs.rmSync(app.file('backups'), { recursive: true, force: true });
      fs.rmSync(app.file('archive.md'));
      fs.writeFileSync(app.file(), files[(round + 1) % 2]);
      if (round % 2) {
        await app.reload();
        await until('watching for errors', () => app.run(watchErrors));
        await patience(60000);
      }
      await until('the new version', () => app.run(n => document.querySelector('.row .title')?.innerText === `Round ${n}`, (round + 1) % 2));
      await sleep(2000);

      await app.run(() => { window.gc?.(); });
      const page = await app.run(() => ({
        elements: document.querySelectorAll('*').length, heap: performance.memory?.usedJSHeapSize / 1e6 || null,
      }));
      const s = { minute: (Date.now() - end) / 60000 + minutes, oneCycle, ...measure(app.process.pid), ...page };
      samples.push(s);
      console.log(`| ${s.minute.toFixed(1)} | ${cycles} | ${Math.round(oneCycle)} ms | ${Math.round(s.memory)} MB | ${s.files} | ${s.processes} | ${s.elements} | ${s.heap ? Math.round(s.heap) + ' MB' : '-'} |`);
    }
    await app.close();
    if (await app.hasExited(30000) !== 0) problems.push('The app did not end normally');
  } catch (e) {
    problems.push(`After ${cycles} cycles: ${e.message}`);
    const page = await app.run(() => ({
      search: document.querySelector('.search-input')?.value, errors: window.errors, focus: document.activeElement.className,
      text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 1500), dialog: document.querySelector('[role=dialog]')?.innerText,
    })).catch(e => e.message);
    const lines = name => (fs.existsSync(app.file(name)) ? app.read(name) : '').split('\n').filter(l => l.includes(`Soak ${cycles}`));
    console.log(JSON.stringify({ page, backlog: lines('backlog.md'), archive: lines('archive.md') }, null, 1));
  } finally {
    if (/panicked/.test(app.errors)) problems.push(app.errors.match(/.*panicked.*/)[0]);
    for (const fn of cleanup) await fn();
  }

  // Compare the first and the last part after warming up.
  const warm = samples.filter(s => s.minute > Math.min(10, minutes / 4));
  const part = Math.floor(warm.length / 3);
  if (!part) problems.push('Too few measurements');
  else for (const [name, limit] of Object.entries(MAX_GROWTH)) {
    // Memory goes up and down with garbage collection. A leak raises the lowest values.
    const typical = ['memory', 'heap'].includes(name) ? list => Math.min(...list) : median;
    const [first, last] = [warm.slice(0, part), warm.slice(-part)].map(list => typical(list.map(s => s[name])));
    if (!first) continue; // only one of the web views reports its heap
    const change = `${name}: ${first.toFixed(0)} -> ${last.toFixed(0)}`;
    console.log(change);
    if (last > first * limit && last - first > 5) problems.push(`Growth in ${change}`);
  }
  console.log(problems.length ? `FAILED\n${problems.join('\n')}` : `OK: ${cycles} cycles`);
  process.exitCode = problems.length ? 1 : 0;
})();
