//! The commands the UI may invoke. This is the application's whole API surface.
//!
//! Every file command works on vault-relative paths and goes through
//! [`json_glass_core::vault::Vault`], which refuses anything outside the open vault. The UI
//! cannot name an arbitrary folder: a vault is opened only through the native folder dialog,
//! from the recents list the host keeps, or from the command line.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use json_glass_core::analysis::{self, Analysis, RemoteSource, VaultConfig};
use json_glass_core::cache::{self, CacheEntry, CacheIndex};
use json_glass_core::format::{self, Style};
use json_glass_core::problem::Problem;
use json_glass_core::vault::{Listing, SearchHit};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::remote::{self, RemoteCheck};
use crate::state::{AppState, OpenVault, VaultInfo, lock};

/// Most search hits returned to the UI.
const MAX_SEARCH_HITS: usize = 500;

/// Runs `action` on the open vault, or fails when none is open.
fn with_vault<T>(
    state: &AppState,
    action: impl FnOnce(&mut OpenVault) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = lock(&state.open);
    let open = guard.as_mut().ok_or("No vault is open. Open a folder first.")?;
    action(open)
}

/// Shows the native folder dialog and opens the chosen folder as the vault.
///
/// Returns `None` when the owner cancels.
#[tauri::command]
pub async fn pick_vault(app: AppHandle, state: State<'_, AppState>) -> Result<Option<VaultInfo>, String> {
    let picked = app.dialog().file().set_title("Open folder as vault").blocking_pick_folder();
    let Some(folder) = picked else { return Ok(None) };
    let folder = folder.into_path().map_err(|e| e.to_string())?;
    state.open_vault_from_disk(&folder).map(Some)
}

/// Opens a vault from the recents list. Paths that are not in the list are refused.
#[tauri::command]
pub fn open_recent(path: String, state: State<'_, AppState>) -> Result<VaultInfo, String> {
    let folder = PathBuf::from(&path);
    if !state.is_recent(&folder) {
        return Err(format!("\"{path}\" is not a recent vault. Use Open folder to choose it."));
    }
    state.open_vault_from_disk(&folder)
}

/// Lists the recently opened vault folders that still exist.
#[tauri::command]
pub fn recent_vaults(state: State<'_, AppState>) -> Vec<String> {
    state.existing_recents()
}

/// Opens the vault named on the command line or in `JSON_GLASS_VAULT`, if any.
///
/// A file argument opens its folder as the vault and asks the UI to open the file.
#[tauri::command]
pub fn startup_vault(state: State<'_, AppState>) -> Result<Option<VaultInfo>, String> {
    let argument = std::env::args()
        .nth(1)
        .filter(|a| !a.starts_with('-'))
        .or_else(|| std::env::var("JSON_GLASS_VAULT").ok());
    let Some(argument) = argument else { return Ok(None) };
    open_startup_path_from_disk(&state, Path::new(&argument)).map(Some)
}

/// Opens `path` (a folder, or a file whose folder becomes the vault) as the vault.
pub fn open_startup_path_from_disk(state: &AppState, path: &Path) -> Result<VaultInfo, String> {
    if path.is_dir() {
        return state.open_vault_from_disk(path);
    }
    let folder = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let mut info = state.open_vault_from_disk(folder)?;
    info.open_file = path.file_name().map(|n| n.to_string_lossy().into_owned());
    Ok(info)
}

/// Lists the vault's folders and JSON files.
#[tauri::command]
pub fn list_vault(state: State<'_, AppState>) -> Result<Listing, String> {
    with_vault(&state, |open| open.vault.list().map_err(|e| e.to_string()))
}

/// Reads a vault file from disk.
#[tauri::command]
pub fn read_file(path: String, state: State<'_, AppState>) -> Result<String, String> {
    with_vault(&state, |open| open.vault.read_file(&path).map_err(|e| e.to_string()))
}

/// Saves a vault file to disk atomically.
#[tauri::command]
pub fn write_file(path: String, text: String, state: State<'_, AppState>) -> Result<(), String> {
    with_vault(&state, |open| open.vault.write_file(&path, &text).map_err(|e| e.to_string()))
}

