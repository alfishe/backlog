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

// Only UI state (expanded rows, tweaks) is persisted locally.
// Backlog data always lives in backlog.md — never in localStorage.
function saveLocalState(expandedMap, tweaks) {
  try { localStorage.setItem(LS_KEY, JSON.stringify({ expandedMap, tweaks })); } catch { /* quota / private mode */ }
}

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

function App() {
  const [data, renderData]          = useStateMain(buildEmptyData);
  const [storageMode, setStorageMode] = useStateMain('local'); // 'api' | 'direct' | 'local'
  const [isLoading, setIsLoading]   = useStateMain(true);
  const [view, setView]             = useStateMain('backlog');
  const [filters, setFilters]       = useStateMain({ statuses: [], priorities: [], tags: [], dueRange: null, scope: 'all', text: '' });
  const [expandedMap, setExpandedMap] = useStateMain(() => loadLocalState()?.expandedMap ?? {});
  const [saveState, setSaveState]   = useStateMain({ status: 'idle', lastSaved: data.health?.lastSave || null });
  const [toast, setToast]           = useStateMain(null);
  const [showWarning, setShowWarning] = useStateMain(false);
  const [importExportOpen, setImportExportOpen] = useStateMain(false);
  const [itemDialog, setItemDialog] = useStateMain(null);
  const [confirm, setConfirm]       = useStateMain(null);
  const [needsConnect, setNeedsConnect] = useStateMain(false);
  const [loadError, setLoadError]   = useStateMain(null); // message; saving is off while set
  const [archiveData, setArchiveData] = useStateMain({ entries: [], history: [] });

  const TWEAK_DEFAULTS = { accent_hue: 35, density: 'comfortable', show_ids: false, paper_texture: true, status_style: 'color', sort_mode: 'priority', theme: 'system' };
  const [tweaks, setTweak] = useTweaks({ ...TWEAK_DEFAULTS, ...(loadLocalState()?.tweaks ?? {}) });

  // Refs for async callbacks that need latest state without stale closures.
  const latestData        = useRefMain(data);
  const latestExpandedMap = useRefMain(expandedMap);
  const isDirtyRef        = useRefMain(false);
  const saveTimerRef      = useRefMain(null); // set while a save is due
  const saveRequestRef    = useRefMain({});   // label and options of the last triggerSave
  const editSeqRef        = useRefMain(0); // tells whether edits arrived during a save
  const writingRef        = useRefMain(Promise.resolve());

  // The ref changes at once, not after rendering: closing the app can save right away.
  const setData = (next) => {
    latestData.current = typeof next === 'function' ? next(latestData.current) : next;
    renderData(latestData.current);
  };

  useEffectMain(() => { latestExpandedMap.current = expandedMap; }, [expandedMap]);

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

  // Persist expanded/collapsed row state and tweaks locally. Data itself lives in backlog.md.
  useEffectMain(() => {
    saveLocalState(latestExpandedMap.current, tweaks);
  }, [expandedMap, tweaks]);

  const showToast = (msg, kind = 'ok') => {
    setToast({ msg, kind, t: Date.now() });
    setTimeout(() => setToast(t => (t && Date.now() - t.t >= 2400) ? null : t), 2500);
  };

  // ---- Load backlog.md and start watching it. Throws if it cannot be read. ----
  const loadBacklog = async (isCancelled) => {
    const show = async (parsed) => {
      const [backups, sizeInfo] = await Promise.all([Storage.listBackups(), Storage.getHealthInfo()]);
      return buildDataFromStorage(parsed, backups, Storage.mode, sizeInfo);
    };

    SyncPoller.stop();
    let parsed;
    try { parsed = await Storage.open(); }
    catch (e) { setLoadError(e.message); throw e; }
    const newData = await show(parsed);
    if (isCancelled?.()) return;

    cancelSave(); // a pending save would hold the data being replaced
    isDirtyRef.current = false;
    setData(newData);
    setLoadError(null);
    setNeedsConnect(false);
    setSaveState({ status: 'idle', lastSaved: newData.health.lastSave });
    setShowWarning(!parsed.checksumOk && !!parsed.meta);
    if (!loadLocalState()?.expandedMap) {
      const em = {};
      walkTree(newData.entries, it => { em[it.id] = !it.collapsed; });
      setExpandedMap(em);
    }

    SyncPoller.start({
      isDirty: () => isDirtyRef.current,
      onChange: async (fresh) => {
        const next = await show(fresh);
        if (isDirtyRef.current) return false; // edited meanwhile: the save will report the conflict
        setData(next);
        showToast('Reloaded from disk');
        return true;
      },
    });
  };

  const handleRetryLoad = async () => {
    try { await loadBacklog(); }
    catch (e) { setLoadError(e.message); }
  };

  // ---- Connect to backlog.md (user-triggered, called from the connect banner) ----
  const handleConnect = async () => {
    if (isDirtyRef.current && !loadError) {
      showToast('Wait until your changes are saved', 'warn');
      return;
    }
    try {
      await Storage.connect();
    } catch (e) {
      showToast('Connect failed: ' + e.message, 'err');
      return;
    }
    setNeedsConnect(false);
    setArchiveData({ entries: [], history: [] });
    await handleRetryLoad();
    if (view === 'admin') loadArchive();
  };

  // ---- Real async save ----
  const triggerSave = (label, options) => {
    isDirtyRef.current = true;
    editSeqRef.current++;
    saveRequestRef.current = { label, options };
    setSaveState(prev => ({ ...prev, status: 'saving' }));
    cancelSave();
    saveTimerRef.current = setTimeout(saveNow, 600);
  };

  const cancelSave = () => {
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
  };

  // Saves and archive moves run one at a time, so that none writes outdated data.
  const oneAtATime = (fn) => (writingRef.current = writingRef.current.then(fn, fn));

  // Save the unsaved edits, if any, without waiting for the timer.
  // Resolves to the error if that fails; the user has been told about it.
  const saveNow = () => oneAtATime(async () => {
    cancelSave();
    if (!isDirtyRef.current) return null;
    const seq = editSeqRef.current;
    const { label, options } = saveRequestRef.current;
    const d = latestData.current;
    let warning;
    try {
      if (Storage.mode !== 'local') {
        const content = await Parser.serialize({ entries: d.entries, history: d.history });
        ({ warning } = await Storage.save(content, options));
      }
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
      setSaveState(prev => ({ ...prev, status: 'error' }));
      if (e.code === 'conflict') askConflict();
      else showToast('Save failed: ' + e.message, 'err');
      return e;
    }
  });

  // The desktop window is about to close. Resolves to true if nothing would be lost.
  const handleClosing = async () => {
    await writingRef.current;
    let error = null;
    while (isDirtyRef.current && !error) error = await saveNow();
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
    const save = () => { if (saveTimerRef.current) saveNow(); };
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
  const askConflict = () => setConfirm({
    title:   'backlog.md changed on disk',
    message: 'Another program changed the file, and you have unsaved edits here. Which version do you want to keep?',
    detail:  <span className="muted">If you keep yours, the version on disk is saved to backups first.</span>,
    alternative: { label: 'Load from disk', onClick: () => { setConfirm(null); handleRetryLoad(); } },
    confirmLabel: 'Keep mine',
    onConfirm: () => { setConfirm(null); triggerSave('Saved', { force: true }); },
  });

  const mutate = (fn) => {
    isDirtyRef.current = true;
    setData(d => { const c = structuredClone(d); fn(c); return c; });
  };

  // ---- Helpers ----
  function findParentList(items, id, parent = null) {
    for (const it of items) {
      if (it.id === id) return { list: items, parent };
      if (it.children?.length) {
        const r = findParentList(it.children, id, it);
        if (r) return r;
      }
    }
    return null;
  }

  const recentTags = useMemoMain(() => {
    const counts = {};
    walkTree(data.entries, it => (it.tags || []).forEach(t => counts[t] = (counts[t] || 0) + 1));
    return Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([t]) => t);
  }, [data]);

  // ---- Mutations ----
  const onMutate = {
    setStatus: (id, status) => {
      mutate(d => {
        const it = findItem(d.entries, id);
        if (!it || it.status === status) return;
        d.history.unshift({ timestamp: new Date().toISOString(), itemId: id, action: 'status_changed', details: `${it.status} → ${status}` });
        const wasDone = it.status === 'done';
        it.status = status;
        if (status !== 'blocked') it.reason = null;
        if (status === 'done')                    it.progress = 100;
        else if (wasDone && (it.progress ?? 0) >= 100) it.progress = 75;
      });
      triggerSave();
    },

    setPriority: (id, priority) => {
      mutate(d => {
        const it = findItem(d.entries, id);
        if (!it || it.priority === priority) return;
        d.history.unshift({ timestamp: new Date().toISOString(), itemId: id, action: 'priority_changed', details: `${it.priority} → ${priority}` });
        it.priority = priority;
      });
      triggerSave();
    },

    setProgress: (id, progress) => {
      mutate(d => {
        const it = findItem(d.entries, id);
        if (!it) return;
        const v = snapProgress(progress);
        if ((it.progress ?? 0) === v) return;
        const before = it.progress ?? 0;
        it.progress = v;
        d.history.unshift({ timestamp: new Date().toISOString(), itemId: id, action: 'progress_changed', details: `${before}% → ${v}%` });
      });
      triggerSave();
    },

    moveWithinPriority: (id, dir) => {
      mutate(d => {
        const r = findParentList(d.entries, id);
        if (!r) return;
        const i  = r.list.findIndex(x => x.id === id);
        if (i < 0) return;
        const me = r.list[i];
        let j = i + dir;
        while (j >= 0 && j < r.list.length && r.list[j].priority !== me.priority) j += dir;
        if (j < 0 || j >= r.list.length) return;
        [r.list[i], r.list[j]] = [r.list[j], r.list[i]];
        d.history.unshift({ timestamp: new Date().toISOString(), itemId: id, action: 'item_reordered', details: `moved ${dir < 0 ? 'up' : 'down'}` });
      });
      triggerSave();
    },

    reorder: (draggedId, targetId) => {
      mutate(d => {
        const src = findParentList(d.entries, draggedId);
        const tgt = findParentList(d.entries, targetId);
        if (!src || !tgt || src.list !== tgt.list) return;
        const draggedIdx = src.list.findIndex(x => x.id === draggedId);
        const dragged    = src.list[draggedIdx];
        src.list.splice(draggedIdx, 1);
        const newTargetIdx = tgt.list.findIndex(x => x.id === targetId);
        tgt.list.splice(newTargetIdx, 0, dragged);
        d.history.unshift({ timestamp: new Date().toISOString(), itemId: draggedId, action: 'item_reordered', details: `dropped before ${targetId}` });
      });
      triggerSave('Reordered');
    },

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
          mutate(d => {
            function remove(list) {
              const i = list.findIndex(x => x.id === id);
              if (i >= 0) { list.splice(i, 1); return true; }
              for (const x of list) if (x.children?.length && remove(x.children)) return true;
              return false;
            }
            remove(d.entries);
            d.history.unshift({ timestamp: new Date().toISOString(), itemId: id, action: 'item_deleted', details: `final: ${it.status}` });
          });
          setConfirm(null);
          triggerSave('Deleted');
        },
      });
    },
  };

  const submitItemDialog = (vals) => {
    if (itemDialog.mode === 'edit') {
      mutate(d => {
        const x = findItem(d.entries, itemDialog.itemId);
        if (!x) return;
        const before = { priority: x.priority, status: x.status };
        Object.assign(x, vals);
        if (before.status !== vals.status)
          d.history.unshift({ timestamp: new Date().toISOString(), itemId: x.id, action: 'status_changed', details: `${before.status} → ${vals.status}` });
        if (before.priority !== vals.priority)
          d.history.unshift({ timestamp: new Date().toISOString(), itemId: x.id, action: 'priority_changed', details: `${before.priority} → ${vals.priority}` });
      });
      triggerSave('Saved');
    } else {
      mutate(d => {
        const node = { id: null, level: 1, ...vals, children: [], collapsed: false };
        if (itemDialog.mode === 'add-child' && itemDialog.parentId) {
          const parent = findItem(d.entries, itemDialog.parentId);
          if (parent) {
            parent.children = parent.children || [];
            node.id = newItemId(parent.children, node.title, parent.id);
            node.level = (parent.level || 1) + 1;
            parent.children.push(node);
            setExpandedMap(m => ({ ...m, [parent.id]: true }));
          }
        } else {
          node.id = newItemId(d.entries, node.title);
          d.entries.push(node);
        }
        d.history.unshift({ timestamp: new Date().toISOString(), itemId: node.id, action: 'item_created', details: vals.title });
      });
      triggerSave('Added');
    }
    setItemDialog(null);
  };

  const setExpanded = (id, val) => setExpandedMap(m => ({ ...m, [id]: val }));

  const tagsList = useMemoMain(() => allTags(data.entries),          [data]);
  const counts   = useMemoMain(() => countByStatus(data.entries),    [data]);

  const filtered = useMemoMain(() => {
    const f = { ...filters, text: filters.text?.trim() || '' };
    const noFilters = !f.statuses?.length && !f.priorities?.length && !f.tags?.length && !f.dueRange && !f.text;
    let tree = noFilters ? data.entries : filterTree(data.entries, f);
    tree = structuredClone(tree);
    if (tweaks.sort_mode === 'priority') {
      function sortRecur(list) {
        list.sort((a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority));
        list.forEach(it => it.children?.length && sortRecur(it.children));
      }
      sortRecur(tree);
    }
    if (f.scope === 'top') tree = tree.map(it => ({ ...it, children: [] }));
    return tree;
  }, [data, filters, tweaks.sort_mode]);

  const filteredCount = useMemoMain(() => countAll(filtered),       [filtered]);
  const totalCount    = useMemoMain(() => countAll(data.entries),    [data]);
  const archiveMatchCount = useMemoMain(() => {
    if (!filters.text?.trim()) return 0;
    const q = filters.text.trim().toLowerCase();
    let count = 0;
    walkTree(archiveData.entries, (item) => {
      if (item.title.toLowerCase().includes(q) ||
          item.body?.toLowerCase().includes(q) ||
          item.tags?.some(t => t.toLowerCase().includes(q))) {
        count++;
      }
    });
    return count;
  }, [filters.text, archiveData.entries]);

  // ---- Keyboard shortcuts ----
  useEffectMain(() => {
    const onKey = (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable) return;
      if (document.querySelector('[role=dialog]')) return;
      if (e.key === '/') { e.preventDefault(); document.querySelector('.search-input')?.focus(); }
      if (e.key === 'g') setView('backlog');
      if (e.key === 'a') setView('admin');
      if (e.key === 'n') onMutate.addRoot();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ---- Restore from backup ----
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
            cancelSave();
            const result = await Storage.restoreBackup(b.name);
            if (!result.ok) throw new Error(result.error || 'Restore failed');
            await loadBacklog();
          }
          showToast(`Restored from ${b.name.slice(0, 28)}…`);
        } catch (e) {
          showToast('Restore failed: ' + e.message, 'err');
        }
      },
    });
  };

  // ---- Import entries from parsed content ----
  const handleImport = ({ entries, history }) => {
    assignIds(entries); // a JSON export can hold IDs from another session
    mutate(d => {
      d.entries = entries;
      if (history?.length) d.history = [...history, ...d.history];
      d.history.unshift({ timestamp: new Date().toISOString(), itemId: 'system', action: 'imported', details: `${entries.length} top-level entries` });
    });
    setImportExportOpen(false);
    triggerSave('Imported');
  };

  // ---- Archive functions ----
  const loadArchive = async () => {
    if (Storage.mode === 'local') return;
    try {
      const { entries, history } = await Storage.openArchive();
      setArchiveData({ entries, history });
    } catch (e) {
      showToast('Archive not loaded: ' + e.message, 'err');
    }
  };

  // Load archive when switching to admin view
  useEffectMain(() => {
    if (view === 'admin') loadArchive();
  }, [view]);

  // Archive or restore. Both files are read again first, so that nothing is written
  // over a file that could not be read or that changed on disk.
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
        setData(d => ({ ...d, entries: b.entries, history }));
        setArchiveData({ entries: a.entries, history: a.history });
        if (seq === editSeqRef.current) {
          isDirtyRef.current = false;
          setSaveState({ status: 'saved', lastSaved: timestamp });
        }
        return plan;
      }
    } catch (e) {
      if (e.code === 'conflict' && isDirtyRef.current) askConflict();
      else {
        showToast('Archive action failed: ' + e.message, 'err');
        if (isDirtyRef.current) triggerSave();
      }
      return null;
    }
    if (isDirtyRef.current) triggerSave();
    return null;
  });

  const plural = (n) => `${n} item${n > 1 ? 's' : ''}`;

  const handleArchiveItems = async (ids) => {
    const today = new Date().toISOString().slice(0, 10);
    const plan = await moveItems(
      (entries, archive) => planArchive(entries, archive, ids, today),
      (b, a) => Storage.saveArchive(b, a), 'item_archived', 'moved to archive.md');
    if (plan) showToast(`Archived ${plural(plan.moved.length)}`);
  };

  const handleRestoreItems = async (ids) => {
    const plan = await moveItems(
      (entries, archive) => planRestore(entries, archive, ids),
      (b, a) => Storage.restoreFromArchive(b, a), 'item_restored', 'restored from archive');
    if (!plan) return;
    const n = plan.orphans.length;
    showToast(`Restored ${plural(plan.restored.length)}` + (n ? ` (${n} to root - parent not found)` : ''));
  };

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
        onSearch={(v) => setFilters({ ...filters, text: v })}
        onForceSave={() => triggerSave('Saved manually')}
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
                  <div className="eyebrow">Backlog</div>
                  <h1 className="content-title">
                    {hasFilters ? (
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
                  <button className="btn-primary" onClick={onMutate.addRoot}>
                    <Icon name="plus" size={12}/> New item
                  </button>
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
                  {tweaks.sort_mode === 'manual' ? <>Drag rows to reorder · </> : <>Auto-sorted by priority · drag/arrows reorder within priority · </>}
                  <kbd>/</kbd> search · <kbd>n</kbd> new
                </span>
              </div>
            </div>

            <div className="content-scroll">
              {filtered.length === 0 ? (
                <div className="empty-state">
                  <div className="empty-glyph">∅</div>
                  <div>{hasFilters ? 'No items match these filters.' : 'No items yet. Press n or click "+ New item" to start.'}</div>
                </div>
              ) : (
                <BacklogTree
                  items={filtered}
                  expandedMap={expandedMap}
                  setExpanded={setExpanded}
                  onMutate={onMutate}
                  query={filters.text?.trim() || ''}
                  statusStyle={tweaks.status_style}
                  manualOrder={tweaks.sort_mode === 'manual'}
                />
              )}
              {filters.text?.trim() && (
                <ArchiveSearchResults
                  query={filters.text.trim()}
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
          data={data}
          history={data.history}
          tweaks={tweaks}
          setTweak={setTweak}
          onClose={() => setView('backlog')}
          onForceSave={() => triggerSave('Force-saved')}
          onForceBackup={() => triggerSave('Force-backed up')}
          onCompact={() => {
            mutate(d => {
              if (d.history.length > 200) d.history = d.history.slice(0, 200);
            });
            triggerSave('History compacted');
          }}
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

      <ItemDialog
        open={!!itemDialog}
        mode={itemDialog?.mode}
        initial={itemDialog?.initial}
        recentTags={recentTags}
        onClose={() => setItemDialog(null)}
        onSubmit={submitItemDialog}
      />

      <ConfirmDialog
        open={!!confirm}
        title={confirm?.title}
        message={confirm?.message}
        detail={confirm?.detail}
        confirmLabel={confirm?.confirmLabel}
        danger={confirm?.danger}
        alternative={confirm?.alternative}
        onCancel={() => setConfirm(null)}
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
          {saveLabel}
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
    Parser.serialize({ entries: data.entries, history: data.history })
      .then(md => { if (!cancelled) setMdContent(md); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [open, data]);

  const jsonContent = React.useMemo(() => {
    if (!data) return '';
    return JSON.stringify({ entries: data.entries, history: data.history, meta: data.meta }, null, 2);
  }, [data]);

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
      const text = await file.text();
      let entries, history;
      if (file.name.endsWith('.json')) {
        ({ entries, history } = JSON.parse(text));
      } else {
        ({ entries, history } = await Parser.parse(text));
      }
      // Importing replaces the whole backlog, so never do it with nothing.
      if (!Array.isArray(entries) || !entries.length) throw new Error(`no items found in ${file.name}`);
      onImport({ entries, history });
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
        <pre className="export-pre">{currentContent || '…generating…'}</pre>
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
    walkTree(archiveEntries, (item) => {
      if (item.title.toLowerCase().includes(q) ||
          item.body?.toLowerCase().includes(q) ||
          item.tags?.some(t => t.toLowerCase().includes(q))) {
        matches.push(item);
      }
    });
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
