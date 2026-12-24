//! Discovery files (spec §5): `<dir>/<pid>.json`, written atomically once the port listens,
//! removed at a clean exit (`Drop`).

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::json::Value;

/// `APP_NAME` from `app-name`: upper case, other characters `_`.
pub fn env_ident(app: &str) -> String {
    app.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_uppercase() } else { '_' }).collect()
}

/// The directory of spec §5 (not created).
pub fn instances_dir(app: &str) -> PathBuf {
    let var = |n: &str| std::env::var_os(n).filter(|v| !v.is_empty());
    if let Some(d) = var(&format!("{}_INSTANCES_DIR", env_ident(app))) {
        return PathBuf::from(d);
    }
    if cfg!(windows) {
        let base = var("LOCALAPPDATA").or_else(|| var("TEMP")).unwrap_or_else(|| ".".into());
        return PathBuf::from(base).join(app).join("instances");
    }
    if let Some(x) = var("XDG_RUNTIME_DIR") {
        return PathBuf::from(x).join(app).join("instances");
    }
    let tmp = var("TMPDIR").unwrap_or_else(|| "/tmp".into());
    PathBuf::from(tmp).join(format!("{app}-{}", crate::platform::uid())).join("instances")
}

/// Creates the directory, `0700` on Unix.
pub fn make_dir(dir: &Path) -> std::io::Result<()> {
    let mut b = fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        b.mode(0o700);
        b.create(dir)?;
        // An existing directory keeps its mode with `create`: tighten it.
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    b.create(dir)?;
    Ok(())
}

pub fn unix_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Writes a file through a temp file + rename, so a reader never sees half of it.
pub fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("json.tmp{}", std::process::id()));
    fs::write(&tmp, data)?;
    fs::rename(&tmp, path).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}

/// The discovery file of this instance; removed when dropped.
pub struct Announcement {
    path: Option<PathBuf>,
}

impl Announcement {
    pub fn new(app: &str, name: &str, version: &str, port: u16) -> Announcement {
        let dir = instances_dir(app);
        let path = dir.join(format!("{}.json", std::process::id()));
        let v = Value::obj([
            ("name", name.into()),
            ("pid", i64::from(std::process::id()).into()),
            ("url", format!("http://127.0.0.1:{port}").into()),
            ("version", version.into()),
            ("started_unix_ms", unix_ms().into()),
        ]);
        match make_dir(&dir).and_then(|_| write_atomic(&path, v.dump().as_bytes())) {
            Ok(()) => Announcement { path: Some(path) },
            Err(e) => {
                eprintln!("agent access: no discovery file in {}: {e}", dir.display());
                Announcement { path: None }
            }
        }
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }
}

impl Drop for Announcement {
    fn drop(&mut self) {
        if let Some(p) = &self.path {
            let _ = fs::remove_file(p);
        }
    }
}
