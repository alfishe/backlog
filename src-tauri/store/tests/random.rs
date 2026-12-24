//! Random operations from several threads, compared with a simple model of what must be
//! on disk. Also run under sanitizers and Valgrind, see doc/desktop/04-test-plan.md.
//!
//! STORE_OPS: number of operations (2,000). STORE_SECONDS: stop after this time.
//! STORE_SEED: run only the session with this seed, as printed by a failure.

use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};
use std::thread;
use std::time::{Duration, Instant};

use store::{Doc, Error, Loaded, Move, Store};

const OPS_PER_SESSION: u64 = 500;
type Items = BTreeSet<u64>;

struct Random(u64);

impl Random {
    fn below(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((z ^ (z >> 31)) % n as u64) as usize
    }
    fn pick(&mut self, items: &Items) -> Option<u64> {
        (!items.is_empty()).then(|| *items.iter().nth(self.below(items.len())).unwrap())
    }
}

fn hash(text: &str) -> u64 {
    let mut h = DefaultHasher::new();
    text.hash(&mut h);
    h.finish()
}

/// One line per item, and a last line that shows if anything is missing or mixed up.
fn write(items: &Items) -> String {
    let mut text = String::new();
    for id in items {
        text += &format!("{id} {}\n", "Б🚀x".repeat((id * 37 % 200) as usize));
    }
    let sum = hash(&text);
    text + &format!("<!-- saved: {sum} -->")
}

fn parse(text: &str) -> Items {
    if text.is_empty() {
        return Items::new(); // a missing file
    }
    let (body, end) = text.split_at(text.rfind("<!-- saved: ").expect("the file is cut off"));
    assert_eq!(end, format!("<!-- saved: {} -->", hash(body)), "the file is damaged");
    body.lines().map(|l| l.split(' ').next().unwrap().parse().unwrap()).collect()
}

#[derive(Default)]
struct Model {
    /// How often each item was put into the backlog and the archive, minus how often it
    /// was taken out. Sums, because threads may report their changes in another order.
    counts: HashMap<u64, [i32; 2]>,
    /// Contents that must have a backup.
    saved: Vec<u64>,
}

impl Model {
    fn add(&mut self, id: u64, backlog: i32, archive: i32) {
        let c = self.counts.entry(id).or_default();
        c[0] += backlog;
        c[1] += archive;
    }
    fn items(&self, file: usize) -> Items {
        assert!(self.counts.values().all(|c| matches!(c[file], 0 | 1)));
        self.counts.iter().filter(|(_, c)| c[file] == 1).map(|(id, _)| *id).collect()
    }
    fn set_backlog(&mut self, items: &Items) {
        self.counts.values_mut().for_each(|c| c[0] = 0);
        items.iter().for_each(|id| self.add(*id, 1, 0));
    }
}

struct Session {
    store: Store,
    model: Mutex<Model>,
    /// Threads share this. Whoever has it alone can compare the files with the model.
    turn: RwLock<()>,
    next_id: AtomicU64,
    /// The outside program does not wait for its turn. It can then replace a change
    /// just saved (or the reverse), so only the files themselves are checked.
    unordered: bool,
}

impl Session {
    fn new_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Conflicts are normal. On Windows, so are files that the other program has open.
    fn allowed<T>(&self, result: Result<T, Error>) -> Option<T> {
        match result {
            Ok(value) => Some(value),
            Err(Error::Conflict(_)) => None,
            Err(Error::Io(_) | Error::Denied(_)) if self.unordered && cfg!(windows) => None,
            Err(e) => panic!("{e:?}"),
        }
    }

    fn load(&self, doc: Doc) -> Option<(Loaded, Items)> {
        let loaded = self.allowed(self.store.load(doc))?;
        let items = parse(&loaded.content);
        Some((loaded, items))
    }

