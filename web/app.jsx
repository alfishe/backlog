// Main App — top shell, state management, real storage load/save flow.

const { useState: useStateMain, useEffect: useEffectMain, useMemo: useMemoMain, useRef: useRefMain } = React;

const LS_KEY = "personal-backlog-state-v1";

function loadLocalState() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch { return null; }
}

// Only UI state (expanded rows, tweaks) is persisted locally. Collapsed rows and sorting are also
// in view.json next to the backlog, for all apps that open the folder; the file wins.
// Backlog data always lives in backlog.md — never in localStorage.
function saveLocalState(expandedMap, tweaks) {
  try { localStorage.setItem(LS_KEY, JSON.stringify({ expandedMap, tweaks, view: Storage.viewState })); } catch { /* quota / private mode */ }
}

// Every save writes the whole file, so quick changes one after another share a save. The first
// one after a pause is saved soon, the others at most SAVE_EVERY ms after the save before.
const SAVE_SOON = 600, SAVE_EVERY = 3000;

// Empty starting state — used when there is no saved data and no seed data loaded.
function buildEmptyData() {
  const days = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(day => ({ day, count: 0 }));
  return {
    entries: [],
    history: [],
    meta: { saved: null, checksum: '—', entryCount: 0, historyCount: 0 },
    health: {
      integrityOk: true, lastSave: null, lastBackup: null,
      masterSize: 0, backupDirSize: 0, backupCount: 0,
      statsSize: 0, historySize: 0, historyOldest: null,
      mode: 'localStorage only',
    },
    stats: {
      createdThisWeek: 0, completedThisWeek: 0, avgInProgressDays: null,
      mostActiveProject: '—',
      completionByDay: days.map(d => ({ ...d })),
      createdByDay:    days.map(d => ({ ...d })),
      statusMix: { open: 0, 'in-progress': 0, blocked: 0, postponed: 0, done: 0, cancelled: 0 },
    },
    backups: [],
  };
}

const NO_ITEMS = [];

