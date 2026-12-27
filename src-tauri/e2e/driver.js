// Starts the real app and drives it through the WebDriver server that test builds contain
// (cargo feature `e2e`). It is plain HTTP, so no client library is needed.
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf'; // fixed by the WebDriver standard
const SCRIPT_TIME = 15000; // ms; computers that run CI can be very busy
const sleep = ms => new Promise(done => setTimeout(done, ms));

const target = process.env.CARGO_TARGET_DIR || path.join(__dirname, '..', 'target');
const binary = process.env.E2E_APP
  || path.join(target, process.env.E2E_PROFILE || 'debug', 'personal-backlog' + (process.platform === 'win32' ? '.exe' : ''));

const TIMEOUT = Number(process.env.E2E_TIMEOUT) || 15000;

// The test runner shows results late, and nothing at all if a test hangs. This file is up to date.
function log(text) {
  if (process.env.E2E_LOG) fs.appendFileSync(process.env.E2E_LOG, `${new Date().toISOString()} ${text}\n`);
}

async function until(what, check, timeout = TIMEOUT) {
  const start = Date.now(), end = start + timeout;
  let last;
  while (Date.now() < end) {
    try {
      const value = await check();
      if (value) {
        if (Date.now() - start > 3000) log(`slow, ${Date.now() - start} ms: ${what}`);
        return value;
      }
    }
    catch (e) { last = e; }
    await sleep(50);
  }
  log(`timed out: ${what}`);
  throw new Error(`Timed out: ${what}${last ? ` (${last.message})` : ''}`);
}

function freePort() {
  return new Promise((done, fail) => {
    const server = net.createServer().once('error', fail);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => done(port)); });
  });
}