    fn worker(&self, random: &mut Random, ops: u64) {
        let mut seen = None;
        for _ in 0..ops {
            if random.below(25) == 0 {
                if self.unordered {
                    self.edit_outside(random);
                } else {
                    let _alone = self.turn.write().unwrap();
                    self.check();
                    self.disturb(random);
                }
                continue;
            }
            let _shared = self.turn.read().unwrap();
            // Often go on with what was loaded earlier, as the page does.
            if seen.is_none() || random.below(3) == 0 {
                seen = self.load(Doc::Backlog).zip(self.load(Doc::Archive));
            }
            let Some(((backlog, items), (archive, archived))) = &seen else { continue };
            match random.below(10) {
                0..=4 => {
                    let mut items = items.clone();
                    let (id, change) = match random.pick(&items) {
                        Some(id) if random.below(30) < items.len() => (id, -1),
                        _ => (self.new_id(), 1),
                    };
                    if change > 0 { items.insert(id) } else { items.remove(&id) };
                    let text = write(&items);
                    if let Some(saved) = self.allowed(self.store.save(&text, &backlog.rev)) {
                        assert!(saved.backup_error.is_none() || self.unordered, "{saved:?}");
                        let mut model = self.model.lock().unwrap();
                        model.add(id, change, 0);
                        model.saved.push(hash(&text));
                    }
                    seen = None;
                }
                5 | 6 => {
                    let (mut items, mut archived) = (items.clone(), archived.clone());
                    let direction = if random.below(2) == 0 { Move::Archive } else { Move::Restore };
                    let (from, to, change) = match direction {
                        Move::Archive => (&mut items, &mut archived, 1),
                        Move::Restore => (&mut archived, &mut items, -1),
                    };
                    let Some(id) = random.pick(from) else { continue };
                    from.remove(&id);
                    to.insert(id);
                    let text = write(&items);
                    let moved = self.store.move_items(
                        direction, &text, &write(&archived), &backlog.rev, &archive.rev);
                    if self.allowed(moved).is_some() {
                        let mut model = self.model.lock().unwrap();
                        model.add(id, -change, change);
                        model.saved.push(hash(&text));
                    }
                    seen = None;
                }
                7 => {
                    if self.allowed(self.store.changed(&backlog.rev)) == Some(true) {
                        seen = None;
                    }
                }
                8 => {
                    let list = self.store.list_backups().unwrap();
                    assert!(list.windows(2).all(|w| w[0].name > w[1].name), "newest first");
                    assert!(list.iter().all(|b| b.valid || self.unordered));
                    if !list.is_empty() {
                        parse(&self.store.read_backup(&list[random.below(list.len())].name).unwrap());
                    }
                }
                _ => {
                    let result = self.store.save("must not be written", "no such revision");
                    assert!(self.allowed(result).is_none());
                }
            }
        }
    }

    fn check(&self) {
        let mut model = self.model.lock().unwrap();
        for (file, doc) in [Doc::Backlog, Doc::Archive].into_iter().enumerate() {
            let on_disk = fs::read_to_string(self.store.path(doc)).unwrap_or_default();
            assert_eq!(parse(&on_disk), model.items(file), "{doc:?} differs from the model");
        }
        let backups = self.store.list_backups().unwrap();
        let texts: BTreeSet<u64> = backups.iter()
            .map(|b| hash(&self.store.read_backup(&b.name).unwrap())).collect();
        assert!(model.saved.iter().all(|h| texts.contains(h)), "a save has no backup");
        if backups.len() > 40 {
            fs::remove_dir_all(self.store.backups_dir()).unwrap();
            model.saved.clear();
        }
        let extra: Vec<_> = fs::read_dir(self.store.dir()).unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|n| !["backlog.md", "archive.md", "backups"].contains(&&**n)).collect();
        assert!(extra.is_empty(), "left behind: {extra:?}");
    }

    /// Things that happen to the folder from outside, or replace everything.
    fn disturb(&self, random: &mut Random) {
        let path = self.store.path(Doc::Backlog);
        let backups = self.store.list_backups().unwrap();
        let what = random.below(7);
        let mut items = match what {
            0 => {
                let _ = fs::remove_file(&path);
                Items::new()
            }
            1 | 2 if !backups.is_empty() => {
                if what == 1 {
                    fs::write(&path, [0xff, 0xfe]).unwrap();
                    assert!(matches!(self.store.load(Doc::Backlog), Err(Error::Io(_))));
                }
                let name = &backups[random.below(backups.len())].name;
                let content = self.store.read_backup(name).unwrap();
                self.store.restore_backup(name).unwrap();
                // Read by check(), which expects only good backups.
                if what == 1 {
                    for e in fs::read_dir(self.store.backups_dir()).unwrap() {
                        let e = e.unwrap().path();
                        if fs::read(&e).unwrap() == [0xff, 0xfe] {
                            fs::remove_file(e).unwrap();
                        }
                    }
                }
                parse(&content)
            }
            3 => {
                // Only the archive changes, so the backlog alone does not show it.
                let path = self.store.path(Doc::Archive);
                let mut items = parse(&read_or_empty(&path));
                let id = self.new_id();
                items.insert(id);
                fs::write(&path, write(&items)).unwrap();
                return self.model.lock().unwrap().add(id, 0, 1);
            }
            _ => return self.edit_outside(random),
        };
        // An archived item can come back with an old version of the backlog. Then it is
        // in both files, and moving it would not be a move.
        let mut model = self.model.lock().unwrap();
        let archived = model.items(1);
        if !items.is_disjoint(&archived) {
            items = &items - &archived;
            fs::write(&path, write(&items)).unwrap();
        }
        model.set_backlog(&items);
    }

    /// Another program adds an item.
    fn edit_outside(&self, random: &mut Random) {
        let path = self.store.path(Doc::Backlog);
        let Ok(text) = fs::read_to_string(&path).or_else(|e| match e.kind() {
            std::io::ErrorKind::NotFound => Ok(String::new()),
            _ => Err(e),
        }) else { return };
        let mut items = parse(&text);
        let id = self.new_id();
        items.insert(id);
        if self.unordered || random.below(2) == 0 {
            // A name of its own for each thread.
            let tmp = self.store.dir().join(format!("outside-{id}"));
            fs::write(&tmp, write(&items)).unwrap();
            if fs::rename(&tmp, &path).is_err() {
                assert!(self.unordered && cfg!(windows));
                fs::remove_file(&tmp).unwrap();
            }
        } else {
            fs::write(&path, write(&items)).unwrap();
        }
        self.model.lock().unwrap().add(id, 1, 0);
    }
}

