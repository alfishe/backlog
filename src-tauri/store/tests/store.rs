use std::fs;
use std::path::Path;
use std::process::Command;

use store::{Doc, Error, Move, Store};
use tempfile::{tempdir, TempDir};

fn setup(content: &str) -> (TempDir, Store, String) {
    let dir = tempdir().unwrap();
    fs::write(dir.path().join("backlog.md"), content).unwrap();
    let store = Store::open(dir.path()).unwrap();
    let rev = store.load(Doc::Backlog).unwrap().rev;
    (dir, store, rev)
}

fn read(dir: &Path, name: &str) -> String {
    fs::read_to_string(dir.join(name)).unwrap()
}

fn backup_texts(store: &Store) -> Vec<String> {
    store.list_backups().unwrap().iter().map(|b| read(&store.backups_dir(), &b.name)).collect()
}

#[test]
fn s1_load() {
    let dir = tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let missing = store.load(Doc::Backlog).unwrap();
    assert!(!missing.exists && missing.rev.is_empty());

    let path = dir.path().join("backlog.md");
    fs::write(&path, "").unwrap();
    let empty = store.load(Doc::Backlog).unwrap();
    assert!(empty.exists && !empty.rev.is_empty());

    let big = "Б🚀\r\n".repeat(1_000_000);
    fs::write(&path, &big).unwrap();
    assert!(store.load(Doc::Backlog).unwrap().content == big, "content must not change");

    fs::write(&path, [0xff, 0xfe, 0]).unwrap();
    assert!(matches!(store.load(Doc::Backlog), Err(Error::Io(m)) if m.contains("UTF-8")));

    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(store.load(Doc::Backlog).is_err());
}

#[test]
fn s1_first_save_creates_the_file() {
    let dir = tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let saved = store.save("new", "").unwrap();
    assert_eq!(saved.backup_error, None);
    assert_eq!(store.load(Doc::Backlog).unwrap().rev, saved.rev);
    assert_eq!(backup_texts(&store), ["new"]);
}

#[test]
fn s2_conflict_writes_nothing() {
    let (dir, store, rev) = setup("one");
    fs::write(dir.path().join("backlog.md"), "external").unwrap();
    assert!(matches!(store.save("mine", &rev), Err(Error::Conflict(_))));
    // A file that appeared or disappeared is a conflict as well.
    assert!(matches!(store.save("mine", ""), Err(Error::Conflict(_))));
    assert_eq!(read(dir.path(), "backlog.md"), "external");
    fs::remove_file(dir.path().join("backlog.md")).unwrap();
    assert!(matches!(store.save("mine", &rev), Err(Error::Conflict(_))));
    assert!(!dir.path().join("backlog.md").exists());
    assert!(store.list_backups().unwrap().is_empty());
}

#[test]
fn s2_changed() {
    let (dir, store, rev) = setup("one");
    assert!(!store.changed(&rev).unwrap());
    let rev = store.save("two", &rev).unwrap().rev;
    assert!(!store.changed(&rev).unwrap());
    fs::write(dir.path().join("backlog.md"), "three!").unwrap();
    assert!(store.changed(&rev).unwrap());
    assert!(store.changed(&rev).unwrap(), "still true until the caller loads it");
}

/// Runs in a child process: do one operation and abort at the given step.
#[test]
fn crash_child() {
    let Ok(dir) = std::env::var("STORE_CRASH_DIR") else { return };
    let store = Store::open(dir).unwrap().with_step_hook(|step| {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let stop: usize = std::env::var("STORE_CRASH_STEP").unwrap().parse().unwrap();
        if COUNT.fetch_add(1, Ordering::SeqCst) == stop {
            eprintln!("crash at {step}");
            std::process::abort();
        }
    });
    let rev = |doc| store.load(doc).unwrap().rev;
    match std::env::var("STORE_CRASH_OP").unwrap().as_str() {
        "save" => drop(store.save("new backlog", &rev(Doc::Backlog)).unwrap()),
        op => {
            let direction = if op == "archive" { Move::Archive } else { Move::Restore };
            store.move_items(direction, "new backlog", "new archive", &rev(Doc::Backlog), &rev(Doc::Archive)).unwrap();
        }
    }
}

