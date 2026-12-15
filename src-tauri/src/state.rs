//! Host state: the open vault, its settings, and the list of recently opened vaults.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use json_glass_core::analysis::VaultConfig;
use json_glass_core::cache::Download;
use json_glass_core::vault::Vault;
use serde::Serialize;

/// Most recent vaults remembered.
const MAX_RECENTS: usize = 12;

/// What the UI needs to know about the open vault.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultInfo {
    /// The folder's name, for the window title and the explorer header.
    pub name: String,
    /// The folder's full path, for display only.
    pub root: String,
    /// A file to open straight away (set when the app was started on a file).
    pub open_file: Option<String>,
    /// Set when the vault's settings file was malformed and ignored.
    pub config_warning: Option<String>,
}

/// The open vault with its settings and what its documents link.
///
/// Links and unsaved downloads belong to the vault they came from, so opening another vault
/// drops them in the same step.
pub struct OpenVault {
    /// File access scoped to the vault folder.
    pub vault: Vault,
    /// Schema associations and context mappings.
    pub config: VaultConfig,
    /// Different for every opened vault; tells work that outlived its vault apart.
    pub generation: u64,
    /// Remote URLs each open document links, by document path, as its latest analysis reported
    /// them. The host starts checks for no other URL.
    linked: HashMap<String, HashSet<String>>,
    /// Online versions fetched by a check and not saved yet, by URL.
    pub pending: HashMap<String, Download>,
}

impl OpenVault {
    /// Replaces the URLs the document at `path` links.
    pub fn set_links(&mut self, path: &str, urls: HashSet<String>) {
        if urls.is_empty() {
            self.linked.remove(path);
        } else {
            self.linked.insert(path.to_owned(), urls);
        }
    }

    /// Returns `true` when an open document links `url`.
    pub fn is_linked(&self, url: &str) -> bool {
        self.linked.values().any(|urls| urls.contains(url))
    }
}

/// State shared by all commands.
#[derive(Default)]
pub struct AppState {
    /// The open vault, if any.
    pub open: Mutex<Option<OpenVault>>,
    /// Recently opened vault folders, newest first.
    pub recents: Mutex<Vec<PathBuf>>,
    /// Where the recents list is stored; `None` disables persistence.
    pub recents_file: Mutex<Option<PathBuf>>,
    /// `true` while the UI holds unsaved changes; closing the window then asks first.
    pub dirty: Mutex<bool>,
    /// Number of vaults opened so far; the source of [`OpenVault::generation`].
    opened: AtomicU64,
}

impl AppState {
    /// Opens `folder` as the current vault, reads its settings from disk, and records it as recent.
    ///
    /// # Errors
    ///
    /// Returns a message for the owner when the folder cannot be opened.
    pub fn open_vault_from_disk(&self, folder: &Path) -> Result<VaultInfo, String> {
        let vault = Vault::open(folder).map_err(|e| e.to_string())?;
        let (config, config_warning) = VaultConfig::load_from_disk(&vault);
        let root = vault.root().to_path_buf();
        let name =
            root.file_name().map_or_else(|| root.display().to_string(), |n| n.to_string_lossy().into_owned());
        let generation = self.opened.fetch_add(1, Ordering::Relaxed);
        *lock(&self.open) =
            Some(OpenVault { vault, config, generation, linked: HashMap::new(), pending: HashMap::new() });
        self.remember_recent_on_disk(&root);
        Ok(VaultInfo { name, root: root.display().to_string(), open_file: None, config_warning })
    }

    /// Moves `folder` to the front of the recents list and writes the list to disk.
    fn remember_recent_on_disk(&self, folder: &Path) {
        let mut recents = lock(&self.recents);
        recents.retain(|known| known != folder);
        recents.insert(0, folder.to_path_buf());
        recents.truncate(MAX_RECENTS);
        let Some(file) = lock(&self.recents_file).clone() else { return };
        if let Err(error) = write_recents_to_disk(&file, &recents) {
            crate::log_event("warn", "recents.save_failed", &error);
        }
    }

    /// Loads the recents list from `file` on disk and remembers where to save it.
    pub fn load_recents_from_disk(&self, file: PathBuf) {
        let stored = std::fs::read_to_string(&file)
            .ok()
            .and_then(|text| serde_json::from_str::<Vec<PathBuf>>(&text).ok())
            .unwrap_or_default();
        *lock(&self.recents) = stored.into_iter().take(MAX_RECENTS).collect();
        *lock(&self.recents_file) = Some(file);
    }

    /// Returns the recents that still exist, as display strings.
    pub fn existing_recents(&self) -> Vec<String> {
        lock(&self.recents).iter().filter(|p| p.is_dir()).map(|p| p.display().to_string()).collect()
    }

    /// Returns `true` when `folder` is in the recents list.
    pub fn is_recent(&self, folder: &Path) -> bool {
        lock(&self.recents).iter().any(|known| known == folder)
    }
}

/// Writes the recents list to `file`, creating its folder.
fn write_recents_to_disk(file: &Path, recents: &[PathBuf]) -> Result<(), String> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(recents).map_err(|e| e.to_string())?;
    std::fs::write(file, text).map_err(|e| e.to_string())
}

/// Locks `mutex`, recovering the data if another thread panicked while holding it.
///
/// The guarded values are plain data that stay consistent between statements, so a poisoned
/// lock is safe to keep using and must not take the whole application down.
pub fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opening_a_vault_records_and_persists_it_as_recent() {
        let home = tempfile::tempdir().unwrap();
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let state = AppState::default();
        state.load_recents_from_disk(home.path().join("cfg/recents.json"));
        state.open_vault_from_disk(first.path()).unwrap();
        let info = state.open_vault_from_disk(second.path()).unwrap();
        assert_eq!(info.config_warning, None);
        assert_eq!(state.existing_recents().len(), 2);
        assert!(state.existing_recents()[0].ends_with(&info.name));

        let restarted = AppState::default();
        restarted.load_recents_from_disk(home.path().join("cfg/recents.json"));
        assert_eq!(restarted.existing_recents(), state.existing_recents());
        assert!(restarted.is_recent(&std::fs::canonicalize(first.path()).unwrap()));
        assert!(!restarted.is_recent(home.path()));
    }

    #[test]
    fn opening_a_missing_folder_fails_with_a_message() {
        let state = AppState::default();
        let error = state.open_vault_from_disk(Path::new("/definitely/not/here")).unwrap_err();
        assert!(error.contains("does not exist"));
        assert!(lock(&state.open).is_none());
    }
}
