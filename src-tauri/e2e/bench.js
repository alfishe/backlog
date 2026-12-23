// Speed of the real app with large backlogs. Build it first:
//   cargo build --release --features e2e
//   node src-tauri/e2e/bench.js [--items 1000,10000,100000] [--shape nested,flat,text] [--check 2]
// --check N fails if an operation takes more than N times its budget.
process.env.E2E_PROFILE ||= 'release'; // a debug build saves over ten times slower
const { App, until } = require('./driver');
const { loadApp } = require('../../web/test/load');
const { generate } = require('../../web/test/generate');

const option = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? fallback : process.argv[at + 1];
};

// Milliseconds, see doc/desktop/02-target-design.md.
const BUDGET = {
  10000:  { open: 1000, edit: 50,  search: 50,  save: 200 },
  100000: { open: 4000, edit: 150, search: 250, save: 1500 },
};
const MAX_ROWS = 150;

// Runs in the page. Times include style and layout, but not painting.
async function measure() {
  const channel = new MessageChannel();
  const tick = () => new Promise(done => { channel.port1.onmessage = done; channel.port2.postMessage(0); });
  const time = async (act, done) => {
    const start = performance.now();
    act();
    while (!done()) {
      if (performance.now() - start > 60000) throw new Error(`No result: ${done}`);
      await tick();
    }
    document.body.offsetHeight;
    return performance.now() - start;
  };
  const wait = ms => new Promise(done => setTimeout(done, ms));
  const $ = css => document.querySelector(css);
  const heading = () => $('.content-title').innerText;
  const result = { rows: 0, scroll: 0, edit: 0, search: 0, save: 0 };
  const countRows = () => { result.rows = Math.max(result.rows, document.querySelectorAll('.row').length); };
  const worst = (name, ms) => { result[name] = Math.max(result[name], ms); };
  countRows();

  const scroller = $('.content-scroll');
  const rowInView = () => {
    const box = scroller.getBoundingClientRect();
    return !!document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('.row');
  };
  for (const part of [0.5, 1, 0.25, 0]) {
    worst('scroll', await time(() => { scroller.scrollTop = scroller.scrollHeight * part; }, rowInView));
    countRows();
  }

  const saved = () => $('.save-indicator').classList.contains('saved');
  for (const status of ['Done', 'Blocked', 'Open', 'Done']) {
    const button = () => $('.row .status-btn');
    if (button().title.startsWith(status)) continue;
    button().click();
    await tick();
    const choice = [...document.querySelectorAll('.status-pop-item')].find(b => b.innerText.trim() === status);
    worst('edit', await time(() => choice.click(), () => button().title.startsWith(status)));
    // Losing the focus saves at once, without the 600 ms delay.
    worst('save', await time(() => window.dispatchEvent(new Event('blur')), saved));
    await wait(50);
  }

  const input = $('.search-input');
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  // Each one matches a different number of items, which the heading shows.
  for (const text of ['task', '7', '77', '777', '']) {
    const before = heading();
    worst('search', await time(() => {
      setValue.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, () => heading() !== before));
    countRows();
    await wait(50);
  }
  return result;
}

async function bench(items, shape) {
  const cleanup = [];
  const data = generate({ items, shape });
  const content = await loadApp().Parser.serialize(data);
  const app = new App({ after: fn => cleanup.push(fn) }, `bench${items}${shape}`, { 'backlog.md': content });
  try {
    await app.start();
    await until('rows', () => app.run(() => !!document.querySelector('.row')), 120000);
    // Loaded once more, so that starting the web view itself is not counted.
    await app.run(() => { window.old = true; setTimeout(() => location.reload()); });
    await until('rows after reload', () => app.run(() => !window.old && !!document.querySelector('.row')), 120000);
    const open = await app.run(() => performance.getEntriesByName('app-ready')[0].startTime);
    // Starts it without waiting: a script may only run for a few seconds.
    await app.run(`() => { (${measure})().then(r => { window.result = r; }, e => { window.result = { error: String(e) }; }); }`);
    const result = await until('results', () => app.run(() => window.result), 400000);
    if (result.error) throw new Error(result.error);
    return { open, ...result, size: content.length / 1e6 };
  } finally {
    for (const fn of cleanup) await fn();
  }
}

(async () => {
  const limit = Number(option('check', 0));
  const problems = [];
  console.log('| Items | Shape | File | Open | Edit | Search | Scroll | Save | Rows in the DOM |');
  console.log('|------:|-------|-----:|-----:|-----:|-------:|-------:|-----:|----------------:|');
  for (const items of option('items', '1000,10000,100000').split(',').map(Number)) {
    for (const shape of option('shape', 'nested').split(',')) {
      const r = await bench(items, shape);
      const ms = n => `${Math.round(n)} ms`;
      console.log(`| ${items.toLocaleString('en')} | ${shape} | ${r.size.toFixed(1)} MB | ${ms(r.open)} | ${ms(r.edit)} | ${ms(r.search)} | ${ms(r.scroll)} | ${ms(r.save)} | ${r.rows} |`);
      if (!limit) continue;
      for (const [name, budget] of Object.entries(BUDGET[items] || {})) {
        if (r[name] > budget * limit) problems.push(`${items} ${shape}: ${name} took ${ms(r[name])}, the limit is ${ms(budget * limit)}`);
      }
      if (r.rows > MAX_ROWS) problems.push(`${items} ${shape}: ${r.rows} rows in the DOM, the limit is ${MAX_ROWS}`);
    }
  }
  if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
})();
