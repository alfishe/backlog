// Storage layer: Parser, ApiBackend, DirectBackend, Storage detection, SyncPoller.
// Compatible with web/index.html and server/server.py file format.
//
// File format (backlog.md):
//   # Backlog
//   <!-- SECTION: ENTRIES -->
//   - [ ] [P1] Title *(due: ..., reason: ..., tags: tag1 tag2, progress: 50)*
//     - [x] [P0] Child *(progress: 100)*
//       > Details
//       >> **2026-12-31T12:00:00Z**
//       >> A note, with the time it was added
//   <!-- SECTION: HISTORY -->
//   | Timestamp | Item ID | Action | Details |
//   <!-- SECTION: INTEGRITY -->
//   <!-- saved: ... | checksum: sha256:... | entries: N | history: N -->

// Metadata fields are separated by commas, so a comma inside a value is written as
// an HTML entity. Markdown viewers still show it as a comma.
const escapeMeta   = v => v.replace(/,/g, '&#44;');
const unescapeMeta = v => v.replace(/&#44;/g, ',');

// The line with the time that starts a note. A backslash marks a line of text that looks like one.
const NOTE_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const NOTE_HEAD = /^(\\*)\*\*(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)\*\*$/;

// ---- Parser ----
const Parser = {
  async parse(text) {
    // Accept Windows and old Mac line endings, and a byte order mark.
    text = (text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (!text.trim()) {
      return { entries: [], history: [], meta: null, checksumOk: false };
    }

    const entStart  = text.indexOf('<!-- SECTION: ENTRIES -->');
    const histStart = text.indexOf('<!-- SECTION: HISTORY -->');
    const intStart  = text.indexOf('<!-- SECTION: INTEGRITY -->');

    const entriesText = entStart !== -1
      ? text.slice(entStart, histStart !== -1 ? histStart : intStart !== -1 ? intStart : text.length)
      : text;
    const historyText = histStart !== -1
      ? text.slice(histStart, intStart !== -1 ? intStart : text.length)
      : '';

    // Parse integrity marker
    let meta = null;
    let checksumOk = false;
    if (intStart !== -1) {
      const m = text.slice(intStart).match(
        /saved:\s*([^|]+?)\s*\|\s*checksum:\s*([^|]+?)\s*\|\s*entries:\s*(\d+)\s*\|\s*history:\s*(\d+)/
      );
      if (m) {
        meta = {
          saved:        m[1].trim(),
          checksum:     m[2].trim(),
          entryCount:   +m[3],
          historyCount: +m[4],
        };
        // Strip section-marker prefix + surrounding whitespace to get raw content,
        // matching server.py's compute_checksum() which uses raw (marker-free) payload.
        // Only blank lines are framing: a trailing space can belong to an item body.
        const unframe = t => t.replace(/^\n+|\n+$/g, '');
        const rawEnt  = unframe(entriesText.slice('<!-- SECTION: ENTRIES -->'.length));
        const rawHist = unframe(historyText.slice('<!-- SECTION: HISTORY -->'.length));
        const payload = rawEnt + '\n' + rawHist;
        const buf  = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
        const hash = 'sha256:' + Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
        checksumOk = hash === meta.checksum;
      }
    }

    // Parse history table
    const history = [];
    for (const line of historyText.split('\n')) {
      if (!line.trim().startsWith('|')) continue;
      const parts = line.split('|').map(s => s.trim()).filter(Boolean);
      if (parts.length >= 4 && parts[0] !== 'Timestamp' && !parts[0].match(/^-+$/)) {
        history.push({ timestamp: parts[0], itemId: parts[1], action: parts[2], details: parts[3] });
      }
    }

    // Parse entries (indented markdown list)
    const GLYPH_MAP = { ' ': 'open', 'x': 'done', '!': 'blocked', '>': 'postponed', '/': 'in-progress', '-': 'cancelled' };
    const entries = [];
    const stack = [{ children: entries, depth: -1, level: 0, item: null }];
    const lines = entriesText.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // A line of a note. Without a time line before it, it is a part of the body.
      const noteMatch = line.match(/^(\s*)>>(?: (.*))?$/);
      if (noteMatch) {
        const owner = stack.findLast(s => s.item && s.depth === noteMatch[1].length / 2 - 1)?.item;
        const text = noteMatch[2] || '', head = text.match(NOTE_HEAD);
        if (owner && head && !head[1]) { owner.notes.push({ at: head[2], text: null }); continue; }
        const note = owner?.notes.at(-1);
        if (note) {
          const own = head ? text.slice(1) : text;
          note.text = note.text === null ? own : note.text + '\n' + own;
          continue;
        }
      }

      // Check for body line (starts with whitespace + "> ")
      const bodyMatch = line.match(/^(\s*)>\s?(.*)$/);
      if (bodyMatch) {
        // Body line - attach to the most recent item in the stack
        // Body indent is one level deeper than its parent item (e.g., item at depth 0 has body at depth 1)
        const bodyIndent = bodyMatch[1].length / 2;
        const bodyLine = bodyMatch[2];
        // Find the item whose depth is bodyIndent - 1 (body is indented under its item)
        for (let j = stack.length - 1; j >= 0; j--) {
          if (stack[j].item && stack[j].depth === bodyIndent - 1) {
            if (stack[j].item.body === null) stack[j].item.body = '';
            else stack[j].item.body += '\n';
            stack[j].item.body += bodyLine;
            break;
          }
        }
        continue;
      }

      const m = line.match(/^(\s*)[-*]\s*\[([ x!>/\-])\]\s*(.*)$/);
      if (!m) continue;

      const depth  = m[1].length / 2;
      const status = GLYPH_MAP[m[2]] || 'open';
      const raw    = m[3].trim();

      let title = raw, due = null, reason = null, tags = [], priority = 'P1', progress = 0;
      let archived = null, restorePath = null;

      const metaM = raw.match(/^(.*?)\s*\*\((.*)\)\*\s*$/);
      if (metaM) {
        title = metaM[1].trim();
        for (const p of metaM[2].split(',').map(s => s.trim())) {
          if      (p.startsWith('due:'))          due         = p.slice(4).trim();
          else if (p.startsWith('reason:'))       reason      = unescapeMeta(p.slice(7).trim());
          else if (p.startsWith('tags:'))         tags        = p.slice(5).trim().split(/\s+/).filter(Boolean);
          else if (p.startsWith('priority:'))     priority    = p.slice(9).trim().toUpperCase();
          else if (p.startsWith('progress:'))     progress    = parseInt(p.slice(9).trim(), 10) || 0;
          else if (p.startsWith('archived:'))     archived    = p.slice(9).trim();
          else if (p.startsWith('restore-path:')) restorePath = p.slice(13).trim();
        }
      }

      // Priority prefix [P0] embedded in title
      const pm = title.match(/^\[(P\d)\]\s*/);
      if (pm) { priority = pm[1]; title = title.slice(pm[0].length); }

      while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop();
      const parentLevel = stack[stack.length - 1].level;

      const item = {
        id: null, // computed below, once the tree is complete
        level: parentLevel + 1,
        title, status, priority, due, reason, tags,
        progress: status === 'done' ? 100 : progress,
        collapsed: false,
        children: [],
        body: null,
        notes: [],
        archived: archived || null,
        restorePath: restorePath || null,
      };
      stack[stack.length - 1].children.push(item);
      stack.push({ children: item.children, depth, level: item.level, item });
    }
    walkTree(entries, it => { for (const n of it.notes) n.text ??= ''; });
    assignIds(entries);

    return { entries, history, meta, checksumOk };
  },

  async serialize(data) {
    const entriesText = this._serializeEntries(data.entries);
    const historyText = this._serializeHistory(data.history);
    const payload  = entriesText + '\n' + historyText;
    const buf      = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
    const hash     = 'sha256:' + Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    const saved    = new Date().toISOString().slice(0, 19) + 'Z';
    const nEntries = this._countItems(data.entries);
    const nHistory = data.history.length;
    const marker   = `<!-- saved: ${saved} | checksum: ${hash} | entries: ${nEntries} | history: ${nHistory} -->`;
    return `# Backlog\n\n<!-- SECTION: ENTRIES -->\n\n${entriesText}\n\n<!-- SECTION: HISTORY -->\n\n${historyText}\n\n<!-- SECTION: INTEGRITY -->\n\n${marker}\n`;
  },

  _serializeEntries(items, depth = 0, lines = []) {
    const indent = '  '.repeat(depth);
    const GLYPH  = { open: ' ', 'in-progress': '/', blocked: '!', postponed: '>', done: 'x', cancelled: '-' };
    for (const it of items) {
      const meta = [];
      if (it.due)          meta.push(`due: ${it.due}`);
      if (it.reason)       meta.push(`reason: ${escapeMeta(it.reason)}`);
      if (it.tags?.length) meta.push(`tags: ${it.tags.join(' ')}`);
      if (it.priority && it.priority !== 'P1') meta.push(`priority: ${it.priority}`);
      if ((it.progress ?? 0) > 0) meta.push(`progress: ${it.progress}`);
      if (it.archived)     meta.push(`archived: ${it.archived}`);
      if (it.restorePath)  meta.push(`restore-path: ${it.restorePath}`);
      const metaStr = meta.length ? ` *(${meta.join(', ')})*` : '';
      const prefix  = it.priority ? `[${it.priority}] ` : '';
      lines.push(`${indent}- [${GLYPH[it.status] || ' '}] ${prefix}${it.title}${metaStr}`);
      // Serialize body as indented blockquote lines (one level deeper than item)
      if (it.body) {
        const bodyIndent = '  '.repeat(depth + 1);
        for (const bodyLine of it.body.split('\n')) {
          lines.push(`${bodyIndent}> ${bodyLine}`);
        }
      }
      if (Array.isArray(it.notes)) {
        const noteIndent = '  '.repeat(depth + 1);
        for (const n of it.notes) {
          if (!NOTE_TIME.test(n?.at) || typeof n.text !== 'string') continue; // only in a JSON import
          lines.push(`${noteIndent}>> **${n.at}**`);
          for (const text of n.text.split('\n')) lines.push(`${noteIndent}>> ${NOTE_HEAD.test(text) ? '\\' : ''}${text}`);
        }
      }
      if (it.children?.length) {
        this._serializeEntries(it.children, depth + 1, lines);
      }
    }
    return depth === 0 ? lines.join('\n') : null;
  },

  _serializeHistory(rows) {
    const lines = ['| Timestamp | Item ID | Action | Details |', '|-----------|---------|--------|---------|'];
    for (const r of rows) lines.push(`| ${r.timestamp} | ${r.itemId} | ${r.action} | ${r.details} |`);
    return lines.join('\n');
  },

  _countItems(items) {
    let n = 0;
    for (const it of items) { n++; n += this._countItems(it.children || []); }
    return n;
  },
};

// ---- API Backend (python server.py) ----
const ApiBackend = {
  async detect() {
    if (location.protocol === 'file:') return false; // no server in file:// context
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 800);
    try {
      const r = await fetch('/api/health', { signal: ctrl.signal });
      clearTimeout(t);
      return r.ok;
    } catch { clearTimeout(t); return false; }
  },

  async load() {
    const r = await fetch('/api/backlog');
    if (!r.ok) throw new Error('API load failed: ' + r.status);
    return r.json(); // { content, checksum }
  },

  async save(content) {
    const r = await fetch('/api/backlog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    if (!r.ok) throw new Error('API save failed: ' + r.status);
    return r.json(); // { ok, checksum, saved }
  },

  // undefined: this server is older than view.json
  async loadView() {
    const r = await fetch('/api/view');
    if (r.status === 404) return undefined;
    if (!r.ok) throw new Error('API view load failed: ' + r.status);
    return (await r.json()).content;
  },

  async saveView(content) {
    const r = await fetch('/api/view', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    if (!r.ok) throw new Error('API view save failed: ' + r.status);
  },

  async listBackups() {
    try {
      const r = await fetch('/api/backups');
      if (!r.ok) return [];
      return (await r.json()).backups || [];
    } catch { return []; }
  },

  async restoreBackup(name) {
    const r = await fetch('/api/backups/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    return r.ok ? r.json() : { ok: false };
  },

  async readBackup(name) {
    const r = await fetch(`/api/backups/${encodeURIComponent(name)}`);
    if (!r.ok) throw new Error(`The server answered ${r.status}`);
    return r.text();
  },

  async getHealthInfo() {
    try {
      const r = await fetch('/api/health');
      if (!r.ok) return {};
      const j = await r.json();
      return {
        masterSize: j.masterSize || 0,
        statsSize: 0,
        masterPath: j.masterPath || '',
        backupsPath: j.backupsPath || '',
        archiveExists: j.archiveExists || false,
        archiveSize: j.archiveSize || 0,
        archivePath: j.archivePath || '',
      };
    } catch { return {}; }
  },

  async loadArchive() {
    const r = await fetch('/api/archive');
    if (!r.ok) throw new Error('API archive load failed: ' + r.status);
    return r.json(); // { content, checksum, exists }
  },

  async saveArchive(backlogContent, archiveContent) {
    const r = await fetch('/api/archive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backlog: backlogContent, archive: archiveContent }),
    });
    if (!r.ok) throw new Error('API archive save failed: ' + r.status);
    return r.json();
  },

  async restoreFromArchive(backlogContent, archiveContent) {
    const r = await fetch('/api/archive/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backlog: backlogContent, archive: archiveContent }),
    });
    if (!r.ok) throw new Error('API archive restore failed: ' + r.status);
    return r.json();
  },
};

// Backup file name with a timestamp that is never used twice, even for quick saves.
let lastBackupTime = 0;
function backupName() {
  lastBackupTime = Math.max(Date.now(), lastBackupTime + 1);
  return `backlog_${new Date(lastBackupTime).toISOString().slice(0, 23).replace(/[:T.]/g, '-')}.md`;
}

// ---- Direct File Backend (File System Access API) ----
const DirectBackend = {
  dirHandle: null,
  _DB_NAME: 'pb-storage-v2',
  _STORE:   'handles',
  _KEY:     'root',

  async detect() {
    return typeof window.showDirectoryPicker === 'function';
  },

  // Silent reconnect — no user gesture. Returns true if the stored handle
  // is still accessible and permission is already granted.
  async tryAutoConnect() {
    this.dirHandle = await this._loadHandle();
    if (!this.dirHandle) return false;
    try {
      return (await this.dirHandle.queryPermission({ mode: 'readwrite' })) === 'granted';
    } catch { return false; }
  },

  // Explicit connect — requires a user gesture (button click).
  // Shows the directory picker on first use; re-prompts for permission on subsequent uses.
  async connect() {
    let handle = await this._loadHandle();
    if (!handle) {
      handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      await this._saveHandle(handle);
    }
    const perm = await handle.requestPermission({ mode: 'readwrite' });
    if (perm !== 'granted') throw new Error('Permission denied');
    this.dirHandle = handle;
  },

  _loadHandle() {
    return new Promise(res => {
      const req = indexedDB.open(this._DB_NAME, 1);
      req.onupgradeneeded = e => e.target.result.createObjectStore(this._STORE);
      req.onsuccess = e => {
        const get = e.target.result.transaction(this._STORE, 'readonly').objectStore(this._STORE).get(this._KEY);
        get.onsuccess = () => res(get.result || null);
        get.onerror   = () => res(null);
      };
      req.onerror = () => res(null);
    });
  },

  _saveHandle(handle) {
    return new Promise((res, rej) => {
      const req = indexedDB.open(this._DB_NAME, 1);
      req.onsuccess = e => {
        const tx = e.target.result.transaction(this._STORE, 'readwrite');
        tx.objectStore(this._STORE).put(handle, this._KEY);
        tx.oncomplete = () => res();
        tx.onerror    = () => rej(tx.error);
      };
    });
  },

  async _readFile(name) {
    try {
      const h = await this.dirHandle.getFileHandle(name);
      return await (await h.getFile()).text();
    } catch (e) {
      // Only a missing file means "empty". Any other error must reach the user,
      // or an unreadable backlog would look empty and be overwritten.
      if (e.name === 'NotFoundError') return null;
      throw e;
    }
  },

  async _writeFile(name, content, dirHandle) {
    const dir = dirHandle || this.dirHandle;
    const h = await dir.getFileHandle(name, { create: true });
    const w = await h.createWritable();
    await w.write(content);
    await w.close();
  },

  async load() {
    const content = await this._readFile('backlog.md');
    return { content: content || '', checksum: '' };
  },

  async save(content) {
    await this._writeFile('backlog.md', content);
    // Create backup
    try {
      const dir = await this.dirHandle.getDirectoryHandle('backups', { create: true });
      await this._writeFile(backupName(), content, dir);
    } catch { /* backup failure is non-fatal */ }
    return { ok: true };
  },

  loadView()        { return this._readFile('view.json'); },
  saveView(content) { return this._writeFile('view.json', content); },

  async listBackups() {
    try {
      const dir     = await this.dirHandle.getDirectoryHandle('backups', { create: true });
      const backups = [];
      for await (const [name, h] of dir.entries()) {
        if (!name.startsWith('backlog_') || !name.endsWith('.md')) continue;
        const f = await h.getFile();
        const end = await f.slice(-512).text(); // the marker is at the end
        backups.push({
          name,
          size:      f.size,
          timestamp: new Date(f.lastModified).toISOString(),
          valid:     end.includes('<!-- saved:'),
        });
      }
      return backups.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    } catch { return []; }
  },

  async readBackup(name) {
    const dir = await this.dirHandle.getDirectoryHandle('backups');
    return (await (await dir.getFileHandle(name)).getFile()).text();
  },

  async restoreBackup(name) {
    try {
      await this._writeFile('backlog.md', await this.readBackup(name));
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  },

  async getHealthInfo() {
    try {
      const f = await (await this.dirHandle.getFileHandle('backlog.md')).getFile();
      let archiveExists = false, archiveSize = 0;
      try {
        const af = await (await this.dirHandle.getFileHandle('archive.md')).getFile();
        archiveExists = true;
        archiveSize = af.size;
      } catch {}
      return { masterSize: f.size, statsSize: 0, dirName: this.dirHandle?.name ?? null, archiveExists, archiveSize };
    } catch { return { masterSize: 0, statsSize: 0, dirName: this.dirHandle?.name ?? null, archiveExists: false, archiveSize: 0 }; }
  },

  async loadArchive() {
    const content = await this._readFile('archive.md');
    return { content: content || '', checksum: '', exists: !!content };
  },

  // Both moves write the destination first: a crash in between leaves a duplicate,
  // never a lost item.
  async saveArchive(backlogContent, archiveContent) {
    await this._writeFile('archive.md', archiveContent);
    return this.save(backlogContent);
  },

  async restoreFromArchive(backlogContent, archiveContent) {
    await this.save(backlogContent);
    await this._writeFile('archive.md', archiveContent);
    return { ok: true };
  },
};

// ---- Browser Storage Backend (IndexedDB + Storage Persistence API) ----
// Fallback for browsers without File System Access API (Firefox, Safari)
const BrowserStorageBackend = {
  _DB_NAME: 'pb-browser-storage',
  _STORE: 'data',
  _CONTENT_KEY: 'backlog',
  _BACKUPS_KEY: 'backups',
  _MAX_BACKUPS: 10,
  _persistenceRequested: false,
  _persistenceGranted: null,

  async detect() {
    return typeof indexedDB !== 'undefined';
  },

  _openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this._DB_NAME, 1);
      req.onupgradeneeded = e => e.target.result.createObjectStore(this._STORE);
      req.onsuccess = e => resolve(e.target.result);
      req.onerror = () => reject(req.error);
    });
  },

  async _get(key) {
    const db = await this._openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(this._STORE, 'readonly');
      const get = tx.objectStore(this._STORE).get(key);
      get.onsuccess = () => resolve(get.result);
      get.onerror = () => reject(get.error);
    });
  },

  async _set(key, value) {
    const db = await this._openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(this._STORE, 'readwrite');
      tx.objectStore(this._STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  async load() {
    const content = await this._get(this._CONTENT_KEY) || '';
    return { content, checksum: '' };
  },

  async save(content) {
    // Request persistence on first save (triggered by user action = valid gesture)
    if (!this._persistenceRequested) {
      this._persistenceRequested = true;
      this._requestPersistence();
    }

    try {
      // Create backup before saving
      const oldContent = await this._get(this._CONTENT_KEY);
      if (oldContent) {
        await this._addBackup(oldContent);
      }

      await this._set(this._CONTENT_KEY, content);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  },

  async loadView()  { return (await this._get('view')) ?? null; },
  saveView(content) { return this._set('view', content); },

  async _requestPersistence() {
    if (navigator.storage?.persist) {
      try {
        const alreadyPersisted = await navigator.storage.persisted();
        if (alreadyPersisted) {
          this._persistenceGranted = true;
          return;
        }
        // This will prompt the user in Firefox
        this._persistenceGranted = await navigator.storage.persist();
      } catch {
        this._persistenceGranted = false;
      }
    }
  },

  async _addBackup(content) {
    try {
      const backups = (await this._get(this._BACKUPS_KEY)) || [];
      backups.unshift({
        name: backupName(),
        content,
        timestamp: new Date().toISOString(),
        size: new TextEncoder().encode(content).length,
      });
      // Keep only last N backups
      if (backups.length > this._MAX_BACKUPS) {
        backups.length = this._MAX_BACKUPS;
      }
      await this._set(this._BACKUPS_KEY, backups);
    } catch { /* backup failure is non-fatal */ }
  },

  async listBackups() {
    try {
      const backups = (await this._get(this._BACKUPS_KEY)) || [];
      return backups.map(b => ({
        name: b.name,
        size: b.size,
        timestamp: b.timestamp,
        valid: b.content?.includes('<!-- SECTION: INTEGRITY -->'),
      }));
    } catch {
      return [];
    }
  },

  async readBackup(name) {
    const backup = ((await this._get(this._BACKUPS_KEY)) || []).find(b => b.name === name);
    if (!backup) throw new Error('Backup not found');
    return backup.content;
  },

  async restoreBackup(name) {
    try {
      await this._set(this._CONTENT_KEY, await this.readBackup(name));
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  },

  async getHealthInfo() {
    try {
      const content = await this._get(this._CONTENT_KEY) || '';
      const archiveContent = await this._get('archive') || '';
      const estimate = await navigator.storage?.estimate?.() || {};
      const persisted = await navigator.storage?.persisted?.() || false;
      return {
        masterSize: new TextEncoder().encode(content).length,
        statsSize: 0,
        browserStorage: true,
        persisted,
        quota: estimate.quota,
        usage: estimate.usage,
        archiveExists: !!archiveContent,
        archiveSize: new TextEncoder().encode(archiveContent).length,
      };
    } catch {
      return { masterSize: 0, statsSize: 0, browserStorage: true, persisted: false, archiveExists: false, archiveSize: 0 };
    }
  },

  async loadArchive() {
    const content = await this._get('archive') || '';
    return { content, checksum: '', exists: !!content };
  },

  async saveArchive(backlogContent, archiveContent) {
    try {
      await this._set('archive', archiveContent); // destination first, as in DirectBackend
      await this._set(this._CONTENT_KEY, backlogContent);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  },

  async restoreFromArchive(backlogContent, archiveContent) {
    try {
      await this._set(this._CONTENT_KEY, backlogContent);
      await this._set('archive', archiveContent);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  },
};

// ---- Desktop Backend (Tauri app) ----
// Files are handled in Rust (src-tauri/store). `rev` identifies the exact file content
// a write is based on; the write is refused if the file has changed since.
const TauriBackend = {
  _backlogRev: '',
  _archiveRev: '',

  async detect() {
    return typeof window.__TAURI__?.core?.invoke === 'function';
  },

  async _call(command, args) {
    try { return await window.__TAURI__.core.invoke(command, args); }
    catch (e) { throw Object.assign(new Error(e?.message || String(e)), { code: e?.code }); }
  },

  async tryAutoConnect() {
    return !!(await this._call('current_folder'));
  },

  async connect() {
    if (!(await this._call('choose_folder'))) throw new Error('No folder was selected');
  },

  async load() {
    const file = await this._call('load', { doc: 'backlog' });
    this._backlogRev = file.rev;
    return file;
  },

  async loadArchive() {
    const file = await this._call('load', { doc: 'archive' });
    this._archiveRev = file.rev;
    return file;
  },

  async loadView() {
    const file = await this._call('load', { doc: 'view' });
    return file.exists ? file.content : null;
  },
  saveView(content) { return this._call('save_view', { content }); },

  changed() {
    return this._call('changed', { rev: this._backlogRev });
  },

  _saved({ rev, backup_error }) {
    this._backlogRev = rev;
    return { ok: true, warning: backup_error && `Saved, but the backup failed: ${backup_error}` };
  },

  async save(content) {
    return this._saved(await this._call('save', { content, expected: this._backlogRev }));
  },

  async _move(direction, backlog, archive) {
    const moved = await this._call('move_items', {
      direction, backlog, archive,
      expectedBacklog: this._backlogRev, expectedArchive: this._archiveRev,
    });
    this._archiveRev = moved.archive_rev;
    return this._saved(moved.backlog);
  },
  saveArchive(backlog, archive)        { return this._move('archive', backlog, archive); },
  restoreFromArchive(backlog, archive) { return this._move('restore', backlog, archive); },

  async listBackups() {
    try { return await this._call('list_backups'); } catch { return []; }
  },

  readBackup(name) { return this._call('read_backup', { name }); },

  async restoreBackup(name) {
    return this._saved(await this._call('restore_backup', { name }));
  },

  async getHealthInfo() {
    try { return await this._call('health'); } catch { return {}; }
  },

  // Both resolve to false if the user cancels the save dialog.
  exportFile(name, content) { return this._call('export_file', { name, content }); },
  exportBackup(name)        { return this._call('export_backup', { name }); },

  openExternal(url)  { return this._call('open_external', { url }); },
  buildInfo()        { return this._call('build_info'); },
  finishClose(close) { return this._call('finish_close', { close }); },

  // The window stays open until `save` answers. It resolves to true if it may close.
  onClosing(save) {
    return window.__TAURI__.event.listen('closing', async () => {
      this.finishClose(await save().catch(() => false));
    });
  },

  // `run(method, args, call)` carries out what an agent asks for. Resolves to how agents can connect.
  async onAgentCall(run) {
    await window.__TAURI__.event.listen('agent', async ({ payload: { id, method, args } }) => {
      let result = null, error = null;
      try { result = JSON.stringify(await run(method, JSON.parse(args), id)) ?? null; }
      catch (e) { error = { code: e.code ?? null, message: e.message }; }
      this._call('agent_answer', { id, result, error }).catch(e => console.error(e));
    });
    return this._call('agent_ready');
  },
  setAgentAccess(enabled) { return this._call('set_agent_access', { enabled }); },
  pause(ms) { return this._call('pause', { ms }); },
  // The file or folder that the agent named in this call.
  agentReadFile(id)           { return this._call('agent_read_file', { id }); },
  agentWriteFile(id, content) { return this._call('agent_write_file', { id, content }); },
  agentOpenFolder(id)         { return this._call('agent_open_folder', { id }); },
  // For agents that listen for events.
  agentEvent(name, data)  { return this._call('agent_event', { name, data: JSON.stringify(data) }); },
};

// ---- Storage — detect backend and delegate ----
const Storage = {
  backend: null,
  mode: 'local', // 'desktop' | 'api' | 'direct' | 'browser' | 'local'

  async detect() {
    // First: the app window also answers unknown URLs, which can look like a server.
    if (await TauriBackend.detect()) {
      this.backend = TauriBackend;
      this.mode    = 'desktop';
      return 'desktop';
    }
    if (await ApiBackend.detect()) {
      this.backend = ApiBackend;
      this.mode    = 'api';
      return 'api';
    }
    if (await DirectBackend.detect()) {
      this.backend = DirectBackend;
      this.mode    = 'direct';
      return 'direct';
    }
    if (await BrowserStorageBackend.detect()) {
      this.backend = BrowserStorageBackend;
      this.mode    = 'browser';
      return 'browser';
    }
    this.mode = 'local';
    return 'local';
  },

  // Try to reconnect silently (no user gesture). Returns true if connected.
  // Only backends that need a folder can answer false.
  async tryAutoConnect() {
    return this.backend.tryAutoConnect ? this.backend.tryAutoConnect() : true;
  },

  // Let the user pick a folder. Call it from a user-gesture handler (button click).
  connect(open = () => this.backend.connect?.()) {
    return this._exclusive(async () => {
      await open();
      this._seen = this._archiveSeen = null; // nothing from the new folder is loaded yet
      this._viewSeen = null;
      this._viewIds.clear();
    });
  },

  // Text last known to be on disk. null means it was never read successfully,
  // and then writing is refused.
  _seen: null,
  _archiveSeen: null,
  // Whether `_seen` is also what the backend read last. Only then does its cheap
  // `changed()` check answer the right question.
  _seenIsLast: false,
  _queue: Promise.resolve(),

  // Run disk operations one at a time, so a poll never sees a half-finished save.
  _exclusive(fn) {
    const run = this._queue.then(fn);
    this._queue = run.catch(() => {});
    return run;
  },

  // Load and parse backlog.md. Throws if it cannot be read or understood.
  open() {
    return this._exclusive(async () => {
      this._seen = null;
      const content = (await this.backend.load())?.content || '';
      const parsed  = await parseOrThrow(content, 'backlog.md');
      this._seen = content;
      this._seenIsLast = true;
      return parsed;
    });
  },

  openArchive() {
    return this._exclusive(async () => {
      this._archiveSeen = null;
      const content = (await this.backend.loadArchive())?.content || '';
      const parsed  = await parseOrThrow(content, 'archive.md');
      this._archiveSeen = content;
      return parsed;
    });
  },

  // Throws a 'conflict' error if the file changed since it was last read.
  // force keeps the caller's version, after backing up the one on disk.
  save(content, { force = false } = {}) {
    return this._exclusive(async () => {
      const disk = await this._checkBacklog(force);
      if (force && disk && !sameContent(disk, this._seen)) {
        requireOk(await this.backend.save(disk)); // every save also writes a backup
      }
      const result = requireOk(await this.backend.save(content));
      this._seen = content;
      this._seenIsLast = true;
      return result;
    });
  },

  async _checkBacklog(force) {
    if (this._seen === null) throw new Error('backlog.md was not loaded, so saving is off');
    if (this._seenIsLast && this.backend.changed && !(await this.backend.changed())) return this._seen;
    const disk = (await this.backend.load())?.content || '';
    this._seenIsLast = sameContent(disk, this._seen);
    if (!force && !sameContent(disk, this._seen)) throw conflictError('backlog.md');
    return disk;
  },

  async _move(method, backlog, archive) {
    await this._checkBacklog(false);
    if (this._archiveSeen === null) throw new Error('archive.md was not loaded');
    const disk = (await this.backend.loadArchive())?.content || '';
    if (!sameContent(disk, this._archiveSeen)) throw conflictError('archive.md');
    const result = requireOk(await this.backend[method](backlog, archive));
    this._seen = backlog;
    this._seenIsLast = true;
    this._archiveSeen = archive;
    return result;
  },
  saveArchive(backlog, archive)        { return this._exclusive(() => this._move('saveArchive', backlog, archive)); },
  restoreFromArchive(backlog, archive) { return this._exclusive(() => this._move('restoreFromArchive', backlog, archive)); },

  // Report an external change, or null. The caller applies it, then calls accept().
  poll() {
    return this._exclusive(async () => {
      if (this._seen === null) return null;
      if (this._seenIsLast && this.backend.changed && !(await this.backend.changed())) return null;
      const content = (await this.backend.load())?.content || '';
      this._seenIsLast = sameContent(content, this._seen);
      if (!content || this._seenIsLast) return null;
      const parsed = await parseOrThrow(content, 'backlog.md');
      return { parsed, accept: () => { this._seen = content; this._seenIsLast = true; } };
    });
  },

  // ---- view.json: collapsed rows and sorting ----
  // The view as this page and the file last agreed on it. null: the file was not read yet.
  _viewSeen: null,
  // Items this page has had. One of them that is gone was deleted; any other unknown ID in the
  // file can belong to an item that another window has just added.
  _viewIds: new Set(),
  // To remember between starts, together with what the page shows: any difference is not saved yet.
  get viewState() {
    const view = this._viewSeen;
    return view && { sort: view.sort, collapsed: [...view.collapsed] };
  },
  set viewState(view) {
    this._viewSeen = SORTS.includes(view?.sort) && Array.isArray(view.collapsed) ? { sort: view.sort, collapsed: new Set(view.collapsed) } : null;
  },

  // Bring this page and view.json together. Only what changed here is written, on top of what
  // the file holds now, so two windows do not undo each other's changes.
  // `current()` answers { sort, collapsed, ids }: IDs as in the file, `ids` being all in the tree.
  // `apply(change)` gets what others changed, { sort?, expanded: { id: bool } }. It runs before the
  // next sync, which would otherwise take the old state for a change made here.
  syncView(current, apply) {
    return this._exclusive(async () => {
      if (!this.backend?.loadView) return;
      const text = await this.backend.loadView();
      if (text === undefined) return;
      const file = readView(text);
      const { sort, collapsed: list, ids } = current();
      const collapsed = new Set(list.filter(id => ids.has(id) || !this._viewIds.has(id)));
      for (const id of ids) this._viewIds.add(id);
      const here = { sort, collapsed };
      // The first time the file wins. Without one, what this page remembers goes into a new file.
      const seen = this._viewSeen ?? (text ? here : { sort: DEFAULT_SORT, collapsed: new Set() });
      const disk = file ? { sort: SORTS.includes(file.sort) ? file.sort : seen.sort, collapsed: collapsedIn(file) } : seen;

      const merged = { sort: sort !== seen.sort ? sort : disk.sort, collapsed: new Set(disk.collapsed) };
      for (const id of collapsed)      if (!seen.collapsed.has(id)) merged.collapsed.add(id);
      for (const id of seen.collapsed) if (!collapsed.has(id))      merged.collapsed.delete(id);

      const changed = merged.sort !== disk.sort || !sameSet(merged.collapsed, disk.collapsed);
      if (changed) await this.backend.saveView(writeView(file, merged));
      this._viewSeen = merged;

      const expanded = {};
      for (const id of merged.collapsed) if (!collapsed.has(id))        expanded[id] = false;
      for (const id of list)             if (!merged.collapsed.has(id)) expanded[id] = true;
      if (merged.sort !== sort || Object.keys(expanded).length) apply({ ...(merged.sort !== sort && { sort: merged.sort }), expanded });
    });
  },

  async listBackups()       { return this.backend?.listBackups()     ?? []; },
  async readBackup(name)    { return this.backend.readBackup(name); },
  restoreBackup(name) {
    this._seenIsLast = false;
    return this._exclusive(() => this.backend.restoreBackup(name));
  },
  async getHealthInfo()     { return this.backend?.getHealthInfo?.() ?? {}; },

  // Save text as a file of the user's choice. Resolves to false if they cancel.
  async exportFile(name, content, type) {
    if (this.backend?.exportFile) return this.backend.exportFile(name, content);
    const url = URL.createObjectURL(new Blob([content], { type }));
    Object.assign(document.createElement('a'), { href: url, download: name }).click();
    URL.revokeObjectURL(url);
    return true;
  },

  async openExternal(url) {
    if (this.backend?.openExternal) return this.backend.openExternal(url);
    window.open(url, '_blank', 'noopener');
  },
};

// ---- view.json ----
//   { "version": 1, "sort": "priority" | "manual", "collapsed": ["i-...", ...] }
// It only describes how the backlog is shown: losing it loses no data. All else in it is kept.
const SORTS = ['priority', 'manual'], DEFAULT_SORT = 'priority';

// The object in the file, or null if there is none or it cannot be understood.
function readView(text) {
  try {
    const view = JSON.parse((text || '').replace(/^\uFEFF/, ''));
    return view && typeof view === 'object' && !Array.isArray(view) ? view : null;
  } catch { return null; }
}

function collapsedIn(file) {
  return new Set(Array.isArray(file.collapsed) ? file.collapsed.filter(id => typeof id === 'string') : []);
}

// Sorted, one ID per line: a synced or versioned folder then shows small differences.
function writeView(file, { sort, collapsed }) {
  return JSON.stringify({ version: 1, ...file, sort, collapsed: [...collapsed].sort() }, null, 2) + '\n';
}

const sameSet = (a, b) => a.size === b.size && [...a].every(x => b.has(x));

// Compare file text, ignoring line endings and the time in the integrity marker.
function sameContent(a, b) {
  const norm = t => t.replace(/\r\n?/g, '\n').replace(/<!-- saved:[^|]*\|/, '');
  return norm(a) === norm(b);
}

function conflictError(name) {
  return Object.assign(new Error(`${name} was changed by another program`), { code: 'conflict' });
}

function requireOk(result) {
  if (!result || result.ok === false) throw new Error(result?.error || 'Write failed');
  return result;
}

// Refuse text that clearly holds data we failed to read: showing it as an empty
// list would let the next save erase it.
async function parseOrThrow(content, name) {
  const parsed = await Parser.parse(content);
  if (parsed.entries.length === 0) {
    const foreign = !content.includes('<!-- SECTION: ENTRIES -->') &&
      content.split(/\r\n?|\n/).some(l => l.trim() && !/^\uFEFF?#/.test(l));
    if (foreign || parsed.meta?.entryCount > 0) {
      throw new Error(`${name} has content, but no items could be read from it`);
    }
  }
  return parsed;
}

// ---- Export and import ----
const PREVIEW_LENGTH = 100000; // characters

async function exportText({ entries, history, meta }, format) {
  return format === 'json' ? JSON.stringify({ entries, history, meta }, null, 2) : Parser.serialize({ entries, history });
}

async function readImport(text, format, name) {
  let parsed = format === 'json' ? JSON.parse(text) : await Parser.parse(text);
  // Importing replaces the whole backlog, so never do it with nothing.
  if (!Array.isArray(parsed?.entries) || !parsed.entries.length) throw new Error(`no items found in ${name}`);
  // JSON can lack fields or hold wrong ones: take only what a file would keep.
  if (format === 'json') {
    parsed = await Parser.parse(await Parser.serialize({ entries: parsed.entries, history: parsed.history || [] }));
  }
  return { entries: parsed.entries, history: parsed.history };
}

// ---- SyncPoller — detect external file changes (5s interval) ----
const SyncPoller = {
  _timer:   null,
  _onChange: null,
  _isDirty:  null,
  _onTick:   null,

  // onChange(parsed) returns true once the new data is in use. onTick runs after every check.
  start({ onChange, isDirty, onTick = null }) {
    this.stop();
    this._onTick   = onTick;
    this._onChange = onChange;
    this._isDirty  = isDirty;
    this._timer = setInterval(() => this._tick(), 5000);
  },

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  },

  async _tick() {
    await this._check();
    await this._onTick?.();
  },

  async _check() {
    // With unsaved edits there is nothing to reload: the save itself finds the conflict.
    if (this._isDirty()) return;
    try {
      const change = await Storage.poll();
      if (change && await this._onChange(change.parsed)) change.accept();
    } catch { /* unreadable for now, for example mid-sync: try again next time */ }
  },
};

// ---- buildDataFromStorage — assemble the full App data object from parsed content ----
async function buildDataFromStorage(parsed, backups, storageMode, sizeInfo = {}) {
  const { entries, history, meta, checksumOk } = parsed;

  // Assign level field (derived from tree depth, not stored in file)
  function setLevels(items, level) {
    for (const it of items) {
      it.level = level;
      if (it.children?.length) setLevels(it.children, level + 1);
    }
  }
  setLevels(entries, 1);

  // Migrate: ensure progress field is always a number
  const progressDefaults = { done: 100, cancelled: 0, 'in-progress': 50, blocked: 25, postponed: 25, open: 0 };
  walkTree(entries, it => {
    if (typeof it.progress !== 'number') it.progress = progressDefaults[it.status] ?? 0;
    else if (it.status === 'done')       it.progress = 100;
  });

  // Status counts
  const statusMix = { open: 0, 'in-progress': 0, blocked: 0, postponed: 0, done: 0, cancelled: 0 };
  walkTree(entries, it => { statusMix[it.status] = (statusMix[it.status] || 0) + 1; });

  // Most active item by history event count
  const actCounts = new Map();
  for (const h of history) actCounts.set(h.itemId, (actCounts.get(h.itemId) || 0) + 1);
  let topItem = null, topCount = 0;
  walkTree(entries, it => {
    const n = actCounts.get(it.id) || 0;
    if (n > topCount) { topItem = it; topCount = n; }
  });
  const mostActiveProject = topItem?.title || entries[0]?.title || '—';

  // Recent activity (last 7 days)
  const sevenAgo  = new Date(Date.now() - 7 * 86400000).toISOString();
  const recentH   = history.filter(h => h.timestamp >= sevenAgo);
  const createdThisWeek   = recentH.filter(h => h.action === 'item_created').length;
  const completedThisWeek = recentH.filter(h => h.action === 'status_changed' && h.details.includes('→ done')).length;

  const dayNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const completionByDay = dayNames.map(day => ({ day, count: 0 }));
  const createdByDay    = dayNames.map(day => ({ day, count: 0 }));
  for (const h of recentH) {
    const dow = (new Date(h.timestamp).getDay() + 6) % 7; // 0=Mon
    if (h.action === 'status_changed' && h.details.includes('→ done'))  completionByDay[dow].count++;
    if (h.action === 'item_created')                                      createdByDay[dow].count++;
  }

  // Average days spent in-progress: pair "→ in-progress" with next "in-progress →" per item.
  const ipStart = {}; // itemId → start timestamp ms
  const ipDurations = [];
  for (const h of [...history].reverse()) { // chronological order
    if (h.action !== 'status_changed') continue;
    if (h.details.includes('→ in-progress'))     ipStart[h.itemId] = new Date(h.timestamp).getTime();
    else if (h.details.startsWith('in-progress →') && ipStart[h.itemId]) {
      const days = (new Date(h.timestamp).getTime() - ipStart[h.itemId]) / 86400000;
      if (days >= 0 && days < 365) ipDurations.push(days);
      delete ipStart[h.itemId];
    }
  }
  const avgInProgressDays = ipDurations.length > 0
    ? +(ipDurations.reduce((a, b) => a + b, 0) / ipDurations.length).toFixed(1)
    : null;

  const historyOldest = history.length > 0 ? history[history.length - 1].timestamp : null;
  const backupDirSize = backups.reduce((s, b) => s + (b.size || 0), 0);
  const historySize   = new TextEncoder().encode(JSON.stringify(history)).length;
  const modeLabel     = storageMode === 'desktop' ? 'Desktop app'
                      : storageMode === 'api' ? 'API server'
                      : storageMode === 'direct' ? 'Direct (File System API)'
                      : storageMode === 'browser' ? 'Browser storage (IndexedDB)'
                      : 'localStorage only';

  return {
    entries,
    history,
    meta: meta || { saved: null, checksum: '—', entryCount: countAll(entries), historyCount: history.length },
    health: {
      integrityOk:   checksumOk,
      lastSave:      meta?.saved || null,
      lastBackup:    backups[0]?.timestamp || null,
      masterSize:    sizeInfo.masterSize   || 0,
      backupDirSize,
      backupCount:   backups.length,
      statsSize:     sizeInfo.statsSize    || 0,
      historySize,
      historyOldest,
      mode:          modeLabel,
      masterPath:    sizeInfo.masterPath  || (sizeInfo.dirName ? `${sizeInfo.dirName}/backlog.md` : null),
      backupsPath:   sizeInfo.backupsPath || (sizeInfo.dirName ? `${sizeInfo.dirName}/backups/`   : null),
    },
    stats: {
      createdThisWeek,
      completedThisWeek,
      avgInProgressDays,
      mostActiveProject,
      completionByDay,
      createdByDay,
      statusMix,
    },
    backups,
  };
}

Object.assign(window, {
  Parser,
  TauriBackend,
  ApiBackend,
  DirectBackend,
  BrowserStorageBackend,
  Storage,
  SyncPoller,
  buildDataFromStorage, exportText, readImport, PREVIEW_LENGTH });