fn crash_at_every_step(op: &str, steps: usize) {
    let mut crashes = 0;
    loop {
        let (dir, _, _) = setup("old backlog");
        fs::write(dir.path().join("archive.md"), "old archive").unwrap();
        let out = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "crash_child", "--nocapture"])
            .env("STORE_CRASH_DIR", dir.path())
            .env("STORE_CRASH_STEP", crashes.to_string())
            .env("STORE_CRASH_OP", op)
            .output()
            .unwrap();
        let backlog = read(dir.path(), "backlog.md");
        let archive = read(dir.path(), "archive.md");
        assert!(["old backlog", "new backlog"].contains(&&*backlog), "{op} step {crashes}: {backlog}");
        assert!(["old archive", "new archive"].contains(&&*archive), "{op} step {crashes}: {archive}");
        // The source may only change after the destination has.
        match op {
            "archive" => assert!(backlog.starts_with("old") || archive.starts_with("new")),
            "restore" => assert!(archive.starts_with("old") || backlog.starts_with("new")),
            _ => {}
        }
        // The folder still works after the crash.
        let store = Store::open(dir.path()).unwrap();
        let rev = store.load(Doc::Backlog).unwrap().rev;
        store.save("after", &rev).unwrap();
        if out.status.success() {
            break;
        }
        assert!(String::from_utf8_lossy(&out.stderr).contains("crash at"), "unexpected failure");
        crashes += 1;
    }
    assert_eq!(crashes, steps, "{op}: every step was tested");
}

// Separate tests, so that they run in parallel.
#[test]
fn s3_crash_while_saving() {
    crash_at_every_step("save", 5);
}

#[test]
fn s5_crash_while_archiving() {
    crash_at_every_step("archive", 10);
}

#[test]
fn s5_crash_while_restoring() {
    crash_at_every_step("restore", 10);
}

#[test]
fn s5_move_items() {
    let (dir, store, rev) = setup("a b");
    let moved = store.move_items(Move::Archive, "a", "b", &rev, "").unwrap();
    assert_eq!((read(dir.path(), "backlog.md"), read(dir.path(), "archive.md")), ("a".into(), "b".into()));
    let (b, a) = (moved.backlog.rev, moved.archive_rev);
    fs::write(dir.path().join("archive.md"), "external").unwrap();
    assert!(matches!(store.move_items(Move::Restore, "a b", "", &b, &a), Err(Error::Conflict(_))));
    assert_eq!((read(dir.path(), "backlog.md"), read(dir.path(), "archive.md")), ("a".into(), "external".into()));
}

#[test]
fn s4_backups_list_and_restore() {
    let (dir, store, rev) = setup("one");
    let marker = "two <!-- saved: x | checksum: y -->";
    let rev = store.save(marker, &rev).unwrap().rev;
    store.save("three", &rev).unwrap();
    let list = store.list_backups().unwrap();
    assert_eq!(list.iter().map(|b| b.valid).collect::<Vec<_>>(), [false, true]);
    assert!(list[0].timestamp > list[1].timestamp && list[0].timestamp.ends_with('Z'));

    // Works on a damaged file, and keeps a copy of it.
    fs::write(dir.path().join("backlog.md"), [0xff]).unwrap();
    store.restore_backup(&list[1].name).unwrap();
    assert_eq!(read(dir.path(), "backlog.md"), marker);
    let damaged = fs::read_dir(store.backups_dir()).unwrap().any(|e| fs::read(e.unwrap().path()).unwrap() == [0xff]);
    assert!(damaged);

    fs::write(dir.path().join("secret.md"), "s").unwrap();
    for bad in ["../secret.md", "backlog_../../secret.md", "/etc/passwd", ""] {
        assert!(matches!(store.restore_backup(bad), Err(Error::Denied(_))), "{bad}");
    }
    assert!(matches!(store.restore_backup("backlog_2020-01-01_00-00-00.md"), Err(Error::NotFound(_))));
}

#[test]
fn s4_a_failed_backup_does_not_block_saving() {
    let (dir, store, rev) = setup("one");
    fs::write(dir.path().join("backups"), "a file, not a folder").unwrap();
    let saved = store.save("two", &rev).unwrap();
    assert!(saved.backup_error.is_some());
    assert_eq!(read(dir.path(), "backlog.md"), "two");
}