fn session(seed: u64) {
    struct Report(u64);
    impl Drop for Report {
        fn drop(&mut self) {
            if thread::panicking() {
                eprintln!("Failed. Repeat with STORE_SEED={}", self.0);
            }
        }
    }
    let _report = Report(seed);
    let dir = tempfile::tempdir().unwrap();
    let session = Session {
        store: Store::open(dir.path()).unwrap(),
        model: Mutex::default(),
        turn: RwLock::default(),
        next_id: AtomicU64::new(1),
        unordered: seed.is_multiple_of(4),
    };
    // One thread: always the same order, so a failure can be repeated exactly.
    let threads = if seed % 4 == 1 { 1 } else { 4 };
    let done = AtomicBool::new(false);
    thread::scope(|s| {
        if session.unordered {
            // Another program reads all the time, and must never see half a file.
            s.spawn(|| while !done.load(Ordering::Relaxed) {
                parse(&read_or_empty(&session.store.path(Doc::Backlog)));
                thread::sleep(Duration::from_micros(200));
            });
        }
        let workers: Vec<_> = (0..threads).map(|i| {
            let session = &session;
            s.spawn(move || session.worker(&mut Random(seed * 1000 + i), OPS_PER_SESSION / threads))
        }).collect();
        let failed = workers.into_iter().filter_map(|w| w.join().err()).next();
        done.store(true, Ordering::Relaxed);
        if let Some(panic) = failed {
            std::panic::resume_unwind(panic);
        }
    });
    if session.unordered {
        parse(&read_or_empty(&session.store.path(Doc::Backlog)));
        parse(&read_or_empty(&session.store.path(Doc::Archive)));
    } else {
        session.check();
    }
}

fn read_or_empty(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_default()
}

#[test]
fn m4_random_operations() {
    let number = |name| std::env::var(name).ok().map(|v| v.parse::<u64>().expect(name));
    if let Some(seed) = number("STORE_SEED") {
        return session(seed);
    }
    let sessions = number("STORE_OPS").unwrap_or(2_000).div_ceil(OPS_PER_SESSION);
    let end = Instant::now() + Duration::from_secs(number("STORE_SECONDS").unwrap_or(1800));
    let next = AtomicU64::new(0);
    let parallel = thread::available_parallelism().map_or(2, |n| n.get().min(4));
    thread::scope(|s| {
        for _ in 0..parallel {
            s.spawn(|| loop {
                let seed = next.fetch_add(1, Ordering::Relaxed);
                if seed >= sessions || Instant::now() > end {
                    break;
                }
                session(seed);
            });
        }
    });
    println!("{} operations", next.into_inner().min(sessions) * OPS_PER_SESSION);
}