function App() {
  const [data, renderData]          = useStateMain(buildEmptyData);
  const [storageMode, setStorageMode] = useStateMain('local'); // 'api' | 'direct' | 'local'
  const [isLoading, setIsLoading]   = useStateMain(true);
  const [view, setView]             = useStateMain('backlog');
  const [filters, setFilters]       = useStateMain({ statuses: [], priorities: [], tags: [], dueRange: null, scope: 'all', text: '' });
  // One item opened to see only what is in it: { path, filters, expanded }. `path` has the IDs from
  // the top, `filters` are those to return to, `expanded` is like expandedMap, but all is open first.
  const [openedState, setOpenedState] = useStateMain(null);
  const [expandedMap, setExpandedMap] = useStateMain(() => loadLocalState()?.expandedMap ?? {});
  const [savedView] = useStateMain(() => loadLocalState()?.view); // of the last start: this one overwrites it at once
  const [saveState, setSaveState]   = useStateMain({ status: 'idle', lastSaved: data.health?.lastSave || null });
  const [toast, setToast]           = useStateMain(null);
  const [showWarning, setShowWarning] = useStateMain(false);
  const [importExportOpen, setImportExportOpen] = useStateMain(false);
  const [itemDialog, setItemDialog] = useStateMain(null);
  const [confirm, setConfirm]       = useStateMain(null);
  const [needsConnect, setNeedsConnect] = useStateMain(false);
  const [loadError, setLoadError]   = useStateMain(null); // message; saving is off while set
  const [archiveData, setArchiveData] = useStateMain({ entries: [], history: [] });
  const [agentAccess, setAgentAccess] = useStateMain(null); // only in the desktop app
  const [build, setBuild]           = useStateMain(null); // version, commit and time; desktop only
  const [shown, setShown]           = useStateMain(null); // items an agent points at: { ids, at }

  const TWEAK_DEFAULTS = { accent_hue: 35, density: 'comfortable', show_ids: false, paper_texture: true, status_style: 'color', sort_mode: 'priority', theme: 'system', agent_mode: 'visible' };
  const [tweaks, setTweak] = useTweaks({ ...TWEAK_DEFAULTS, ...(loadLocalState()?.tweaks ?? {}) });

  // Refs for async callbacks that need latest state without stale closures.
  const latestData        = useRefMain(data);
  const latestExpandedMap = useRefMain(expandedMap);
  const isDirtyRef        = useRefMain(false);
  const saveTimerRef      = useRefMain(null); // set while a save is due
  const saveRequestRef    = useRefMain({});   // label and options of the last triggerSave
  const saveStartedRef    = useRefMain(-Infinity); // performance.now() when the last save began
  const saveErrorRef      = useRefMain(null); // of the last save
  const viewTimerRef      = useRefMain(null); // set while view.json is due
  const tweaksRef         = useRefMain(tweaks);
  const editSeqRef        = useRefMain(0); // tells whether edits arrived during a save
  const writingRef        = useRefMain(Promise.resolve());
  const searchedAtRef     = useRefMain(0); // when the user last typed in the search field
  const agentAppRef       = useRefMain(null);

  // The ref changes at once, not after rendering: closing the app can save right away.
  const setData = (next) => {
    latestData.current = typeof next === 'function' ? next(latestData.current) : next;
    renderData(latestData.current);
  };

  useEffectMain(() => { latestExpandedMap.current = expandedMap; tweaksRef.current = tweaks; }, [expandedMap, tweaks]);

  useEffectMain(() => {
    document.documentElement.style.setProperty('--accent-hue', tweaks.accent_hue);
    document.documentElement.dataset.density  = tweaks.density;
    document.documentElement.dataset.showIds  = tweaks.show_ids ? 'true' : 'false';
    document.documentElement.dataset.paper    = tweaks.paper_texture ? 'true' : 'false';
  }, [tweaks]);

  useEffectMain(() => {
    const apply = () => {
      const t = tweaks.theme === 'system'
        ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
        : tweaks.theme;
      document.documentElement.dataset.theme = t;
    };
    apply();
    if (tweaks.theme !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [tweaks.theme]);

  // ---- Storage initialisation (runs once on mount) ----
  useEffectMain(() => {
    let cancelled = false;

    async function initStorage() {
      try {
        const mode = await Storage.detect();
        setStorageMode(mode);
        await Storage.backend?.onClosing?.(handleClosing);
        Storage.backend?.buildInfo?.().then(setBuild, e => console.error(e));
        // The app works without agents, too.
        Storage.backend?.onAgentCall?.(createAgent(() => agentAppRef.current))
          .then(setAgentAccess, e => console.error(e));

        if (mode === 'local') { setIsLoading(false); return; }

        if (mode === 'direct' || mode === 'desktop') {
          // Try silent reconnect — works if permission is still active from a previous session.
          const ok = await Storage.tryAutoConnect();
          if (!ok) {
            // Can't connect without a user gesture — show the connect button instead of blocking.
            setIsLoading(false);
            setNeedsConnect(true);
            return;
          }
        }
        // API mode needs no init — server is already running.

        if (cancelled) return;
        // A page closed right after a click did not get to view.json: that click counts now.
        Storage.viewState = savedView;
        await loadBacklog(() => cancelled);
      } catch (e) {
        if (!cancelled) setLoadError(e.message);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }

    initStorage();
    return () => { cancelled = true; SyncPoller.stop(); };
  }, []);

  // For the benchmark: when the page became usable.
  React.useLayoutEffect(() => { if (!isLoading) performance.mark('app-ready'); }, [isLoading]);

  // ---- view.json ----
  // The page as the file describes it. `map` tells which rows are expanded, by the IDs in `entries`.
  const viewOf = (entries, map) => {
    const ids = idsInFile(entries);
    const collapsed = Object.keys(map).filter(id => map[id] === false).map(id => ids.get(id) ?? id);
    return { sort: tweaksRef.current.sort_mode, collapsed, ids: new Set(ids.values()) };
  };
  // Never throws: the backlog works without its view, and the next check tries again.
  const syncView = async () => {
    clearTimeout(viewTimerRef.current);
    viewTimerRef.current = null;
    try {
      await Storage.syncView(() => viewOf(latestData.current.entries, latestExpandedMap.current), showView);
      saveLocalState(latestExpandedMap.current, tweaksRef.current);
    } catch (e) { console.warn('view.json:', e); }
  };
  const showSort = (sort_mode) => {
    tweaksRef.current = { ...tweaksRef.current, sort_mode };
    setTweak({ sort_mode });
  };
  const showView = ({ sort, expanded }) => {
    const now = new Map([...idsInFile(latestData.current.entries)].map(([id, inFile]) => [inFile, id]));
    const change = Object.fromEntries(Object.entries(expanded).map(([id, open]) => [now.get(id) ?? id, open]));
    latestExpandedMap.current = { ...latestExpandedMap.current, ...change };
    setExpandedMap(m => ({ ...m, ...change }));
    if (sort) showSort(sort);
  };
  const renameExpanded = (ids) => {
    const rename = (m) => {
      const next = { ...m };
      const changed = Object.entries(ids).filter(([old, id]) => old !== id && old in m);
      for (const [old] of changed) delete next[old];
      for (const [old, id] of changed) next[id] = m[old];
      return changed.length ? next : m;
    };
    setExpandedMap(rename);
    setOpenedState(o => {
      const id = o && (ids[o.path.at(-1)] ?? o.path.at(-1));
      const parents = o && parentsOf(latestData.current.entries, id);
      return parents ? { ...o, path: [...parents.map(p => p.id), id], expanded: rename(o.expanded) } : o;
    });
  };
  // Data read from the file has the IDs of the file: rows, and the opened item, keep their state.
  const replaceData = (next) => {
    const ids = idsInFile(latestData.current.entries);
    setData(next);
    renameExpanded(Object.fromEntries(ids));
  };
  useEffectMain(() => {
    if (Storage._viewSeen === null) return; // not loaded yet
    clearTimeout(viewTimerRef.current);
    viewTimerRef.current = setTimeout(syncView, 500);
  }, [expandedMap, tweaks.sort_mode, data.entries]);

  // Persist expanded/collapsed row state and tweaks locally. Data itself lives in backlog.md.
  useEffectMain(() => {
    saveLocalState(latestExpandedMap.current, tweaks);
  }, [expandedMap, tweaks]);

  const showToast = (msg, kind = 'ok') => {
    setToast({ msg, kind, t: Date.now() });
    setTimeout(() => setToast(t => (t && Date.now() - t.t >= 2400) ? null : t), 2500);
  };

  // ---- Load backlog.md and start watching it. Throws if it cannot be read. ----
  // No save may run meanwhile: it would write the old data over the file just read.
  const loadBacklog = (isCancelled) => oneAtATime(async () => {
    const show = async (parsed) => {
      const [backups, sizeInfo] = await Promise.all([Storage.listBackups(), Storage.getHealthInfo()]);
      return buildDataFromStorage(parsed, backups, Storage.mode, sizeInfo);
    };

    SyncPoller.stop();
    let parsed;
    try { parsed = await Storage.open(); }
    catch (e) { setLoadError(e.message); throw e; }
    const newData = await show(parsed);
    // Read before the list is shown, so that it does not jump.
    const inFile = idsInFile(latestData.current.entries);
    const known  = idsInFile(parsed.entries);
    let map = Object.fromEntries(Object.entries(latestExpandedMap.current)
      .map(([id, open]) => [inFile.get(id) ?? id, open]).filter(([id]) => known.has(id)));
    let sort;
    await Storage.syncView(() => viewOf(parsed.entries, map), change => { map = { ...map, ...change.expanded }; sort = change.sort; })
      .catch(e => console.warn('view.json:', e));
    if (isCancelled?.()) return;

    cancelSave(); // a pending save would hold the data being replaced
    isDirtyRef.current = false;
    saveErrorRef.current = null;
    saveRequestRef.current = {};
    replaceData(newData);
    latestExpandedMap.current = map;
    setExpandedMap(map);
    if (sort) showSort(sort);
    setLoadError(null);
    setNeedsConnect(false);
    setSaveState({ status: 'idle', lastSaved: newData.health.lastSave });
    setShowWarning(!parsed.checksumOk && !!parsed.meta);

    SyncPoller.start({
      isDirty: () => isDirtyRef.current,
      onChange: async (fresh) => {
        const next = await show(fresh);
        if (isDirtyRef.current) return false; // edited meanwhile: the save will report the conflict
        replaceData(next);
        showToast('Reloaded from disk');
        return true;
      },
      onTick: syncView,
    });
  });

  const reload = async () => {
    setIsLoading(true); // hides the old data: an edit made there now would be lost
    try { await loadBacklog(); }
    catch (e) { setLoadError(e.message); throw e; }
    finally { setIsLoading(false); }
  };
  const handleRetryLoad = () => reload().catch(() => {}); // the page shows the error

  // Throws if the folder cannot be opened, or if its backlog cannot be loaded.
  const openFolder = async (open) => {
    await Storage.connect(open);
    setNeedsConnect(false);
    setArchiveData({ entries: [], history: [] });
    try { await reload(); }
    catch (e) { throw Object.assign(e, { opened: true }); }
    if (view === 'admin') loadArchive();
  };

  // ---- Connect to backlog.md (user-triggered, called from the connect banner) ----
  const handleConnect = async () => {
    if (isDirtyRef.current && !loadError) {
      showToast('Wait until your changes are saved', 'warn');
      return;
    }
    try { await openFolder(); }
    catch (e) { if (!e.opened) showToast('Connect failed: ' + e.message, 'err'); }
  };

  // ---- Real async save ----
  const triggerSave = (label, options) => {
    isDirtyRef.current = true;
    editSeqRef.current++;
    // A save that may replace the file on disk stays one, also if more edits come before it.
    saveRequestRef.current = { label, force: options?.force || saveRequestRef.current.force };
    setSaveState(prev => ({ ...prev, status: 'saving' }));
    if (options?.now) { saveNow(); return; } // without a timer: those sleep in a hidden window
    if (saveTimerRef.current) return;
    const wait = Math.max(SAVE_SOON, saveStartedRef.current + SAVE_EVERY - performance.now());
    saveTimerRef.current = setTimeout(saveNow, wait);
  };

  const cancelSave = () => {
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
  };

  // Loads, saves and archive moves run one at a time, so that none writes outdated data.
  const oneAtATime = (fn) => {
    const run = writingRef.current.then(fn);
    writingRef.current = run.catch(() => {}); // the caller handles errors
    return run;
  };

  // Save the unsaved edits, if any, without waiting for the timer.
  // Resolves to the error if that fails; the user has been told about it.
  const saveNow = () => oneAtATime(async () => {
    cancelSave();
    if (!isDirtyRef.current) return null;
    const seq = editSeqRef.current;
    const { label, force = false } = saveRequestRef.current;
    saveRequestRef.current = { label };
    saveStartedRef.current = performance.now();
    const d = latestData.current;
    let warning;
    try {
      if (Storage.mode !== 'local') {
        const content = await Parser.serialize({ entries: d.entries, history: d.history });
        ({ warning } = await Storage.save(content, { force }));
      }
      saveErrorRef.current = null;
      if (seq !== editSeqRef.current) return null; // edited while saving: the next save is already due
      isDirtyRef.current = false;
      const now = new Date().toISOString();
      setSaveState({ status: 'saved', lastSaved: now });
      setData(prev => ({
        ...prev,
        health: { ...prev.health, lastSave: now },
        meta:   { ...prev.meta,   saved: now },
      }));
      if (warning) showToast(warning, 'warn');
      else if (label) showToast(label);
      return null;
    } catch (e) {
      saveErrorRef.current = e;
      setSaveState(prev => ({ ...prev, status: 'error' }));
      if (e.code === 'conflict') askConflict();
      else showToast('Save failed: ' + e.message, 'err');
      return e;
    }
  });

  // Resolves to the error, or to null if everything is saved.
  const saveAll = async () => {
    await writingRef.current;
    let error = null;
    while (isDirtyRef.current && !error) error = await saveNow();
    return error;
  };

  // For agents, after a change: like saveAll, but if the last save has only just begun, leave this
  // one to the timer and do not wait. Not in a hidden window, where the timer may sleep, and not
  // after an error, so that the agent gets to know about it.
  const saveOrLater = async () => {
    const later = saveTimerRef.current && !document.hidden && !saveErrorRef.current
      && performance.now() - saveStartedRef.current < SAVE_EVERY;
    return later ? null : saveAll();
  };

  // The desktop window is about to close. Resolves to true if nothing would be lost.
  const handleClosing = async () => {
    const error = await saveAll();
    if (viewTimerRef.current) await syncView();
    if (error && error.code !== 'conflict') {
      setConfirm({
        title:   'Your last changes are not saved',
        message: error.message,
        danger:  true,
        confirmLabel: 'Close without saving',
        onConfirm: () => Storage.backend.finishClose(true),
      });
    }
    return !error;
  };

  // Leaving the window is a good moment to save: some ways of quitting cannot be held.
  useEffectMain(() => {
    const save = () => {
      if (saveTimerRef.current) saveNow();
      if (viewTimerRef.current) syncView();
    };
    const onHide = () => { if (document.visibilityState === 'hidden') save(); };
    const onUnload = (e) => {
      if (!isDirtyRef.current || Storage.mode === 'desktop') return; // held by handleClosing there
      save();
      e.preventDefault(); // the browser asks the user to stay
    };
    window.addEventListener('blur', save);
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('blur', save);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('beforeunload', onUnload);
    };
  }, []);

  // Links in item text never replace the app. In the editor a plain click only places
  // the cursor, so there a link needs Ctrl or Cmd.
  useEffectMain(() => {
    const onClick = (e) => {
      const link = e.target.closest?.('a[href]');
      if (!link || e.button === 2) return;
      e.preventDefault();
      if (link.isContentEditable && !e.ctrlKey && !e.metaKey) return;
      const url = externalUrl(link.getAttribute('href'));
      if (!url) showToast('This link cannot be opened', 'warn');
      else Storage.openExternal(url).catch(err => showToast('Link not opened: ' + err.message, 'err'));
    };
    document.addEventListener('click', onClick);
    document.addEventListener('auxclick', onClick);
    return () => {
      document.removeEventListener('click', onClick);
      document.removeEventListener('auxclick', onClick);
    };
  }, []);

  // The file changed on disk while there are unsaved edits: the user picks a version.
  // On screen at once: an agent's next call can already be the answer.
  const askConflict = () => ReactDOM.flushSync(() => setConfirm({
    conflict: true,
    title:   'backlog.md changed on disk',
    message: 'Another program changed the file, and you have unsaved edits here. Which version do you want to keep?',
    detail:  <span className="muted">If you keep yours, the version on disk is saved to backups first.</span>,
    alternative: { label: 'Load from disk', onClick: () => { setConfirm(null); handleRetryLoad(); } },
    confirmLabel: 'Keep mine',
    onConfirm: keepMine,
  }));
  const keepMine = () => { setConfirm(null); triggerSave('Saved', { force: true, now: true }); };

  // Change the tree, add rows to the history (oldest first), and save.
  // `change` gets the entries and returns the new ones; the same ones mean no change.
  const edit = (change, log, label) => {
    const d = latestData.current;
    const entries = change(d.entries);
    if (entries === d.entries) return;
    const timestamp = new Date().toISOString();
    const rows = log.map(row => ({ timestamp, ...row })).reverse();
    setData({ ...d, entries, history: [...rows, ...d.history] });
    triggerSave(label);
  };
  const findLatest = (id) => findItem(latestData.current.entries, id);

  const recentTags = useMemoMain(() => {
    const counts = {};
    walkTree(data.entries, it => (it.tags || []).forEach(t => counts[t] = (counts[t] || 0) + 1));
    return Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([t]) => t);
  }, [data.entries]);

  // ---- Mutations ----
  const onMutate = {
    setStatus: (id, status) => {
      const it = findLatest(id);
      if (!it || it.status === status) return;
      const next = { ...it, status };
      if (status !== 'blocked') next.reason = null;
      if (status === 'done')                                       next.progress = 100;
      else if (it.status === 'done' && (it.progress ?? 0) >= 100)  next.progress = 75;
      edit(items => editItem(items, id, () => next),
        [{ itemId: id, action: 'status_changed', details: `${it.status} → ${status}` }]);
    },

    setPriority: (id, priority) => {
      const it = findLatest(id);
      if (!it || it.priority === priority) return;
      edit(items => editItem(items, id, () => ({ ...it, priority })),
        [{ itemId: id, action: 'priority_changed', details: `${it.priority} → ${priority}` }]);
    },

    move: (id, dir) => edit(items => moveItem(items, id, dir, {
        byPriority: tweaks.sort_mode === 'priority', matches: matchItems(items, shownFilters) }),
      [{ itemId: id, action: 'item_reordered', details: `moved ${dir < 0 ? 'up' : 'down'}` }]),

    drop: (id, targetId, zone, open) => {
      const target = findLatest(targetId);
      if (!target) return;
      const to = dropPlace(target, zone, open);
      if (to.before === id) return; // it is there already
      const all = latestData.current.entries;
      let place;
      try { place = placeItem(all, id, to); }
      catch (e) { showToast(`Not moved: ${e.message}`, 'warn'); return; }
      const { entries, moved, ids } = place;
      const parent = parentsOf(entries, moved.id).at(-1);
      const nested = parent?.id !== parentsOf(all, id).at(-1)?.id;
      edit(() => entries, [{ itemId: moved.id, action: nested ? 'item_moved' : 'item_reordered', details: `dropped ${zone} ${targetId}` }],
        nested ? (parent ? `Moved into ${parent.title}` : 'Moved to the top level') : 'Reordered');
      renameExpanded(ids);
    },

    addNote: (id, text) => edit(items => editItem(items, id, it => ({ ...it, notes: withNote(it.notes, text) })),
      [{ itemId: id, action: 'note_added', details: 'on the page of the item' }], 'Note added'),

    addChild: (parentId) => setItemDialog({ mode: 'add-child', parentId, initial: null }),
    addRoot:  ()         => setItemDialog({ mode: 'add',       parentId: null, initial: null }),

    editItem: (id) => {
      const it = findItem(data.entries, id);
      if (!it) return;
      setItemDialog({ mode: 'edit', itemId: id, initial: it });
    },

    deleteItem: (id) => {
      const it = findItem(data.entries, id);
      if (!it) return;
      const childCount = (() => { let n = 0; walkTree([it], () => n++); return n - 1; })();
      setConfirm({
        title: 'Delete this item?',
        message: <>Delete <strong>{it.title}</strong>{childCount > 0 ? ` and ${childCount} sub-item${childCount > 1 ? 's' : ''}` : ''}?</>,
        detail: <span className="muted">This will be recorded in the history log.</span>,
        confirmLabel: 'Delete',
        danger: true,
        onConfirm: () => {
          edit(items => removeItem(items, id),
            [{ itemId: id, action: 'item_deleted', details: `final: ${it.status}` }], 'Deleted');
          setConfirm(null);
        },
      });
    },
  };

  const submitItemDialog = (vals) => {
    if (itemDialog.mode === 'edit') {
      const id = itemDialog.itemId;
      const it = findLatest(id);
      const log = [];
      if (it && it.status !== vals.status)     log.push({ itemId: id, action: 'status_changed',   details: `${it.status} → ${vals.status}` });
      if (it && it.priority !== vals.priority) log.push({ itemId: id, action: 'priority_changed', details: `${it.priority} → ${vals.priority}` });
      if (it && vals.notes.some(n => !it.notes?.some(o => o.at === n.at))) log.push({ itemId: id, action: 'note_added', details: 'in the dialog' });
      edit(items => editItem(items, id, old => ({ ...old, ...vals })), log, 'Saved');
    } else {
      const parentId = itemDialog.mode === 'add-child' ? itemDialog.parentId : null;
      const parent   = parentId && findLatest(parentId);
      const siblings = parent ? parent.children || [] : latestData.current.entries;
      const node = {
        ...vals, id: newItemId(siblings, vals.title, parent?.id),
        level: parent ? (parent.level || 1) + 1 : 1, children: [], collapsed: false,
      };
      // The parent can be gone if the file was reloaded meanwhile: then add to the top level.
      edit(items => parent
        ? editItem(items, parentId, old => ({ ...old, children: [...siblings, node] }))
        : [...items, node],
        [{ itemId: node.id, action: 'item_created', details: vals.title }], 'Added');
      if (parent) changeExpanded({ [parentId]: true });
    }
    setItemDialog(null);
  };

  // Mark items for a moment, and scroll to the first.
  const mark = (ids) => {
    const at = Date.now();
    setShown({ ids, at });
    setTimeout(() => setShown(s => s?.at === at ? null : s), 2500);
  };

  // ---- One item opened ----
  const opened  = useMemoMain(() => openedItem(data.entries, openedState?.path), [data.entries, openedState?.path]);
  const entries = opened ? opened.item.children || NO_ITEMS : data.entries; // what the page is about
  // Edits made here go to the map that is in use.
  const changeExpanded = (change) => opened
    ? setOpenedState(o => o && { ...o, expanded: { ...o.expanded, ...change } })
    : setExpandedMap(m => ({ ...m, ...change }));
  const setExpanded = (id, val) => changeExpanded({ [id]: val });

  // Show one item with everything in it, or the whole backlog with null. Filters would hide a
  // part of it, so they start empty, and come back on the way out.
  const openItem = (id) => {
    const all = latestData.current.entries;
    const parents = id ? parentsOf(all, id) : null;
    const from = openedState?.path || [];
    setView('backlog');
    if (!parents) {
      if (openedState) setFilters(openedState.filters);
      setOpenedState(null);
      setExpandedMap(m => ({ ...m, ...Object.fromEntries(from.slice(0, -1).map(p => [p, true])) }));
    } else {
      setOpenedState(o => ({ path: [...parents.map(p => p.id), id], filters: o ? o.filters : filters, expanded: o ? o.expanded : {} }));
      setFilters(NO_FILTERS);
    }
    document.querySelector('.content-scroll')?.scrollTo(0, 0);
    // On the way up, go on at the item that was open.
    if (from.length && (!id || from.slice(0, -1).includes(id))) mark([from.at(-1)]);
  };
  const openParent = () => openItem(opened?.parents.at(-1)?.id ?? null);
  // The item was deleted, archived or renamed on disk: go on with what is still there.
  useEffectMain(() => {
    if (!openedState || isLoading) return;
    const id = opened?.item.id;
    if (id !== openedState.path.at(-1)) openItem(id ?? null);
  }, [opened, isLoading]);
  // New items belong into what is on screen, as long as there is a level left for them.
  const canAdd = !opened || opened.parents.length + 1 < MAX_LEVELS;
  const addHere = () => { if (canAdd) opened ? onMutate.addChild(opened.item.id) : onMutate.addRoot(); };

  const tagsList = useMemoMain(() => allTags(entries),          [entries]);
  const counts   = useMemoMain(() => countByStatus(entries),    [entries]);

  // Typing stays quick in a large backlog: the list may follow a moment later.
  // Not when another item was opened: the old filters would hide the new list for a moment.
  const page     = useMemoMain(() => ({ filters, path: openedState?.path }), [filters, openedState?.path]);
  const deferred = React.useDeferredValue(page);
  const shownFilters = deferred.path === page.path ? deferred.filters : filters;
  const query   = shownFilters.text?.trim() || '';
  const topOnly = shownFilters.scope === 'top';
  const matches = useMemoMain(() => matchItems(entries, shownFilters), [entries, shownFilters]);
  const openMap = opened ? openedState.expanded : expandedMap;
  const level   = opened ? opened.parents.length + 2 : 1;
  const rows    = useMemoMain(() => flattenRows(entries, {
    matches, topOnly, expandedMap: openMap, searching: !!query, byPriority: tweaks.sort_mode === 'priority', level, open: !!opened,
  }), [entries, matches, topOnly, openMap, query, tweaks.sort_mode, level]);

  const allCount      = useMemoMain(() => countAll(data.entries), [data.entries]);
  const totalCount    = useMemoMain(() => countAll(entries), [entries]);
  const filteredCount = topOnly ? rows.length : matches ? matches.size : totalCount;
  const archiveMatchCount = useMemoMain(() => {
    if (!query || opened) return 0;
    const q = query.toLowerCase();
    let count = 0;
    walkTree(archiveData.entries, (item) => { if (searchText(item).includes(q)) count++; });
    return count;
  }, [query, !opened, archiveData.entries]);

  // ---- Keyboard shortcuts ----
  const shortcutsRef = useRefMain();
  shortcutsRef.current = { addHere, openParent: opened && view === 'backlog' ? openParent : null };
  useEffectMain(() => {
    const onKey = (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable) return;
      if (document.querySelector('[role=dialog]')) return;
      if (e.key === '/') { e.preventDefault(); document.querySelector('.search-input')?.focus(); }
      if (e.key === 'g') setView('backlog');
      if (e.key === 'a') setView('admin');
      if (e.key === 'n') { e.preventDefault(); shortcutsRef.current.addHere(); } // or the new field gets the n
      if (e.key === 'Escape') shortcutsRef.current.openParent?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ---- Restore from backup ----
  const restoreBackup = async (name) => {
    cancelSave();
    const result = await Storage.restoreBackup(name);
    if (!result.ok) throw new Error(result.error || 'Restore failed');
    await loadBacklog();
  };

  const handleRestore = (b) => {
    setConfirm({
      title:    'Restore this backup?',
      danger:   false,
      message:  <>Overwrite <code className="mono">backlog.md</code> with the contents of this backup.</>,
      detail: (
        <>
          <div className="mono small">{b.name}</div>
          {!b.valid && (
            <div className="restore-warn">
              <Icon name="warn" size={14}/>
              <div>
                <div className="restore-warn-title">Checksum mismatch on this backup</div>
                <div className="restore-warn-body">The file may be partially written or edited externally.</div>
              </div>
            </div>
          )}
        </>
      ),
      confirmLabel: 'Restore',
      onConfirm: async () => {
        setConfirm(null);
        try {
          if (Storage.mode !== 'local') {
            await restoreBackup(b.name);
          }
          showToast(`Restored from ${b.name.slice(0, 28)}…`);
        } catch (e) {
          showToast('Restore failed: ' + e.message, 'err');
        }
      },
    });
  };

  const compactHistory = () => {
    setData(d => ({ ...d, history: d.history.slice(0, 200) }));
    triggerSave('History compacted');
  };

  // ---- Import entries from parsed content ----
  const handleImport = ({ entries, history }) => {
    assignIds(entries); // a JSON export can hold IDs from another session
    if (history?.length) setData(d => ({ ...d, history: [...history, ...d.history] }));
    edit(() => entries, [{ itemId: 'system', action: 'imported', details: `${entries.length} top-level entries` }], 'Imported');
    setImportExportOpen(false);
  };

  // ---- Archive functions ----
  const readArchive = async () => {
    const { entries, history } = await Storage.openArchive();
    setArchiveData({ entries, history });
    return entries;
  };

  const loadArchive = async () => {
    if (Storage.mode === 'local') return;
    try {
      await readArchive();
    } catch (e) {
      showToast('Archive not loaded: ' + e.message, 'err');
    }
  };

  // Saves add backups, and their list is only needed there.
  const refreshBackups = async () => {
    const backups = await Storage.listBackups();
    setData(d => ({ ...d, backups, health: {
      ...d.health, lastBackup: backups[0]?.timestamp || null, backupCount: backups.length,
      backupDirSize: backups.reduce((sum, b) => sum + (b.size || 0), 0),
    } }));
  };

  useEffectMain(() => {
    if (view !== 'admin') return;
    loadArchive();
    if (Storage.mode !== 'local') refreshBackups().catch(e => console.error(e));
  }, [view]);

  // Archive or restore. Both files are read again first, so that nothing is written
  // over a file that could not be read or that changed on disk.
  // Resolves to the plan, or to null if there was nothing to move. Throws after telling the user.
  const moveItems = (makePlan, write, action, details) => oneAtATime(async () => {
    cancelSave(); // this write includes any pending edits
    const seq = editSeqRef.current;
    try {
      const archived = await Storage.openArchive();
      const current  = latestData.current;
      const plan     = makePlan(current.entries, archived.entries);
      const items    = plan.moved || plan.restored;
      if (items.length) {
        const timestamp = new Date().toISOString();
        const rows    = items.map(it => ({ timestamp, itemId: it.id, action, details }));
        const history = [...rows.reverse(), ...current.history];
        const backlog = await Parser.serialize({ entries: plan.entries, history });
        const archive = await Parser.serialize({ entries: plan.archive, history: archived.history });
        await write(backlog, archive);
        // Read back what was written, so that IDs match the files.
        const [b, a] = [await Parser.parse(backlog), await Parser.parse(archive)];
        const edited = seq !== editSeqRef.current;
        // Edits made meanwhile are not in that file: move the items in the edited tree, too.
        setData(d => edited
          ? { ...d, entries: makePlan(d.entries, archived.entries).entries,
              history: [...d.history.slice(0, d.history.length - current.history.length), ...history] }
          : { ...d, entries: b.entries, history });
        setArchiveData({ entries: a.entries, history: a.history });
        saveErrorRef.current = null;
        if (!edited) {
          isDirtyRef.current = false;
          setSaveState({ status: 'saved', lastSaved: timestamp });
        }
        return { ...plan, archive: a.entries };
      }
    } catch (e) {
      if (e.code === 'conflict' && isDirtyRef.current) askConflict();
      else {
        showToast('Archive action failed: ' + e.message, 'err');
        if (isDirtyRef.current) triggerSave();
      }
      throw e;
    }
    if (isDirtyRef.current) triggerSave();
    return null;
  });

  const plural = (n) => `${n} item${n > 1 ? 's' : ''}`;

  const archiveItems = async (ids) => {
    const today = new Date().toISOString().slice(0, 10);
    const plan = await moveItems(
      (entries, archive) => planArchive(entries, archive, ids, today),
      (b, a) => Storage.saveArchive(b, a), 'item_archived', 'moved to archive.md');
    if (plan) showToast(`Archived ${plural(plan.moved.length)}`);
    return plan;
  };

  const restoreItems = async (ids) => {
    const plan = await moveItems(
      (entries, archive) => planRestore(entries, archive, ids),
      (b, a) => Storage.restoreFromArchive(b, a), 'item_restored', 'restored from archive');
    if (!plan) return null;
    const n = plan.orphans.length;
    showToast(`Restored ${plural(plan.restored.length)}` + (n ? ` (${n} to root - parent not found)` : ''));
    return plan;
  };

  // The user has already been told about an error.
  const handleArchiveItems = (ids) => archiveItems(ids).catch(() => null);
  const handleRestoreItems = (ids) => restoreItems(ids).catch(() => null);

  // ---- What agents can use, see agent.jsx ----
  // Their next step looks at the screen, so these render at once.
  const showItems = (ids, { always = false } = {}) => {
    const entries = latestData.current.entries;
    const open = {};
    for (const id of ids) for (const parent of parentsOf(entries, id) || []) open[parent.id] = true;
    // An opened item stays open if it contains the first one.
    const inside = openedState && (parentsOf(entries, ids[0]) || []).some(p => p.id === openedState.path.at(-1));
    ReactDOM.flushSync(() => {
      setView('backlog');
      if (openedState && !inside) openItem(null);
      if (always) setFilters(f => isListed(inside ? findItem(entries, openedState.path.at(-1)).children : entries, f, ids[0]) ? f : NO_FILTERS);
      if (inside) setOpenedState(o => ({ ...o, expanded: { ...o.expanded, ...open } }));
      else setExpandedMap(m => ({ ...m, ...open }));
      mark(ids);
    });
  };
  const isListed = (entries, filters, id) => {
    if (filters.scope === 'top') return entries.some(it => it.id === id);
    const matches = matchItems(entries, filters);
    return !matches || matches.has(findItem(entries, id));
  };

  // Both resolve to false if the user stops the agent.
  const playDialog = async (dialog, patch) => {
    const finished = await new Promise(done =>
      ReactDOM.flushSync(() => setItemDialog({ ...dialog, play: { patch, done } })));
    ReactDOM.flushSync(() => setItemDialog(null));
    return finished;
  };
  const playQuestion = async (question) => {
    const finished = await new Promise(done => {
      ReactDOM.flushSync(() => setConfirm({
        eyebrow: 'An agent is working',
        ...question,
        onCancel:  () => done(false),
        onConfirm: () => done(true),
      }));
      pause(1500).then(() => done(true));
    });
    ReactDOM.flushSync(() => setConfirm(null));
    return finished;
  };

  agentAppRef.current = {
    data: () => latestData.current, dirty: () => isDirtyRef.current,
    view, filters, rows, opened, tweaks, saveState, build, settled: shownFilters === filters && !isLoading,
    open: {
      dialog:   itemDialog && { mode: itemDialog.mode, itemId: itemDialog.itemId || itemDialog.parentId },
      question: !!confirm || importExportOpen,
      conflict: !!confirm?.conflict,
    },
    notReady: () => isLoading ? 'the backlog is being loaded; try again in a second'
      : needsConnect ? 'no backlog is open: the user can choose a folder in the app, or use app.set_folder'
      : loadError ? `the backlog could not be loaded: ${loadError}. data.resolve {"keep":"disk"} tries again` : null,
    hasData: !needsConnect && !loadError,
    openFolder, keepMine, compactHistory, import: handleImport,
    loadFromDisk: () => { setConfirm(null); return reload(); },
    forceSave: () => triggerSave('Saved by an agent'),
    typing: () => Date.now() - searchedAtRef.current < 3000,
    edit, saveAll, saveOrLater, show: showItems, playDialog, playQuestion,
    renameExpanded,
    loadArchive: readArchive, archive: archiveItems, restore: restoreItems,
    listBackups: () => Storage.listBackups(), restoreBackup,
    set: ({ page, settings, filters, expanded, open }) => ReactDOM.flushSync(() => {
      if (open !== undefined) openItem(open || null);
      if (page)    setView(page);
      if (Object.keys(settings).length) setTweak(settings);
      if (filters) setFilters(f => ({ ...f, ...filters }));
      if (!Object.keys(expanded).length) return;
      if (open || (open === undefined && openedState)) setOpenedState(o => o && { ...o, expanded: { ...o.expanded, ...expanded } });
      else setExpandedMap(m => ({ ...m, ...expanded }));
    }),
  };
  useEffectMain(() => {
    if (agentAccess?.url) Storage.backend.agentEvent('backlog.changed', { items: allCount }).catch(e => console.error(e));
  }, [data.entries]);

  const saveLabel  = saveState.status === 'saving' ? 'Saving…'
                   : saveState.status === 'error'  ? 'Save failed'
                   : `Saved · ${fmtTimestamp(saveState.lastSaved)}`;
  const hasFilters = filters.text || filters.statuses?.length || filters.priorities?.length || filters.tags?.length || filters.dueRange;

  if (isLoading) {
    return (
      <div className="app" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh' }}>
        <div style={{ textAlign: 'center', color: 'var(--ink-3)' }}>
          <div style={{ fontSize: 22, marginBottom: 8 }}>Loading…</div>
          <div style={{ fontSize: 13 }}>Connecting to storage</div>
        </div>
      </div>
    );
  }

  return (
    <div className="app">
      <StatusStyleContext.Provider value={tweaks.status_style}>
      <Header
        view={view} setView={setView}
        saveState={saveState} saveLabel={saveLabel}
        storageMode={storageMode}
        searchValue={filters.text}
        onSearch={(v) => { searchedAtRef.current = Date.now(); setFilters({ ...filters, text: v }); }}
        onForceSave={() => triggerSave('Saved manually', { now: true })}
        onOpenImportExport={() => setImportExportOpen(true)}
        theme={tweaks.theme}
        onSetTheme={(t) => setTweak('theme', t)}
      />

      {storageMode === 'local' && (
        <div className="banner warn" style={{gap:8}}>
          <Icon name="warn" size={14}/>
          <span>
            This browser can't access local files directly — <strong>changes won't be saved.</strong>{' '}
            Open in Chrome or Edge to save without a server, or run{' '}
            <code className="mono">python3 server/server.py</code> for any browser.
          </span>
        </div>
      )}

      {storageMode === 'browser' && (
        <div className="banner info" style={{gap:8}}>
          <Icon name="folder" size={14}/>
          <span>
            Data saved in <strong>browser storage</strong> — persists until you clear site data.{' '}
            Use <em>Import/Export</em> to back up to a file.
          </span>
        </div>
      )}

      {needsConnect && (
        <div className="banner info">
          <Icon name="folder" size={14}/>
          {storageMode === 'desktop'
            ? <span>Choose a folder for <code className="mono">backlog.md</code>. An existing file is opened, otherwise a new one is created.</span>
            : <span>No <code className="mono">backlog.md</code> connected — grant one-time folder access, then reloads are silent.</span>}
          <button className="btn-primary" style={{marginLeft:'auto',flexShrink:0,fontSize:12,padding:'3px 10px'}}
            onClick={handleConnect}>Open folder…</button>
        </div>
      )}

      {loadError && (
        <div className="banner warn" role="alert">
          <Icon name="warn" size={14}/>
          <span><strong>Backlog not loaded, so saving is off.</strong> {loadError}</span>
          <button className="banner-close" onClick={handleRetryLoad}>Retry</button>
          {storageMode === 'desktop' && (
            <button className="banner-close" style={{ marginLeft: 0 }} onClick={handleConnect}>Choose another folder…</button>
          )}
        </div>
      )}

      {showWarning && (
        <div className="banner warn">
          <Icon name="warn" size={14}/>
          File was edited outside the app — checksum mismatch. The next save will rewrite a correct marker.
          <button className="banner-close" onClick={() => setShowWarning(false)}>dismiss</button>
        </div>
      )}

      {view === 'backlog' ? (
        <div className="main">
          <FilterPanel filters={filters} setFilters={setFilters} tagsList={tagsList} counts={counts}/>
          <section className="content">
            <div className="content-sticky">
              <div className="content-head">
                <div>
                  {opened ? <Breadcrumbs opened={opened} onOpen={openItem}/> : <div className="eyebrow">Backlog</div>}
                  <h1 className="content-title">
                    {opened && <span className="opened-title">{opened.item.title}</span>}
                    {opened ? (
                      <small>{hasFilters ? `${filteredCount} of ` : ''}{totalCount} items inside</small>
                    ) : hasFilters ? (
                      <>
                        {filteredCount} of {totalCount} items
                        {archiveMatchCount > 0 && <> · {archiveMatchCount} in archive</>}
                      </>
                    ) : (
                      <>{totalCount} items</>
                    )}
                  </h1>
                </div>
                <div className="content-head-actions">
                  <div className="seg seg-mini" title="Order">
                    <button className={`seg-btn ${tweaks.sort_mode === 'priority' ? 'active' : ''}`}
                      onClick={() => setTweak('sort_mode', 'priority')}>By priority</button>
                    <button className={`seg-btn ${tweaks.sort_mode === 'manual' ? 'active' : ''}`}
                      onClick={() => setTweak('sort_mode', 'manual')}>Manual</button>
                  </div>
                  {opened && (
                    <button aria-label="Edit details of the opened item" className="btn-secondary" onClick={() => onMutate.editItem(opened.item.id)}>
                      <Icon name="edit" size={12}/> Edit
                    </button>
                  )}
                  {canAdd && (
                    <button className="btn-primary" onClick={addHere}>
                      <Icon name="plus" size={12}/> {opened ? 'New sub-item' : 'New item'}
                    </button>
                  )}
                </div>
              </div>

              <ViewChips filters={filters} setFilters={setFilters}/>

              <div className="legend">
                <span className="legend-cap">Status:</span>
                {STATUSES.map(s => (
                  <span key={s.key} className="legend-item">
                    <StatusIcon status={s.key} size={13}/>
                    <span>{s.label}</span>
                  </span>
                ))}
                <span className="legend-sep">·</span>
                <span className="legend-hint">
                  {tweaks.sort_mode === 'manual' ? <>Drag rows or use the arrows to reorder, or drag into another one · </> : <>Auto-sorted by priority · drag/arrows reorder within priority, drag into a row to nest · </>}
                  click a title to open it · <kbd>/</kbd> search · <kbd>n</kbd> new{opened && <> · <kbd>Esc</kbd> back</>}
                </span>
              </div>
            </div>

            <div className="content-scroll">
              {opened && <OpenedItem item={opened.item} statusStyle={tweaks.status_style} onEdit={onMutate.editItem} onAddNote={onMutate.addNote} key={opened.item.id}/>}
              {rows.length === 0 && opened && !hasFilters ? null : rows.length === 0 ? (
                <div className="empty-state">
                  <div className="empty-glyph">∅</div>
                  <div>{hasFilters ? 'No items match these filters.' : 'No items yet. Press n or click "+ New item" to start.'}</div>
                </div>
              ) : (
                <BacklogTree
                  rows={rows}
                  setExpanded={setExpanded}
                  onOpen={openItem}
                  onMutate={onMutate}
                  query={query}
                  statusStyle={tweaks.status_style}
                  shown={shown}
                />
              )}
              {query && !opened && (
                <ArchiveSearchResults
                  query={query}
                  archiveEntries={archiveData.entries}
                  onRestore={handleRestoreItems}
                  onLoadArchive={loadArchive}
                  onView={(item) => setItemDialog({ mode: 'view', initial: item })}
                />
              )}
            </div>
          </section>
        </div>
      ) : (
        <AdminPage
          agents={<AgentCard access={agentAccess} setAccess={setAgentAccess} showToast={showToast}
            mode={tweaks.agent_mode} setMode={m => setTweak('agent_mode', m)}/>}
          data={data}
          history={data.history}
          tweaks={tweaks}
          setTweak={setTweak}
          onClose={() => setView('backlog')}
          onForceSave={() => triggerSave('Force-saved', { now: true })}
          onForceBackup={() => triggerSave('Force-backed up', { now: true })}
          onCompact={compactHistory}
          onRestore={handleRestore}
          onChangeFolder={storageMode === 'desktop' ? handleConnect : null}
          onDownloadBackup={async (name) => {
            if (Storage.mode === 'desktop') {
              try { if (await Storage.backend.exportBackup(name)) showToast('Backup exported'); }
              catch (e) { showToast('Export failed: ' + e.message, 'err'); }
            } else if (Storage.mode === 'api') {
              const a = document.createElement('a');
              a.href     = `/api/backups/${encodeURIComponent(name)}`;
              a.download = name;
              a.click();
            } else {
              showToast(`${name.slice(0, 28)}… — download not available in direct mode`);
            }
          }}
          archiveData={archiveData}
          onArchiveItems={handleArchiveItems}
          onRestoreItems={handleRestoreItems}
          onViewItem={(item) => setItemDialog({ mode: 'view', initial: item })}
        />
      )}

      {build && <StatusBar build={build}/>}

      {itemDialog && <ItemDialog
        key={(itemDialog.play ? 'play-' : '') + (itemDialog.itemId || itemDialog.parentId || itemDialog.mode)}
        open
        mode={itemDialog.mode}
        initial={itemDialog.initial}
        recentTags={recentTags}
        onClose={() => setItemDialog(null)}
        onSubmit={submitItemDialog}
        play={itemDialog.play}
      />}

      <ConfirmDialog
        open={!!confirm}
        eyebrow={confirm?.eyebrow}
        title={confirm?.title}
        message={confirm?.message}
        detail={confirm?.detail}
        confirmLabel={confirm?.confirmLabel}
        danger={confirm?.danger}
        alternative={confirm?.alternative}
        onCancel={() => { confirm.onCancel?.(); setConfirm(null); }}
        onConfirm={confirm?.onConfirm}
      />

      <ImportExportDialog
        open={importExportOpen}
        data={data}
        storageMode={storageMode}
        onClose={() => setImportExportOpen(false)}
        onImport={handleImport}
        showToast={showToast}
      />

      {toast && (
        <div className={`toast ${toast.kind}`}><Icon name={toast.kind === 'ok' ? 'check' : 'warn'} size={12}/> {toast.msg}</div>
      )}

      <TweaksPanel title="Tweaks">
        <TweakSection title="Theme">
          <TweakRadio label="Appearance"
            value={tweaks.theme}
            options={[
              { value: 'light',  label: 'Light'  },
              { value: 'dark',   label: 'Dark'   },
              { value: 'system', label: 'System' },
            ]}
            onChange={v => setTweak('theme', v)}/>
        </TweakSection>
        <TweakSection title="Status icons">
          <TweakRadio label="Style"
            value={tweaks.status_style}
            options={[
              { value: 'flat',  label: 'Flat'  },
              { value: 'ascii', label: 'ASCII' },
              { value: 'color', label: 'Color' },
              { value: 'emoji', label: 'Emoji' },
            ]}
            onChange={v => setTweak('status_style', v)}/>
        </TweakSection>
        <TweakSection title="Order">
          <TweakRadio label="Sort"
            value={tweaks.sort_mode}
            options={[
              { value: 'priority', label: 'By priority' },
              { value: 'manual',   label: 'Manual'      },
            ]}
            onChange={v => setTweak('sort_mode', v)}/>
        </TweakSection>
        <TweakSection title="Accent">
          <TweakSlider label="Hue" value={tweaks.accent_hue} min={0} max={360} step={1}
            onChange={v => setTweak('accent_hue', v)} formatValue={v => `${v}°`}/>
        </TweakSection>
        <TweakSection title="Layout">
          <TweakRadio label="Density"
            value={tweaks.density}
            options={[{ value: 'comfortable', label: 'Comfortable' }, { value: 'compact', label: 'Compact' }]}
            onChange={v => setTweak('density', v)}/>
          <TweakToggle label="Paper texture" checked={tweaks.paper_texture} onChange={v => setTweak('paper_texture', v)}/>
        </TweakSection>
        <TweakSection title="Demo">
          <TweakButton label="Show checksum-mismatch banner"   onClick={() => setShowWarning(true)}/>
          <TweakButton label="Simulate external file change"   onClick={() => showToast('File reloaded from disk')}/>
          {window.SEED_DATA && (
            <TweakButton label="Load sample / test data" onClick={() => {
              const seed = structuredClone(window.SEED_DATA);
              const defaults = { done: 100, cancelled: 0, 'in-progress': 50, blocked: 25, postponed: 25, open: 0 };
              walkTree(seed.entries, it => {
                if (typeof it.progress !== 'number') it.progress = defaults[it.status] ?? 0;
                else if (it.status === 'done') it.progress = 100;
              });
              setData(seed);
              const em = {};
              walkTree(seed.entries, it => { em[it.id] = !it.collapsed; });
              setExpandedMap(em);
              showToast('Sample data loaded');
            }}/>
          )}
        </TweakSection>
      </TweaksPanel>
      </StatusStyleContext.Provider>
    </div>
  );
}

// ----- View chips (saved searches) -----
const VIEW_CHIPS = [
  { key: 'all',     label: 'All',         statuses: [] },
  { key: 'open',    label: 'Open',        statuses: ['open'] },
  { key: 'wip',     label: 'In progress', statuses: ['in-progress'] },
  { key: 'active',  label: 'Active',      statuses: ['open', 'in-progress', 'blocked', 'postponed'], hint: 'everything not done or cancelled' },
  { key: 'blocked', label: 'Blocked',     statuses: ['blocked'] },
  { key: 'closed',  label: 'Closed',      statuses: ['done', 'cancelled'], hint: 'done + cancelled' },
];

function ViewChips({ filters, setFilters }) {
  const cur = filters.statuses || [];
  const same = (a, b) => a.length === b.length && a.every(x => b.includes(x));
  const activeKey = VIEW_CHIPS.find(v => same(v.statuses, cur))?.key;
  return (
    <div className="view-chips" role="tablist" aria-label="Saved views">
      {VIEW_CHIPS.map(v => (
        <button key={v.key}
          role="tab"
          aria-selected={activeKey === v.key}
          className={`view-chip ${activeKey === v.key ? 'active' : ''}`}
          title={v.hint || v.label}
          onClick={() => setFilters({ ...filters, statuses: v.statuses })}>
          {v.label}
        </button>
      ))}
    </div>
  );
}

// ----- Status bar (desktop app) -----
function StatusBar({ build }) {
  const changed = build.commit.endsWith('+');
  return (
    <footer className="status-bar">
      <span>Version {build.version}</span>
      {build.commit && <span title={changed ? 'Built with changes that were not committed' : 'Commit'}>{build.commit}</span>}
      <span>Built {new Date(build.built * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</span>
    </footer>
  );
}

// ----- Header -----
const THEME_CYCLE = { system: 'light', light: 'dark', dark: 'system' };
const THEME_META  = { system: { icon: 'monitor', label: 'System' }, light: { icon: 'sun', label: 'Light' }, dark: { icon: 'moon', label: 'Dark' } };

function Header({ view, setView, saveState, saveLabel, storageMode, searchValue, onSearch, onOpenImportExport, theme, onSetTheme }) {
  const themeMeta = THEME_META[theme] || THEME_META.system;
  const modeIcon = storageMode === 'desktop' ? '🖥️' : storageMode === 'api' ? '⚡' : storageMode === 'direct' ? '📁' : storageMode === 'browser' ? '🌐' : '💾';
  return (
    <header className="header">
      <div className="brand">
        <span className="brand-glyph"><StatusIcon status="in-progress" size={16}/></span>
        <span className="brand-name">backlog</span>
        <span className="brand-sub mono" title={`Storage: ${storageMode}`}>backlog.md {modeIcon}</span>
      </div>

      <nav className="tabs">
        <button className={`tab ${view === 'backlog' ? 'active' : ''}`} onClick={() => setView('backlog')}>
          <Icon name="list" size={13}/> Backlog
        </button>
        <button className={`tab ${view === 'admin' ? 'active' : ''}`} onClick={() => setView('admin')}>
          <Icon name="cog" size={13}/> Admin
        </button>
      </nav>

      <div className="search-wrap">
        <Icon name="search" size={14}/>
        <input className="search-input"
          placeholder="Search titles, tags, reasons…  ( / )"
          value={searchValue}
          onChange={(e) => onSearch(e.target.value)}/>
        {searchValue && <button className="search-clear" onClick={() => onSearch('')}>×</button>}
      </div>

      <div className="header-right">
        <button className="header-btn" onClick={() => onSetTheme(THEME_CYCLE[theme] || 'system')}
          title={`Theme: ${themeMeta.label} — click to switch`} aria-label={`Theme: ${themeMeta.label}`}>
          <Icon name={themeMeta.icon} size={13}/> {themeMeta.label}
        </button>
        <button className="header-btn" onClick={onOpenImportExport} title="Import / Export">
          <Icon name="archive" size={13}/> Import/Export
        </button>
        <div className={`save-indicator ${saveState.status}`}>
          <span className={`save-dot ${saveState.status}`}/>
          <span className="save-label">{saveLabel}</span>
        </div>
      </div>
    </header>
  );
}

// ----- Import / Export dialog -----
function ImportExportDialog({ open, data, storageMode, onClose, onImport, showToast }) {
  const { useState: useStateD, useEffect: useEffectD, useRef: useRefD } = React;
  const [tab, setTab]         = useStateD('md');
  const [copied, setCopied]   = useStateD(false);
  const [mdContent, setMdContent] = useStateD('');
  const fileInputRef = useRefD(null);

  // Async-generate markdown when dialog opens or data changes.
  useEffectD(() => {
    if (!open || !data) return;
    let cancelled = false;
    exportText(data, 'md')
      .then(md => { if (!cancelled) setMdContent(md); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [open, data]);

  const jsonContent = React.useMemo(() => {
    if (!open || !data) return '';
    return JSON.stringify({ entries: data.entries, history: data.history, meta: data.meta }, null, 2);
  }, [open, data]);

  const currentContent = tab === 'md' ? mdContent : jsonContent;
  const filename       = tab === 'md' ? 'backlog.md' : 'backlog_export.json';
  const mimeType       = tab === 'md' ? 'text/markdown' : 'application/json';

  const copyContent = async () => {
    try { await navigator.clipboard.writeText(currentContent); }
    catch {
      const ta = Object.assign(document.createElement('textarea'), {
        value: currentContent, style: 'position:fixed;opacity:0',
      });
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch {}
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  const downloadFile = async () => {
    try { if (await Storage.exportFile(filename, currentContent, mimeType)) showToast(`Exported ${filename}`); }
    catch (e) { showToast('Export failed: ' + e.message, 'err'); }
  };

  const handleFileInput = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    try {
      onImport(await readImport(await file.text(), file.name.endsWith('.json') ? 'json' : 'md', file.name));
    } catch (err) {
      showToast('Import failed: ' + err.message, 'err');
    }
  };

  return (
    <Dialog open={open} onClose={onClose} width={760} labelledBy="dlg-ie-title">
      <DialogHeader id="dlg-ie-title" eyebrow="Backup & sync" title="Import / Export" onClose={onClose}/>
      <div className="dlg-body">
        <div className="ie-tabs">
          <button className={`ie-tab ${tab === 'md'   ? 'active' : ''}`} onClick={() => setTab('md')}>
            Markdown <span className="ie-tab-sub">.md</span>
          </button>
          <button className={`ie-tab ${tab === 'json' ? 'active' : ''}`} onClick={() => setTab('json')}>
            JSON <span className="ie-tab-sub">structured</span>
          </button>
          <button
            className={`ie-copy-btn ${copied ? 'copied' : ''}`}
            onClick={copyContent}
            title={`Copy ${tab === 'md' ? 'Markdown' : 'JSON'} to clipboard`}
            aria-live="polite"
          >
            {copied
              ? <><Icon name="check" size={13}/> <span>Copied</span></>
              : <><Icon name="copy"  size={13}/> <span>Copy</span></>}
          </button>
        </div>
        <pre className="export-pre">{currentContent.slice(0, PREVIEW_LENGTH) || '…generating…'}{currentContent.length > PREVIEW_LENGTH
          && '\n\n… the preview ends here. Copy and Download include everything.'}</pre>
      </div>
      <div className="dlg-foot">
        <div>
          <input ref={fileInputRef} type="file" accept=".md,.json" style={{ display: 'none' }} onChange={handleFileInput}/>
          <button className="btn-secondary" onClick={() => fileInputRef.current?.click()}>
            <Icon name="upload" size={12}/> Import file…
          </button>
        </div>
        <div className="dlg-foot-actions">
          <button className="btn-secondary" onClick={onClose}>Close</button>
          <button className="btn-primary" onClick={downloadFile}>
            <Icon name="download" size={12}/> Download {tab === 'md' ? '.md' : '.json'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

// ----- Archive Search Results -----
function ArchiveSearchResults({ query, archiveEntries, onRestore, onLoadArchive, onView }) {
  const [loading, setLoading] = useStateMain(false);
  const loadedRef = useRefMain(false);

  // Auto-load archive on first render
  useEffectMain(() => {
    if (!loadedRef.current && archiveEntries.length === 0) {
      loadedRef.current = true;
      setLoading(true);
      onLoadArchive().finally(() => setLoading(false));
    }
  }, []);

  // Filter archive entries by query
  const matches = [];
  if (query) {
    const q = query.toLowerCase();
    walkTree(archiveEntries, (item) => { if (searchText(item).includes(q)) matches.push(item); });
  }

  if (loading) {
    return (
      <div className="archive-search-section">
        <div className="archive-search-header">Archive — loading...</div>
      </div>
    );
  }

  if (matches.length === 0) return null;

  return (
    <div className="archive-search-section">
      <div className="archive-search-header">Archive ({matches.length})</div>
      <div className="archive-search-results">
        {matches.slice(0, 10).map(item => (
          <div key={item.id} className="archive-search-item">
            <StatusIcon status={item.status} size={14}/>
            <span className="archive-search-title" onDoubleClick={() => onView(item)}>{item.title}</span>
            {item.archived && <span className="archive-search-date">{item.archived}</span>}
            <button className="btn-secondary btn-xs" onClick={() => onRestore([item.id])}>Restore</button>
          </div>
        ))}
        {matches.length > 10 && (
          <div className="archive-search-more">
            ...and {matches.length - 10} more (see Admin → Archive)
          </div>
        )}
      </div>
    </div>
  );
}

window.App = App;
