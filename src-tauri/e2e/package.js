// Test of one release package (B3): install it, start the app, add an item with the
// keyboard and one as an agent, uninstall, and check that the backlog is still there.
//   node src-tauri/e2e/package.js <file.dmg | -setup.exe | .deb | .AppImage>
// Installs for real, so use a test computer. Linux needs an X server and xdotool, and
// macOS the permission to send keys (Accessibility).
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { until, sleep } = require('./driver');

const file = path.resolve(process.argv[2]);
const TITLE = 'package test';
const AGENT_TITLE = 'added by an agent';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-package-'));
const data = path.join(temp, 'data');
const instances = path.join(temp, 'instances');
const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const root = (...command) => process.getuid() ? run('sudo', ...command) : run(...command);
const check = (ok, what) => { if (!ok) throw new Error(what); console.log(`ok: ${what}`); };

// Each kind of package: install() returns the program to start.
const packages = {
  '.dmg': {
    install() {
      const disk = path.join(temp, 'disk');
      const app = path.join(temp, 'Personal Backlog.app');
      run('hdiutil', 'attach', file, '-nobrowse', '-readonly', '-mountpoint', disk);
      try { run('cp', '-R', path.join(disk, 'Personal Backlog.app'), app); }
      finally { run('hdiutil', 'detach', disk); }
      const program = path.join(app, 'Contents/MacOS/personal-backlog');
      run('codesign', '--verify', '--deep', '--strict', app);
      check(run('lipo', '-archs', program).trim().split(' ').sort().join() === 'arm64,x86_64', 'runs on Intel and Apple Silicon');
      return program;
    },
    uninstall: program => fs.rmSync(path.join(program, '../../..'), { recursive: true }),
  },
  '.exe': {
    install() {
      run(file, '/S');
      return path.join(process.env.LOCALAPPDATA, 'Personal Backlog', 'personal-backlog.exe');
    },
    uninstall: program => run(path.join(program, '..', 'uninstall.exe'), '/S'),
  },
  '.deb': {
    install() {
      root('apt-get', 'install', '-y', file);
      return '/usr/bin/personal-backlog';
    },
    uninstall: () => root('apt-get', 'remove', '-y', 'personal-backlog'),
  },
  '.AppImage': {
    install() {
      const program = path.join(temp, 'personal-backlog.AppImage');
      fs.copyFileSync(file, program);
      fs.chmodSync(program, 0o755);
      return program;
    },
    // The app puts it there, because an AppImage has no fixed place.
    bridge: () => path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'io.github.alfishe.backlog/personal-backlog-mcp'),
    uninstall: program => fs.rmSync(program),
  },
};

// Sends Escape, "n" (new item), the title and Enter to the app.
const type = {
  linux() {
    const window = run('xdotool', 'search', '--onlyvisible', '--name', '^Personal Backlog$').trim().split('\n').pop();
    run('xdotool', 'windowfocus', '--sync', window, 'key', 'Escape', 'key', 'n', 'sleep', '0.5', 'type', '--delay', '30', TITLE);
    run('xdotool', 'key', 'Return');
  },
  // To the app's process only, so nothing is typed into another window.
  darwin(app) {
    run('python3', '-c', `
import ctypes, time
cg = ctypes.CDLL('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
cg.CGEventCreateKeyboardEvent.restype = ctypes.c_void_p
def press(code, text=''):
    for down in (True, False):
        event = ctypes.c_void_p(cg.CGEventCreateKeyboardEvent(None, ctypes.c_uint16(code), down))
        if text:
            cg.CGEventKeyboardSetUnicodeString(event, ctypes.c_ulong(1), text.encode('utf-16-le'))
        cg.CGEventPostToPid(${app.pid}, event)
        time.sleep(0.03)
press(53)
press(45, 'n')
time.sleep(0.5)
for c in '${TITLE}': press(49 if c == ' ' else 0, c)
press(36)
`);
  },
  // Through the web view's debugging port, so nothing is typed into another window. On CI
  // that port stays closed, but nobody else uses the computer: there, use the real keyboard.
  async win32(app, port) {
    if (process.env.CI) {
      run('powershell', '-NoProfile', '-Command', `$shell = New-Object -ComObject WScript.Shell
        if (-not $shell.AppActivate(${app.pid})) { throw 'no window' }
        Start-Sleep -Milliseconds 500; $shell.SendKeys('{ESC}n')
        Start-Sleep -Milliseconds 700; $shell.SendKeys('${TITLE}{ENTER}')`);
      return;
    }
    const [page] = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter(p => p.type === 'page');
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((done, fail) => { socket.onopen = done; socket.onerror = () => fail(new Error('no debugging port')); });
    let id = 0;
    const key = (key, text) => {
      const code = { Escape: 27, Enter: 13, n: 78 }[key];
      for (const type of ['keyDown', 'keyUp']) {
        socket.send(JSON.stringify({ id: ++id, method: 'Input.dispatchKeyEvent',
          params: { type, key, windowsVirtualKeyCode: code, ...(type === 'keyDown' && { text }) } }));
      }
    };
    key('Escape'); key('n', 'n');
    await sleep(500);
    socket.send(JSON.stringify({ id: ++id, method: 'Input.insertText', params: { text: TITLE } }));
    await sleep(200);
    key('Enter', '\r');
    await sleep(200);
    socket.close();
  },
}[process.platform];

