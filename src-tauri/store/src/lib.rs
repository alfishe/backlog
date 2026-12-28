//! File storage for one backlog folder.
//!
//! Content is opaque text here: only the page knows the Markdown format. Every write
//! replaces the whole file atomically and names the revision it is based on, so a
//! change made by another program is reported instead of overwritten.

#![forbid(unsafe_code)]

mod backups;

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub use backups::Backup;

/// Read the file again at least this often, even if its size and time look the same.
const FULL_CHECK: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "code", content = "message", rename_all = "lowercase")]
pub enum Error {
    /// The file changed since the caller read it. Nothing was written.
    Conflict(String),
    NotFound(String),
    Denied(String),
    Io(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    fn io(path: &Path, e: io::Error) -> Self {
        let text = format!("{}: {e}", path.display());
        match e.kind() {
            io::ErrorKind::NotFound => Error::NotFound(text),
            io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem => Error::Denied(text),
            _ => Error::Io(text),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Doc {
    Backlog,
    Archive,
    /// How the backlog is shown: collapsed rows and sorting. Not data, so it has no backups.
    View,
}

impl Doc {
    fn name(self) -> &'static str {
        match self {
            Doc::Backlog => "backlog.md",
            Doc::Archive => "archive.md",
            Doc::View => "view.json",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Move {
    Archive,
    Restore,
}

/// A file as read from disk. `rev` is the SHA-256 of its bytes, or empty if missing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Loaded {
    pub exists: bool,
    pub content: String,
    pub rev: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Saved {
    pub rev: String,
    /// Set if the save worked but its backup did not.
    pub backup_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Moved {
    pub backlog: Saved,
    pub archive_rev: String,
}

/// What the backlog looked like when its bytes were last hashed.
struct Seen {
    modified: Option<SystemTime>,
    len: u64,
    rev: String,
    at: Instant,
}

pub struct Store {
    dir: PathBuf,
    /// Also puts all operations in order.
    seen: Mutex<Option<Seen>>,
    /// Called at each write step, so that tests can crash the process there.
    on_step: fn(&str),
}

impl Store {
    pub fn open(dir: impl Into<PathBuf>) -> Result<Self> {
        let dir = dir.into();
        if !fs::metadata(&dir).map_err(|e| Error::io(&dir, e))?.is_dir() {
            return Err(Error::NotFound(format!("{} is not a folder", dir.display())));
        }
        Ok(Store { dir, seen: Mutex::new(None), on_step: |_| {} })
    }

    #[doc(hidden)]
    pub fn with_step_hook(mut self, hook: fn(&str)) -> Self {
        self.on_step = hook;
        self
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn path(&self, doc: Doc) -> PathBuf {
        self.dir.join(doc.name())
    }

    pub fn backups_dir(&self) -> PathBuf {
        self.dir.join("backups")
    }

    pub fn load(&self, doc: Doc) -> Result<Loaded> {
        let mut seen = self.lock();
        self.read(doc, &mut seen)
    }

    /// Whether backlog.md differs from `rev`. Cheap enough to call every few seconds.
    pub fn changed(&self, rev: &str) -> Result<bool> {
        let mut seen = self.lock();
        if let Some(s) = seen.as_ref().filter(|s| s.rev == rev && s.at.elapsed() < FULL_CHECK) {
            if let Ok(m) = fs::metadata(self.path(Doc::Backlog)) {
                if m.len() == s.len && m.modified().ok() == s.modified {
                    return Ok(false);
                }
            }
        }
        Ok(self.read(Doc::Backlog, &mut seen)?.rev != rev)
    }

    /// Replace backlog.md if it still has revision `expected`, and write a backup.
    pub fn save(&self, content: &str, expected: &str) -> Result<Saved> {
        let mut seen = self.lock();
        self.check(Doc::Backlog, expected, &mut seen)?;
        self.write_backlog(content, &mut seen)
    }

    /// Replace view.json. The page has merged it with what the file held a moment before.
    pub fn save_view(&self, content: &str) -> Result<()> {
        let _order = self.lock();
        self.replace(Doc::View, content, || {})
    }

    /// Move items between the two files. The destination is written first: a crash in
    /// between leaves a duplicate, never a lost item.
    pub fn move_items(
        &self, direction: Move, backlog: &str, archive: &str,
        expected_backlog: &str, expected_archive: &str,
    ) -> Result<Moved> {
        let mut seen = self.lock();
        self.check(Doc::Backlog, expected_backlog, &mut seen)?;
        self.check(Doc::Archive, expected_archive, &mut seen)?;
        let archive_rev = rev_of(archive.as_bytes());
        let backlog = match direction {
            Move::Archive => {
                self.replace(Doc::Archive, archive, || {})?;
                self.write_backlog(backlog, &mut seen)?
            }
            Move::Restore => {
                let saved = self.write_backlog(backlog, &mut seen)?;
                self.replace(Doc::Archive, archive, || {})?;
                saved
            }
        };
        Ok(Moved { backlog, archive_rev })
    }

    pub fn list_backups(&self) -> Result<Vec<Backup>> {
        let _order = self.lock();
        backups::list(&self.backups_dir())
    }

    pub fn read_backup(&self, name: &str) -> Result<String> {
        if backups::timestamp(name).is_none() {
            return Err(Error::Denied(format!("{name} is not a backup name")));
        }
        let path = self.backups_dir().join(name);
        fs::read_to_string(&path).map_err(|e| Error::io(&path, e))
    }

    /// Put a backup back in place. The current file is backed up first, even if it is
    /// damaged, so this also works when backlog.md cannot be loaded.
    pub fn restore_backup(&self, name: &str) -> Result<Saved> {
        let mut seen = self.lock();
        let content = self.read_backup(name)?;
        let current = self.path(Doc::Backlog);
        match fs::read(&current) {
            Ok(bytes) => backups::write(&self.backups_dir(), &bytes)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(Error::io(&current, e)),
        }
        self.write_backlog(&content, &mut seen)
    }

    // A panic while holding the lock cannot leave `seen` half-written, so go on.
    fn lock(&self) -> MutexGuard<'_, Option<Seen>> {
        self.seen.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn read(&self, doc: Doc, seen: &mut Option<Seen>) -> Result<Loaded> {
        let path = self.path(doc);
        // Taken before reading: a change during the read is then found next time.
        let meta = fs::metadata(&path).ok();
        let bytes = match fs::read(&path) {
            Ok(b) => b,
            // A link to a missing target is a broken setup, not an empty backlog. Look for a
            // link, not for any file: another program may have created one just now.
            Err(e) if e.kind() == io::ErrorKind::NotFound
                && !fs::symlink_metadata(&path).is_ok_and(|m| m.is_symlink()) =>
            {
                return Ok(Loaded { exists: false, content: String::new(), rev: String::new() });
            }
            Err(e) => return Err(Error::io(&path, e)),
        };
        let rev = rev_of(&bytes);
        if doc == Doc::Backlog {
            *seen = meta.map(|m| Seen {
                modified: m.modified().ok(), len: m.len(), rev: rev.clone(), at: Instant::now(),
            });
        }
        let content = String::from_utf8(bytes)
            .map_err(|_| Error::Io(format!("{} is not valid UTF-8 text", path.display())))?;
        Ok(Loaded { exists: true, content, rev })
    }

    fn check(&self, doc: Doc, expected: &str, seen: &mut Option<Seen>) -> Result<()> {
        if self.read(doc, seen)?.rev == expected {
            return Ok(());
        }
        Err(Error::Conflict(format!("{} was changed by another program", doc.name())))
    }

    fn write_backlog(&self, content: &str, seen: &mut Option<Seen>) -> Result<Saved> {
        *seen = None;
        let dir = self.backups_dir();
        let mut backup = Ok(());
        self.replace(Doc::Backlog, content, || backup = backups::write(&dir, content.as_bytes()))?;
        if backup.is_ok() {
            backup = backups::rotate(&dir, SystemTime::now());
        }
        let backup_error = backup.err().map(|e| match e {
            Error::Conflict(m) | Error::NotFound(m) | Error::Denied(m) | Error::Io(m) => m,
        });
        Ok(Saved { rev: rev_of(content.as_bytes()), backup_error })
    }

    /// Write a temporary file next to the target, then rename it over the target.
    fn replace(&self, doc: Doc, content: &str, before_rename: impl FnOnce()) -> Result<()> {
        let link = self.path(doc);
        // Follow a symlink, so that the link itself stays in place.
        let target = match fs::symlink_metadata(&link) {
            Ok(m) if m.is_symlink() => fs::canonicalize(&link).map_err(|e| Error::io(&link, e))?,
            _ => link,
        };
        let dir = target.parent().unwrap_or(&self.dir);
        let tmp = dir.join(format!(".{}.app.tmp", doc.name()));
        let old = fs::metadata(&target).ok().map(|m| m.permissions());
        if old.as_ref().is_some_and(|p| p.readonly()) {
            return Err(Error::Denied(format!("{} is read-only", target.display())));
        }

        let result = (|| {
            (self.on_step)("start");
            let mut file = File::create(&tmp).map_err(|e| Error::io(&tmp, e))?;
            let (first, rest) = content.as_bytes().split_at(content.len() / 2);
            file.write_all(first).map_err(|e| Error::io(&tmp, e))?;
            (self.on_step)("half written");
            file.write_all(rest).map_err(|e| Error::io(&tmp, e))?;
            if let Some(p) = old {
                file.set_permissions(p).map_err(|e| Error::io(&tmp, e))?;
            }
            file.sync_all().map_err(|e| Error::io(&tmp, e))?;
            drop(file);
            (self.on_step)("written");
            before_rename();
            (self.on_step)("backed up");
            rename(&tmp, &target).map_err(|e| Error::io(&target, e))?;
            (self.on_step)("renamed");
            sync_dir(dir);
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        result
    }
}

fn rev_of(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// Rename over an existing file. On Windows, antivirus and sync tools often hold a file
/// open for a moment, so retry for up to a second.
fn rename(from: &Path, to: &Path) -> io::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(1);
    loop {
        match fs::rename(from, to) {
            Err(e) if cfg!(windows)
                && matches!(e.raw_os_error(), Some(5 | 32 | 33))
                && Instant::now() < deadline =>
            {
                std::thread::sleep(Duration::from_millis(50));
            }
            result => return result,
        }
    }
}

/// Make the rename itself durable. Not all file systems support this, and the data is
/// already safe in either the old or the new file, so errors are ignored.
fn sync_dir(dir: &Path) {
    if cfg!(unix) {
        let _ = OpenOptions::new().read(true).open(dir).and_then(|d| d.sync_all());
    }
}