// One test's folder and app. `files` are the initial contents of the data folder.
class App {
  constructor(t, id, files = {}) {
    this.id  = id;
    this.errors = ''; // what the app printed
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-e2e-'));
    this.data = path.join(this.dir, 'data');
    fs.mkdirSync(this.data);
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(this.data, name), content);
    log(`${id}: ${t.name}`);
    t.after(async () => {
      log(`${id}: test ends`);
      clearInterval(this.alarm);
      if (this.process?.exitCode === null) {
        this.process.kill('SIGKILL');
        await this.hasExited();
      }
      this.process?.stderr.destroy(); // the web view's own processes can keep it open
      // On Windows the web view's own processes can hold files for a moment longer.
      await until('the test folder is deleted', () => { fs.rmSync(this.dir, { recursive: true, force: true }); return true; });
      log(`${id}: cleaned up`);
    });
  }

  spawn(port) {
    const child = spawn(binary, [], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, PERSONAL_BACKLOG_DIR: this.data, E2E_DIR: this.dir, E2E_ID: this.id, TAURI_WEBDRIVER_PORT: String(port),
        PERSONAL_BACKLOG_MCP_PORT: '0', PERSONAL_BACKLOG_INSTANCES_DIR: path.join(this.dir, 'instances') },
    });
    child.stderr.on('data', text => { this.errors += text; process.stderr.write(text); });
    const exited = new Promise((done, fail) => { child.once('exit', code => { log(`${this.id}: the app exits, ${code}`); done(code); }); child.once('error', fail); });
    exited.catch(() => {}); // reported by whoever waits for it
    return { child, exited };
  }

  async start() {
    this.agentUrl = null;
    const port = await freePort();
    this.url = `http://127.0.0.1:${port}`;
    ({ child: this.process, exited: this.exited } = this.spawn(port));
    await until('the app starts', async () => (await fetch(this.url + '/status', { signal: AbortSignal.timeout(TIMEOUT) })).ok, Math.max(TIMEOUT, 40000));
    this.session = await until('a session', async () =>
      (await this.http('POST', '/session', { capabilities: {} })).sessionId);
    // A script sent while the page is still loading gets lost: give up on it early and retry.
    await this.command('POST', '/timeouts', { script: 3000 });
    await until('the page is ready', () => this.run(() => !!document.querySelector('.content-title')));
    await this.command('POST', '/timeouts', { script: SCRIPT_TIME });
    // Systems put the page of a hidden window to sleep, with its timers. A call wakes it up.
    clearInterval(this.alarm);
    if (process.env.E2E_HIDDEN && this.wake !== false) this.alarm = setInterval(() => this.run(() => 0).catch(() => {}), 500).unref();
    log(`${this.id}: started`);
    return this;
  }

  async http(method, route, body) {
    const response = await fetch(this.url + route, {
      method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(TIMEOUT, SCRIPT_TIME) + 5000),
    });
    const { value } = await response.json();
    if (!response.ok) throw new Error(value?.message || response.statusText);
    return value;
  }
  command(method, route, body) { return this.http(method, `/session/${this.session}${route}`, body); }

  // Run a function in the page.
  run(fn, ...args) { return this.command('POST', '/execute/sync', { script: `return (${fn}).apply(null, arguments)`, args }); }

  // Load the page again and wait for it. The delay lets the answer to this command get out:
  // without it, WebView2 loses one in five.
  async reload() {
    await this.run(() => { window.old = true; setTimeout(() => location.reload(), 300); });
    await this.command('POST', '/timeouts', { script: 3000 }); // see start()
    await until('the page is loaded again', () => this.run(() => !window.old && !!document.querySelector('.content-title')));
    await this.command('POST', '/timeouts', { script: SCRIPT_TIME });
  }

  find(css) {
    return until(css, async () => (await this.command('POST', '/element', { using: 'css selector', value: css }))[ELEMENT]);
  }
  async type(css, text) { await this.command('POST', `/element/${await this.find(css)}/value`, { text }); }

  // Click the last enabled button whose text or label starts with `label`, and wait until that
  // has happened: on a busy computer the next command could otherwise overtake the click.
  async click(label) {
    await until(`button "${label}"`, () => this.run(label => {
      const button = [...document.querySelectorAll('button')].filter(b => !b.disabled
        && [b.innerText.trim(), b.getAttribute('aria-label') || '', b.title].some(x => x.startsWith(label))).pop();
      if (button) {
        window.clicking = true;
        setTimeout(() => { button.click(); window.clicking = false; }, 50); // it may close the app: answer first
      }
      return !!button;
    }, label));
    await until(`the click on "${label}"`, () => this.run(() => !window.clicking).catch(e => {
      if (this.process.exitCode !== null) return true;
      throw e;
    }));
    await sleep(100);
  }

  // Press a key while no field has the focus.
  shortcut(key) {
    return this.run(key => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); }, key);
  }

  shows(text) { return until(`text "${text}"`, () => this.run(text => document.body.innerText.includes(text), text)); }

  // Another program changes backlog.md, and the app finds out only when it saves. Without
  // stopping its regular look at the file, a slow computer would load the new version first.
  async replaceFile(content) {
    await this.run(() => SyncPoller.stop());
    fs.writeFileSync(this.file(), content);
  }

  // `meanwhile` runs just before the item is created, so before the save.
  async add(title, meanwhile = () => {}) {
    await this.click('New item');
    await this.type('[role=dialog] input', title);
    await meanwhile();
    await this.click('Create item');
  }

  // Let the page believe that its window is hidden or visible. When hidden, it does not pause
  // for the person, and every change of an agent is in the file when the answer arrives.
  hide(value) { return this.run(value => { Object.defineProperty(document, 'hidden', { value, configurable: true }); }, value); }

  // Have all changes written now, like when the window loses the focus, and wait for that.
  async saved() {
    await this.run(() => { window.dispatchEvent(new Event('blur')); });
    // Not from the screen: that can follow a moment after the change.
    await until('all is saved', async () => !(await this.agent('app.info')).unsaved_changes);
  }

  // Same as the window's close button.
  async close() { await this.command('DELETE', '/window').catch(() => {}); }
  hasExited(timeout = TIMEOUT) {
    return Promise.race([this.exited.then(code => code ?? 'killed'), sleep(timeout).then(() => { throw new Error('The app is still open'); })]);
  }

  // Call a method like an agent does. Throws with the error's code.
  async agent(method, args = {}) {
    if (!this.agentUrl) {
      const dir = path.join(this.dir, 'instances');
      this.agentUrl = await until('agent access', () => JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8')).url);
    }
    const response = await fetch(`${this.agentUrl}/api/v1/${method}`, { method: 'POST', body: JSON.stringify(args) })
      .catch(e => { throw new Error(`${e.message}: ${e.cause?.code || e.cause?.message}; the app ${this.process.exitCode === null ? 'runs' : 'is gone'}`); });
    const answer = await response.json();
    if (!response.ok) throw Object.assign(new Error(answer.error?.message), { code: answer.error?.code });
    return answer;
  }

  file(name = 'backlog.md') { return path.join(this.data, name); }
  read(name) { return fs.readFileSync(this.file(name), 'utf8'); }
  backups() {
    const dir = this.file('backups');
    return fs.existsSync(dir) ? fs.readdirSync(dir).map(name => fs.readFileSync(path.join(dir, name), 'utf8')) : [];
  }
}

module.exports = { App, until, sleep, binary };