// What a failed test leaves to look at.
function explain(bridge) {
  if (process.platform === 'win32') console.log(run('tasklist', '/FI', 'IMAGENAME eq personal-backlog.exe') + run('tasklist', '/FI', 'IMAGENAME eq msedgewebview2.exe'));
  for (const method of ['app.info', 'view.get']) console.log(JSON.stringify(askAgent(bridge, method, {})));
}

// Start the bridge like an MCP client does, and add an item.
function askAgent(bridge, name, args) {
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'invoke', arguments: { name, arguments: args } } };
  return JSON.parse(execFileSync(bridge, [], {
    input: JSON.stringify(request) + '\n', encoding: 'utf8', timeout: 40000,
    env: { ...process.env, PERSONAL_BACKLOG_INSTANCES_DIR: instances },
  }));
}
function callAgent(bridge) {
  const answer = askAgent(bridge, 'items.add', { title: AGENT_TITLE });
  if (answer.result?.isError !== undefined) throw new Error(JSON.stringify(answer));
}

const freePort = () => new Promise(done => {
  const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => done(port)); });
});
const isOpen = port => new Promise(done => {
  const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); done(true); }).on('error', () => done(false));
});

(async () => {
  const kind = packages[path.extname(file)];
  const backlog = path.join(data, 'backlog.md');
  const saved = () => fs.existsSync(backlog) && fs.readFileSync(backlog, 'utf8').includes(TITLE);
  fs.mkdirSync(data);

  const program = kind.install();
  check(fs.existsSync(program), 'installed');
  const bridge = () => kind.bridge?.() ?? path.join(path.dirname(program), `personal-backlog-mcp${path.extname(file) === '.exe' ? '.exe' : ''}`);
  try {
    const [driverPort, debugPort] = [await freePort(), await freePort()];
    const app = spawn(program, [], {
      detached: process.platform !== 'win32', // its own process group, to end all of it
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        ...process.env, PERSONAL_BACKLOG_DIR: data, PERSONAL_BACKLOG_INSTANCES_DIR: instances,
        TAURI_WEBDRIVER_PORT: String(driverPort),
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort}`,
        APPIMAGE_EXTRACT_AND_RUN: '1', // no FUSE needed
      },
    });
    const exited = new Promise(done => app.once('exit', done));
    try {
      // The page may not be ready for the first keys.
      await Promise.race([exited.then(code => { throw new Error(`the app ended with ${code}`); }), until('the new item is saved', async () => {
        await sleep(3000);
        try { await type(app, debugPort); }
        catch (e) { console.log(`${Math.round(process.uptime())} s: ${e.message}`); throw e; }
        await sleep(3000);
        return saved();
      }, 180000)]).catch(e => { // the first start on a new computer can take long
        try { explain(bridge()); } catch (e) { console.log(`no more details: ${e.message}`); }
        throw e;
      });
      check(true, 'started, and the new item is saved');
      check(!await isOpen(driverPort), 'no WebDriver server inside');
      callAgent(bridge());
      check(fs.readFileSync(backlog, 'utf8').includes(AGENT_TITLE), 'an agent added an item');
    } finally {
      if (process.platform === 'win32') { try { run('taskkill', '/T', '/F', '/PID', String(app.pid)); } catch { /* it has ended */ } }
      else { try { process.kill(-app.pid, 'SIGKILL'); } catch { /* it has ended */ } }
      await exited;
    }
  } finally {
    await kind.uninstall(program);
  }
  // The Windows uninstaller goes on in the background.
  await until('the program is removed', () => !fs.existsSync(program), 30000);
  check(true, 'uninstalled');
  check(saved(), 'the backlog is still there');
  await until('the test folder is deleted', () => { fs.rmSync(temp, { recursive: true, force: true }); return true; });
})().catch(e => { console.error(`FAILED: ${e.message}\nTest folder: ${temp}`); process.exit(1); });
