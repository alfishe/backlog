const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { web } = require('./load');

const lf = t => t.replace(/\r\n/g, '\n');
const bundle = (...args) =>
  spawnSync(process.execPath, [path.join(web, 'bundle.js'), ...args], { encoding: 'utf8' });

test('B1: the committed page matches its sources and has no remote scripts', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const out = path.join(dir, 'out.html');
  const run = bundle(path.join(web, 'index.html'), out);
  assert.equal(run.status, 0, run.stderr);
  const built = lf(fs.readFileSync(out, 'utf8'));
  const committed = lf(fs.readFileSync(path.join(web, '../webapp/index-style-v2.html'), 'utf8'));
  assert.ok(built === committed, 'webapp/index-style-v2.html is out of date: run "npm run build" in web/');
  assert.ok(!/<script[^>]+src=["']https?:/.test(built), 'remote script found');
});

test('B1: the desktop page loads nothing from the network', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const out = path.join(dir, 'new', 'index.html');
  const run = bundle('--desktop', path.join(web, 'index.html'), out);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(!/fonts\.g|unpkg\.com\//.test(fs.readFileSync(out, 'utf8').replace(/<!--[\s\S]*?-->/g, '')));

  const page = path.join(dir, 'remote.html');
  fs.writeFileSync(page, '<img src="https://example.com/x.png">');
  assert.notEqual(bundle('--desktop', page, path.join(dir, 'x.html')).status, 0);
});

test('B1: a missing source file stops the build', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const page = path.join(dir, 'index.html');
  fs.writeFileSync(page, '<script src="missing.js"></script>');
  assert.notEqual(bundle(page, path.join(dir, 'out.html')).status, 0);
  assert.ok(!fs.existsSync(path.join(dir, 'out.html')));
});