/// Creates a new vault file on disk; fails when the path is taken.
#[tauri::command]
pub fn create_file(path: String, text: String, state: State<'_, AppState>) -> Result<(), String> {
    with_vault(&state, |open| open.vault.create_file(&path, &text).map_err(|e| e.to_string()))
}

/// Creates a new vault folder on disk; fails when the path is taken.
#[tauri::command]
pub fn create_dir(path: String, state: State<'_, AppState>) -> Result<(), String> {
    with_vault(&state, |open| open.vault.create_dir(&path).map_err(|e| e.to_string()))
}

/// Renames or moves a vault entry on disk; never overwrites.
#[tauri::command]
pub fn rename_entry(from: String, to: String, state: State<'_, AppState>) -> Result<(), String> {
    with_vault(&state, |open| open.vault.rename(&from, &to).map_err(|e| e.to_string()))
}

/// Deletes a vault file or empty folder from disk.
#[tauri::command]
pub fn delete_entry(path: String, state: State<'_, AppState>) -> Result<(), String> {
    with_vault(&state, |open| open.vault.delete(&path).map_err(|e| e.to_string()))
}

/// Searches the vault's JSON files for `query`, case-insensitively.
#[tauri::command]
pub fn search_vault(query: String, state: State<'_, AppState>) -> Result<Vec<SearchHit>, String> {
    with_vault(&state, |open| open.vault.search(&query, MAX_SEARCH_HITS).map_err(|e| e.to_string()))
}

/// Runs every applicable check on `text`, the current content of the file at `path`.
///
/// Remembers the remote vocabularies the document links now, which are the only URLs
/// [`check_remote`] accepts. [`close_document`] forgets them.
#[tauri::command]
pub fn analyze(path: String, text: String, state: State<'_, AppState>) -> Result<Analysis, String> {
    with_vault(&state, |open| Ok(analyze_and_link(open, &path, &text)))
}

/// Analyses a document and replaces its links in the same step, under the vault's lock.
fn analyze_and_link(open: &mut OpenVault, path: &str, text: &str) -> Analysis {
    let analysis = analysis::analyze(&open.vault, &open.config, path, text);
    let checkable = analysis.remote.iter().filter(|u| u.source != RemoteSource::Vault);
    open.set_links(path, checkable.map(|u| u.url.clone()).collect());
    analysis
}

/// Forgets the links of the document at `path`, after its tab was closed or it was renamed.
#[tauri::command]
pub fn close_document(path: String, state: State<'_, AppState>) -> Result<(), String> {
    with_vault(&state, |open| {
        open.set_links(&path, HashSet::new());
        Ok(())
    })
}

/// Asks the server of a linked vocabulary whether the local copy is current.
///
/// Only URLs an open document links are accepted. The request runs off the main thread and
/// outside the vault lock, and its result is dropped when another vault was opened meanwhile.
/// A newer online version is kept in memory until [`save_remote`] stores it; nothing is
/// written here.
#[tauri::command]
pub async fn check_remote(url: String, state: State<'_, AppState>) -> Result<RemoteCheck, String> {
    let url = cache::cache_key(&url).to_owned();
    let (generation, cached) = with_vault(&state, |open| {
        if !open.is_linked(&url) {
            return Err(format!(
                "{url} is not linked by an open document, so JSON Glass does not contact it."
            ));
        }
        let (index, _) = CacheIndex::load_from_disk(&open.vault);
        Ok((open.generation, index.verified_entry_from_disk(&open.vault, &url)))
    })?;
    let bundled_sha = json_glass_core::jsonld::bundled_context(&url).map(cache::sha256_hex);
    let request_url = url.clone();
    let request_cached = cached.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        remote::fetch_from_network(&request_url, request_cached.as_ref())
    })
    .await
    .map_err(|e| e.to_string())?;
    let failed = result.as_ref().err().map(|e| e.message.clone());
    let (check, download) = remote::judge(result, cached.as_ref(), bundled_sha.as_deref());
    if let Some(message) = failed {
        crate::log_event("warn", "remote.check_failed", &message);
    }
    with_vault(&state, |open| keep_pending(open, generation, url, download))?;
    Ok(check)
}