#[test]
fn s6_unusual_paths_and_missing_folders() {
    let root = tempdir().unwrap();
    let dir = root.path().join("Мои задачи 🚀 & co");
    assert!(matches!(Store::open(&dir), Err(Error::NotFound(_))));
    fs::create_dir(&dir).unwrap();
    let store = Store::open(&dir).unwrap();
    let rev = store.save("one", "").unwrap().rev;
    fs::remove_dir_all(&dir).unwrap();
    assert!(store.save("two", &rev).is_err());
    assert!(!dir.exists(), "a removed folder is not created again");
    let file = root.path().join("file");
    fs::write(&file, "").unwrap();
    assert!(Store::open(&file).is_err());
}

#[test]
fn s6_a_read_only_file_is_not_replaced() {
    let (dir, store, rev) = setup("one");
    let path = dir.path().join("backlog.md");
    let normal = fs::metadata(&path).unwrap().permissions();
    let mut locked = normal.clone();
    locked.set_readonly(true);
    fs::set_permissions(&path, locked).unwrap();
    assert!(matches!(store.save("two", &rev), Err(Error::Denied(_))));
    assert_eq!(read(dir.path(), "backlog.md"), "one");
    fs::set_permissions(&path, normal).unwrap();
}

#[cfg(unix)]
#[test]
fn s6_symlinks_and_permissions_survive() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let (real, _, _) = setup("one");
    let target = real.path().join("backlog.md");
    fs::set_permissions(&target, fs::Permissions::from_mode(0o640)).unwrap();
    let dir = tempdir().unwrap();
    let link = dir.path().join("backlog.md");
    symlink(&target, &link).unwrap();
    let store = Store::open(dir.path()).unwrap();
    let rev = store.load(Doc::Backlog).unwrap().rev;
    let rev = store.save("two", &rev).unwrap().rev;
    assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
    assert_eq!(fs::read_to_string(&target).unwrap(), "two");
    assert_eq!(fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o640);

    fs::remove_file(&target).unwrap();
    assert!(matches!(store.load(Doc::Backlog), Err(Error::NotFound(_))), "a broken link is not an empty backlog");
    assert!(store.save("three", &rev).is_err());
}

#[cfg(windows)]
#[test]
fn s6_a_briefly_locked_file_is_retried() {
    use std::os::windows::fs::OpenOptionsExt;
    let (dir, store, rev) = setup("one");
    // Readable by others, but not replaceable, as a scanner would hold it.
    let hold = |ms| {
        let file = fs::OpenOptions::new().read(true).share_mode(1).open(dir.path().join("backlog.md")).unwrap();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(ms));
            drop(file);
        })
    };
    let t = hold(300);
    let rev = store.save("two", &rev).unwrap().rev;
    t.join().unwrap();
    let t = hold(2500);
    assert!(store.save("three", &rev).is_err());
    assert_eq!(read(dir.path(), "backlog.md"), "two");
    t.join().unwrap();
}

#[test]
fn threads_take_turns() {
    let (_dir, store, _) = setup("0");
    std::thread::scope(|s| {
        for _ in 0..4 {
            s.spawn(|| {
                let mut done = 0;
                while done < 10 {
                    let cur = store.load(Doc::Backlog).unwrap();
                    let next = (cur.content.parse::<u32>().unwrap() + 1).to_string();
                    match store.save(&next, &cur.rev) {
                        Ok(_) => done += 1,
                        Err(Error::Conflict(_)) => {}
                        Err(e) => panic!("{e:?}"),
                    }
                }
            });
        }
    });
    assert_eq!(store.load(Doc::Backlog).unwrap().content, "40");
}

#[test]
fn the_view_is_a_file_of_its_own() {
    let (dir, store, rev) = setup("one");
    assert!(!store.load(Doc::View).unwrap().exists);
    store.save_view("{}").unwrap();
    store.save_view("{\"collapsed\": []}").unwrap();
    assert_eq!(read(dir.path(), "view.json"), "{\"collapsed\": []}");
    assert_eq!(store.load(Doc::View).unwrap().content, "{\"collapsed\": []}");
    // The backlog did not change, and there is no backup of a view.
    assert!(!store.changed(&rev).unwrap());
    store.save("two", &rev).unwrap();
    assert_eq!(store.list_backups().unwrap().len(), 1);
}
