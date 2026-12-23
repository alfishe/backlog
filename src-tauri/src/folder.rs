//! The data folder: which one is in use, and remembering it between starts.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use serde::{Deserialize, Serialize};
use store::{Error, Result, Store};

/// Overrides the remembered folder, for tests and scripts.
const FOLDER_VAR: &str = "PERSONAL_BACKLOG_DIR";

#[derive(Default, Serialize, Deserialize)]
struct Settings {
    folder: Option<PathBuf>,
}

pub struct Folder {
    settings: PathBuf,
    current: Mutex<(Option<PathBuf>, Option<Arc<Store>>)>,
}

impl Folder {
    pub fn new(settings: PathBuf) -> Self {
        let folder = std::env::var_os(FOLDER_VAR).map(PathBuf::from).or_else(|| {
            // Without readable settings the user simply chooses the folder again.
            serde_json::from_slice::<Settings>(&fs::read(&settings).ok()?).ok()?.folder
        });
        Folder { settings, current: Mutex::new((folder, None)) }
    }

    pub fn path(&self) -> Option<PathBuf> {
        self.current.lock().unwrap_or_else(PoisonError::into_inner).0.clone()
    }

    /// The store for the current folder. Tries again if the folder was missing before,
    /// for example on a drive that was not connected.
    pub fn store(&self) -> Result<Arc<Store>> {
        let mut current = self.current.lock().unwrap_or_else(PoisonError::into_inner);
        let (folder, store) = &mut *current;
        if let Some(store) = store {
            return Ok(store.clone());
        }
        let folder = folder.as_ref().ok_or_else(|| Error::NotFound("No folder selected".into()))?;
        Ok(store.insert(Arc::new(Store::open(folder)?)).clone())
    }

    /// Switch to another folder and remember it.
    pub fn set(&self, folder: &Path) -> Result<()> {
        let store = Store::open(folder)?;
        let failed = |e: std::io::Error| Error::Io(format!("The folder could not be remembered: {e}"));
        let json = serde_json::to_vec_pretty(&Settings { folder: Some(folder.into()) })
            .map_err(|e| Error::Io(e.to_string()))?;
        if let Some(dir) = self.settings.parent() {
            fs::create_dir_all(dir).map_err(failed)?;
        }
        fs::write(&self.settings, json).map_err(failed)?;
        *self.current.lock().unwrap_or_else(PoisonError::into_inner) =
            (Some(folder.into()), Some(Arc::new(store)));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn s6_remembers_the_folder_and_recovers() {
        let root = std::env::temp_dir().join(format!("backlog-folder-{}", std::process::id()));
        let (settings, data) = (root.join("config/settings.json"), root.join("Мои задачи"));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&data).unwrap();

        let first = Folder::new(settings.clone());
        assert!(first.path().is_none() && matches!(first.store(), Err(Error::NotFound(_))));
        first.set(&data).unwrap();
        assert!(first.set(&root.join("missing")).is_err());
        assert_eq!(first.path().unwrap(), data, "a failed choice changes nothing");

        fs::rename(&data, root.join("moved")).unwrap();
        let second = Folder::new(settings.clone());
        assert_eq!(second.path().unwrap(), data);
        assert!(second.store().is_err());
        fs::rename(root.join("moved"), &data).unwrap();
        assert!(second.store().is_ok(), "works again once the folder is back");

        fs::write(&settings, "{ broken").unwrap();
        assert!(Folder::new(settings).path().is_none());
        fs::remove_dir_all(&root).unwrap();
    }
}