/// Records what a check of `url` fetched, unless the check started in another vault.
fn keep_pending(
    open: &mut OpenVault,
    generation: u64,
    url: String,
    download: Option<cache::Download>,
) -> Result<(), String> {
    if open.generation != generation {
        return Err(format!("Another vault was opened while {url} was being checked."));
    }
    match download {
        Some(download) => open.pending.insert(url, download),
        None => open.pending.remove(&url),
    };
    Ok(())
}

/// Saves the online version of `url` that the last [`check_remote`] fetched into the vault's
/// cache, replacing any older copy.
#[tauri::command]
pub fn save_remote(url: String, state: State<'_, AppState>) -> Result<CacheEntry, String> {
    let url = cache::cache_key(&url).to_owned();
    with_vault(&state, |open| {
        let download = open
            .pending
            .get(&url)
            .ok_or_else(|| format!("There is no newer version of {url} to save. Check it again first."))?;
        let entry = save_download_to_disk(open, &url, download)?;
        open.pending.remove(&url);
        Ok(entry)
    })
}

/// Stores `download` as the cached copy of `url` in the open vault, stamped with the current time.
fn save_download_to_disk(
    open: &OpenVault,
    url: &str,
    download: &cache::Download,
) -> Result<CacheEntry, String> {
    let (mut index, _) = CacheIndex::load_from_disk(&open.vault);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_secs();
    index.store_on_disk(&open.vault, url, download, &cache::format_utc(now))
}

/// Formats `text`; an invalid document comes back as the syntax problem instead.
#[tauri::command]
pub fn format_text(text: String, style: Style) -> Result<String, Box<Problem>> {
    format::format(&text, style)
}

/// Returns the vault's settings.
#[tauri::command]
pub fn vault_config(state: State<'_, AppState>) -> Result<VaultConfig, String> {
    with_vault(&state, |open| Ok(open.config.clone()))
}

/// Associates `path` with `schema` (or removes the association when `schema` is `None`)
/// and saves the vault settings to disk.
#[tauri::command]
pub fn associate_schema(
    path: String,
    schema: Option<String>,
    state: State<'_, AppState>,
) -> Result<VaultConfig, String> {
    with_vault(&state, |open| {
        match &schema {
            Some(schema) => open.config.associate(&path, schema),
            None => open.config.dissociate(&path),
        }
        open.config.save_to_disk(&open.vault)?;
        Ok(open.config.clone())
    })
}

/// Replaces the vault settings with `config` and saves them to disk.
///
/// Unusable settings are refused before anything is written; the settings in use only change
/// once the file was saved.
#[tauri::command]
pub fn save_config(config: VaultConfig, state: State<'_, AppState>) -> Result<VaultConfig, String> {
    with_vault(&state, |open| save_config_to_disk(open, config))
}

/// Validates `config`, writes it to the vault's settings file and makes it current.
fn save_config_to_disk(open: &mut OpenVault, config: VaultConfig) -> Result<VaultConfig, String> {
    config.validate()?;
    config.save_to_disk(&open.vault)?;
    open.config = config;
    Ok(open.config.clone())
}

/// Reloads the vault settings from disk, after the owner edited the settings file.
#[tauri::command]
pub fn reload_config(state: State<'_, AppState>) -> Result<Option<String>, String> {
    with_vault(&state, |open| {
        let (config, warning) = VaultConfig::load_from_disk(&open.vault);
        open.config = config;
        Ok(warning)
    })
}

/// Tells the host whether the UI holds unsaved changes.
#[tauri::command]
pub fn set_dirty(dirty: bool, state: State<'_, AppState>) {
    *lock(&state.dirty) = dirty;
}

/// Closes the window after the owner chose to save or discard their changes.
#[tauri::command]
pub fn close_window(window: WebviewWindow, state: State<'_, AppState>) -> Result<(), String> {
    *lock(&state.dirty) = false;
    window.destroy().map_err(|e| e.to_string())
}

/// Returns the application version shown in the About box.
#[tauri::command]
pub fn app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

/// Loads the recents list from the application's configuration folder on disk.
pub fn load_recents_from_disk(app: &AppHandle) {
    match app.path().app_config_dir() {
        Ok(dir) => app.state::<AppState>().load_recents_from_disk(dir.join("recents.json")),
        Err(error) => crate::log_event("warn", "recents.no_config_dir", &error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_argument_opens_its_folder_and_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("doc.json");
        std::fs::write(&file, "{}").unwrap();
        let state = AppState::default();
        let info = open_startup_path_from_disk(&state, &file).unwrap();
        assert_eq!(info.open_file.as_deref(), Some("doc.json"));
        let listed = with_vault(&state, |open| open.vault.list().map_err(|e| e.to_string())).unwrap();
        assert_eq!(listed.entries.len(), 1);
    }

    #[test]
    fn a_folder_argument_opens_the_vault_without_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::default();
        let info = open_startup_path_from_disk(&state, dir.path()).unwrap();
        assert_eq!(info.open_file, None);
    }

    #[test]
    fn saving_settings_validates_writes_and_applies_them() {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::default();
        state.open_vault_from_disk(dir.path()).unwrap();
        let mut config = VaultConfig::default();
        config.contexts.insert("https://example.org/ctx".into(), "ctx.jsonld".into());
        let saved = with_vault(&state, |open| save_config_to_disk(open, config.clone())).unwrap();
        assert_eq!(saved, config);
        let on_disk = std::fs::read_to_string(dir.path().join(".json-glass/config.json")).unwrap();
        assert!(on_disk.contains("\"https://example.org/ctx\": \"ctx.jsonld\""));

        let mut bad = config.clone();
        bad.contexts.insert("not-a-url".into(), "x.jsonld".into());
        let error = with_vault(&state, |open| save_config_to_disk(open, bad)).unwrap_err();
        assert!(error.contains("not an absolute URL"));
        let current = with_vault(&state, |open| Ok(open.config.clone())).unwrap();
        assert_eq!(current, config, "a refused save leaves the settings unchanged");
    }

    const LINKING: &str = r#"{"@context":"https://nowhere.example/c"}"#;
    const LINKED: &str = "https://nowhere.example/c";

    #[test]
    fn only_urls_that_open_documents_link_now_may_be_checked() {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::default();
        state.open_vault_from_disk(dir.path()).unwrap();
        with_vault(&state, |open| {
            analyze_and_link(open, "a.json", LINKING);
            analyze_and_link(open, "b.json", LINKING);
            assert!(open.is_linked(LINKED));
            analyze_and_link(open, "a.json", "{}");
            assert!(open.is_linked(LINKED), "the other document still links it");
            open.set_links("b.json", HashSet::new());
            assert!(!open.is_linked(LINKED));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn a_check_that_outlives_its_vault_leaves_nothing_in_the_next_one() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let state = AppState::default();
        let download = || Some(cache::Download { text: "{}".into(), etag: None, last_modified: None });
        state.open_vault_from_disk(first.path()).unwrap();
        let started = with_vault(&state, |open| {
            analyze_and_link(open, "a.json", LINKING);
            keep_pending(open, open.generation, LINKED.into(), download())?;
            assert_eq!(open.pending.len(), 1);
            Ok(open.generation)
        })
        .unwrap();

        state.open_vault_from_disk(second.path()).unwrap();
        with_vault(&state, |open| {
            assert!(!open.is_linked(LINKED));
            assert!(open.pending.is_empty());
            let error = keep_pending(open, started, LINKED.into(), download()).unwrap_err();
            assert!(error.contains("Another vault was opened"), "{error}");
            assert!(open.pending.is_empty());
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn commands_fail_clearly_without_a_vault() {
        let state = AppState::default();
        let error = with_vault(&state, |_| Ok(())).unwrap_err();
        assert!(error.contains("No vault is open"));
    }
}
