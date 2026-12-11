//! A vault: one folder the owner opened, and the only place this crate reads or writes.
//!
//! Every path the UI sends is vault-relative with `/` separators. [`Vault::resolve`] refuses
//! anything that would leave the folder, including through symbolic links, so a compromised
//! or buggy UI cannot reach the rest of the file system.

use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

/// Largest file the vault will read into memory (32 MiB).
pub const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
/// Most entries a listing returns; the listing reports when it was cut short.
pub const MAX_ENTRIES: usize = 20_000;
/// Deepest folder nesting a listing descends into.
pub const MAX_DEPTH: usize = 32;
/// File extensions (lower case) shown in the explorer.
pub const JSON_EXTENSIONS: &[&str] =
    &["json", "jsonld", "geojson", "topojson", "webmanifest", "har", "sarif", "ipynb", "gltf"];
/// Folder holding JSON Glass settings inside a vault.
pub const CONFIG_DIR: &str = ".json-glass";

/// Why a vault operation failed. The message is safe to show to the owner.
#[derive(Debug, thiserror::Error)]
pub enum VaultError {
    /// The path is absolute, contains `..`, or resolves outside the vault.
    #[error("\"{0}\" is outside the vault.")]
    OutsideVault(String),
    /// The file or folder does not exist.
    #[error("\"{0}\" does not exist.")]
    NotFound(String),
    /// The destination of a create or rename is taken.
    #[error("\"{0}\" already exists.")]
    AlreadyExists(String),
    /// The file is larger than [`MAX_FILE_BYTES`].
    #[error("\"{0}\" is larger than 32 MiB and was not opened.")]
    TooLarge(String),
    /// The file is not UTF-8 text.
    #[error("\"{0}\" is not UTF-8 text.")]
    NotText(String),
    /// The name is empty or contains characters file systems reject.
    #[error("\"{0}\" is not a valid file or folder name.")]
    InvalidName(String),
    /// The folder still has content; only empty folders are deleted.
    #[error("The folder \"{0}\" is not empty.")]
    NotEmpty(String),
    /// Any other file system failure.
    #[error("{action} \"{path}\" failed: {source}")]
    Io {
        /// What was being attempted, such as `Reading`.
        action: &'static str,
        /// The vault-relative path involved.
        path: String,
        /// The underlying error.
        source: std::io::Error,
    },
}

/// One file or folder in a listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// Vault-relative path with `/` separators.
    pub path: String,
    /// `true` for a folder.
    pub is_dir: bool,
    /// Size in bytes; 0 for folders.
    pub size: u64,
}

/// The result of listing a vault.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    /// Folders and JSON files, folders first, each level sorted by name.
    pub entries: Vec<Entry>,
    /// `true` when [`MAX_ENTRIES`] or [`MAX_DEPTH`] cut the listing short.
    pub truncated: bool,
}

/// One search match.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    /// Vault-relative path of the file.
    pub path: String,
    /// 1-based line of the match.
    pub line: u32,
    /// 1-based column of the match, in UTF-16 code units.
    pub column: u32,
    /// The matching line, trimmed and shortened for display.
    pub preview: String,
}

/// An opened vault folder.
#[derive(Debug, Clone)]
pub struct Vault {
    root: PathBuf,
}

impl Vault {
    /// Opens the folder at `path` as a vault.
    ///
    /// # Errors
    ///
    /// Fails when `path` is not an existing folder.
    pub fn open(path: &Path) -> Result<Self, VaultError> {
        let display = path.display().to_string();
        let root = fs::canonicalize(path).map_err(|_| VaultError::NotFound(display.clone()))?;
        if !root.is_dir() {
            return Err(VaultError::NotFound(display));
        }
        Ok(Self { root })
    }

    /// The vault's canonical root folder.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Maps a vault-relative path to a file system path inside the vault.
    ///
    /// The target itself need not exist, but its nearest existing ancestor must canonicalise
    /// to a location inside the vault, which defeats symbolic links pointing outside.
    ///
    /// # Errors
    ///
    /// [`VaultError::OutsideVault`] for absolute paths, `..`, and escaping links.
    pub fn resolve(&self, relative: &str) -> Result<PathBuf, VaultError> {
        let outside = || VaultError::OutsideVault(relative.to_owned());
        let mut target = self.root.clone();
        for component in Path::new(relative).components() {
            match component {
                Component::Normal(name) => target.push(name),
                Component::CurDir => {}
                _ => return Err(outside()),
            }
        }
        let mut existing = target.as_path();
        while !existing.exists() {
            existing = existing.parent().ok_or_else(outside)?;
        }
        let canonical = fs::canonicalize(existing).map_err(|_| outside())?;
        if !canonical.starts_with(&self.root) {
            return Err(outside());
        }
        Ok(target)
    }

    /// Lists the vault's folders and JSON files, skipping hidden folders.
    ///
    /// # Errors
    ///
    /// Fails when the vault root cannot be read; unreadable subfolders are skipped.
    pub fn list(&self) -> Result<Listing, VaultError> {
        let mut listing = Listing { entries: Vec::new(), truncated: false };
        let mut pending = vec![(self.root.clone(), String::new(), 0usize)];
        while let Some((dir, prefix, depth)) = pending.pop() {
            let read = match fs::read_dir(&dir) {
                Ok(read) => read,
                Err(source) if depth == 0 => return Err(io_error("Listing", &prefix, source)),
                Err(_) => continue,
            };
            let mut children: Vec<Entry> =
                read.filter_map(Result::ok).filter_map(|item| listed_entry(&item, &prefix)).collect();
            children.sort_by(|a, b| {
                b.is_dir.cmp(&a.is_dir).then_with(|| a.path.to_lowercase().cmp(&b.path.to_lowercase()))
            });
            for child in children {
                if listing.entries.len() >= MAX_ENTRIES {
                    listing.truncated = true;
                    return Ok(listing);
                }
                if child.is_dir && depth + 1 < MAX_DEPTH {
                    pending.push((self.root.join(&child.path), format!("{}/", child.path), depth + 1));
                } else if child.is_dir {
                    listing.truncated = true;
                }
                listing.entries.push(child);
            }
        }
        listing.entries.sort_by_key(|entry| entry.path.to_lowercase());
        Ok(listing)
    }

    /// Reads a UTF-8 text file from disk.
    ///
    /// # Errors
    ///
    /// Fails when the file is missing, outside the vault, too large, or not UTF-8.
    pub fn read_file(&self, relative: &str) -> Result<String, VaultError> {
        let path = self.resolve(relative)?;
        let metadata = fs::metadata(&path).map_err(|_| VaultError::NotFound(relative.to_owned()))?;
        if !metadata.is_file() {
            return Err(VaultError::NotFound(relative.to_owned()));
        }
        if metadata.len() > MAX_FILE_BYTES {
            return Err(VaultError::TooLarge(relative.to_owned()));
        }
        let bytes = fs::read(&path).map_err(|source| io_error("Reading", relative, source))?;
        String::from_utf8(bytes).map_err(|_| VaultError::NotText(relative.to_owned()))
    }

    /// Writes `text` to disk atomically, creating parent folders as needed.
    ///
    /// The text goes to a temporary file beside the target, is flushed to disk, and is then
    /// renamed over the target, so a crash never leaves a half-written document.
    ///
    /// # Errors
    ///
    /// Fails when the path is outside the vault or the file system refuses the write.
    pub fn write_file(&self, relative: &str, text: &str) -> Result<(), VaultError> {
        let path = self.resolve(relative)?;
        let parent = path.parent().ok_or_else(|| VaultError::OutsideVault(relative.to_owned()))?;
        let name = path.file_name().ok_or_else(|| VaultError::InvalidName(relative.to_owned()))?;
        fs::create_dir_all(parent).map_err(|source| io_error("Creating the folder for", relative, source))?;
        let temporary = parent.join(format!(".{}.json-glass-tmp", name.to_string_lossy()));
        let written = write_and_sync(&temporary, text).and_then(|()| fs::rename(&temporary, &path));
        if let Err(source) = written {
            // The temporary file may or may not exist; removing it is best effort and the
            // original error is the one worth reporting.
            let _ = fs::remove_file(&temporary);
            return Err(io_error("Saving", relative, source));
        }
        Ok(())
    }

    /// Creates a new file on disk with `text`.
    ///
    /// # Errors
    ///
    /// [`VaultError::AlreadyExists`] when the path is taken, plus the errors of [`Vault::write_file`].
    pub fn create_file(&self, relative: &str, text: &str) -> Result<(), VaultError> {
        validate_name(relative)?;
        if self.resolve(relative)?.exists() {
            return Err(VaultError::AlreadyExists(relative.to_owned()));
        }
        self.write_file(relative, text)
    }

    /// Creates a folder on disk, with any missing parents.
    ///
    /// # Errors
    ///
    /// [`VaultError::AlreadyExists`] when the path is taken.
    pub fn create_dir(&self, relative: &str) -> Result<(), VaultError> {
        validate_name(relative)?;
        let path = self.resolve(relative)?;
        if path.exists() {
            return Err(VaultError::AlreadyExists(relative.to_owned()));
        }
        fs::create_dir_all(&path).map_err(|source| io_error("Creating", relative, source))
    }

    /// Renames or moves a file or folder on disk.
    ///
    /// # Errors
    ///
    /// Fails when the source is missing or the destination exists; nothing is overwritten.
    pub fn rename(&self, from: &str, to: &str) -> Result<(), VaultError> {
        validate_name(to)?;
        let source_path = self.resolve(from)?;
        let target_path = self.resolve(to)?;
        if !source_path.exists() {
            return Err(VaultError::NotFound(from.to_owned()));
        }
        if target_path.exists() {
            return Err(VaultError::AlreadyExists(to.to_owned()));
        }
        if let Some(parent) = target_path.parent() {
            fs::create_dir_all(parent).map_err(|source| io_error("Creating the folder for", to, source))?;
        }
        fs::rename(&source_path, &target_path).map_err(|source| io_error("Renaming", from, source))
    }

    /// Deletes a file or an empty folder from disk.
    ///
    /// # Errors
    ///
    /// [`VaultError::NotEmpty`] for a folder with content: recursive deletion is deliberately
    /// not offered, because it cannot be undone.
    pub fn delete(&self, relative: &str) -> Result<(), VaultError> {
        let path = self.resolve(relative)?;
        if path == self.root {
            return Err(VaultError::OutsideVault(relative.to_owned()));
        }
        let metadata = fs::symlink_metadata(&path).map_err(|_| VaultError::NotFound(relative.to_owned()))?;
        if !metadata.is_dir() {
            return fs::remove_file(&path).map_err(|source| io_error("Deleting", relative, source));
        }
        let has_content = fs::read_dir(&path).map(|mut read| read.next().is_some()).unwrap_or(true);
        if has_content {
            return Err(VaultError::NotEmpty(relative.to_owned()));
        }
        fs::remove_dir(&path).map_err(|source| io_error("Deleting", relative, source))
    }

    /// Finds `query` (case-insensitive) in the vault's JSON files.
    ///
    /// Returns at most `limit` hits; files that cannot be read as text are skipped.
    ///
    /// # Errors
    ///
    /// Fails only when the vault cannot be listed.
    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>, VaultError> {
        let needle = query.to_lowercase();
        let mut hits = Vec::new();
        if needle.is_empty() {
            return Ok(hits);
        }
        for entry in self.list()?.entries.into_iter().filter(|e| !e.is_dir) {
            let Ok(text) = self.read_file(&entry.path) else { continue };
            for (number, line) in text.lines().enumerate() {
                let Some(byte) = line.to_lowercase().find(&needle) else { continue };
                // Lowercasing can change byte lengths; clamp to a boundary of the original line.
                let prefix = line.get(..byte).unwrap_or(line);
                hits.push(SearchHit {
                    path: entry.path.clone(),
                    line: u32::try_from(number + 1).unwrap_or(u32::MAX),
                    column: u32::try_from(prefix.encode_utf16().count() + 1).unwrap_or(u32::MAX),
                    preview: line.trim().chars().take(200).collect(),
                });
                if hits.len() >= limit {
                    return Ok(hits);
                }
            }
        }
        Ok(hits)
    }
}

/// Writes `text` to `path` and flushes it to stable storage; the file is closed on return.
fn write_and_sync(path: &Path, text: &str) -> std::io::Result<()> {
    let mut file = fs::File::create(path)?;
    file.write_all(text.as_bytes())?;
    file.sync_all()
}

/// Builds a [`VaultError::Io`].
fn io_error(action: &'static str, path: &str, source: std::io::Error) -> VaultError {
    VaultError::Io { action, path: path.to_owned(), source }
}

/// Returns the listing entry for a directory item, or `None` when it is not shown.
///
/// Shown: folders whose name does not start with a dot, and files with a JSON extension.
/// Symbolic links are never followed or shown.
fn listed_entry(item: &fs::DirEntry, prefix: &str) -> Option<Entry> {
    let name = item.file_name().into_string().ok()?;
    let file_type = item.file_type().ok()?;
    let path = format!("{prefix}{name}");
    if file_type.is_dir() {
        return (!name.starts_with('.')).then_some(Entry { path, is_dir: true, size: 0 });
    }
    if !file_type.is_file() || !has_json_extension(&name) {
        return None;
    }
    let size = item.metadata().map(|m| m.len()).unwrap_or(0);
    Some(Entry { path, is_dir: false, size })
}

/// Returns `true` when `name` ends in one of [`JSON_EXTENSIONS`].
pub fn has_json_extension(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, ext)| JSON_EXTENSIONS.contains(&ext.to_lowercase().as_str()))
}

/// Rejects names that are empty or that common file systems refuse.
fn validate_name(relative: &str) -> Result<(), VaultError> {
    let invalid = |segment: &str| {
        segment.is_empty()
            || segment == "."
            || segment == ".."
            || segment.ends_with([' ', '.'])
            || segment.chars().any(|c| c.is_control() || "<>:\"|?*\\".contains(c))
    };
    if relative.is_empty() || relative.split('/').any(invalid) {
        return Err(VaultError::InvalidName(relative.to_owned()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Creates a vault in a temporary folder with a small tree.
    fn sample() -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("data/deep")).unwrap();
        fs::create_dir_all(dir.path().join(".git")).unwrap();
        fs::write(dir.path().join("b.json"), "{\"Name\": \"Ada\"}\n").unwrap();
        fs::write(dir.path().join("a.jsonld"), "{}").unwrap();
        fs::write(dir.path().join("notes.txt"), "not json").unwrap();
        fs::write(dir.path().join("data/deep/c.JSON"), "[1,\n \"name\"]").unwrap();
        fs::write(dir.path().join(".git/config.json"), "{}").unwrap();
        let vault = Vault::open(dir.path()).unwrap();
        (dir, vault)
    }

    #[test]
    fn lists_folders_and_json_files_only_sorted() {
        let (_dir, vault) = sample();
        let listing = vault.list().unwrap();
        let paths: Vec<_> = listing.entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(paths, ["a.jsonld", "b.json", "data", "data/deep", "data/deep/c.JSON"]);
        assert!(!listing.truncated);
    }

    #[test]
    fn refuses_paths_outside_the_vault() {
        let (_dir, vault) = sample();
        for path in ["../x.json", "/etc/passwd", "data/../../x.json"] {
            assert!(matches!(vault.read_file(path), Err(VaultError::OutsideVault(_))), "{path}");
            assert!(matches!(vault.write_file(path, "{}"), Err(VaultError::OutsideVault(_))), "{path}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinks_that_leave_the_vault() {
        let (dir, vault) = sample();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.json"), "{}").unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join("link")).unwrap();
        assert!(matches!(vault.read_file("link/secret.json"), Err(VaultError::OutsideVault(_))));
        assert!(matches!(vault.write_file("link/new.json", "{}"), Err(VaultError::OutsideVault(_))));
        assert!(vault.list().unwrap().entries.iter().all(|e| !e.path.starts_with("link")));
    }

    #[test]
    fn writes_atomically_and_reads_back() {
        let (dir, vault) = sample();
        vault.write_file("new/dir/x.json", "{\"é\": 1}").unwrap();
        assert_eq!(vault.read_file("new/dir/x.json").unwrap(), "{\"é\": 1}");
        let leftovers: Vec<_> =
            fs::read_dir(dir.path().join("new/dir")).unwrap().filter_map(Result::ok).collect();
        assert_eq!(leftovers.len(), 1);
    }

    #[test]
    fn create_rename_and_delete_never_overwrite() {
        let (_dir, vault) = sample();
        assert!(matches!(vault.create_file("b.json", "{}"), Err(VaultError::AlreadyExists(_))));
        vault.create_file("c.json", "{}").unwrap();
        assert!(matches!(vault.rename("c.json", "b.json"), Err(VaultError::AlreadyExists(_))));
        vault.rename("c.json", "data/d.json").unwrap();
        assert!(matches!(vault.read_file("c.json"), Err(VaultError::NotFound(_))));
        assert!(matches!(vault.delete("data"), Err(VaultError::NotEmpty(_))));
        vault.delete("data/d.json").unwrap();
        vault.create_dir("empty").unwrap();
        vault.delete("empty").unwrap();
        assert!(matches!(vault.delete(""), Err(VaultError::OutsideVault(_))));
    }

    #[test]
    fn rejects_invalid_names() {
        let (_dir, vault) = sample();
        for name in ["", "a//b.json", "bad:name.json", "trailing.", "x/../y.json"] {
            assert!(vault.create_file(name, "{}").is_err(), "{name}");
        }
    }

    #[test]
    fn rejects_non_text_files() {
        let (dir, vault) = sample();
        fs::write(dir.path().join("bin.json"), [0xff, 0xfe, 0x00]).unwrap();
        assert!(matches!(vault.read_file("bin.json"), Err(VaultError::NotText(_))));
    }

    #[test]
    fn search_is_case_insensitive_and_bounded() {
        let (_dir, vault) = sample();
        let hits = vault.search("NAME", 10).unwrap();
        let found: Vec<_> = hits.iter().map(|h| (h.path.as_str(), h.line, h.column)).collect();
        assert_eq!(found, [("b.json", 1, 3), ("data/deep/c.JSON", 2, 3)]);
        assert_eq!(vault.search("name", 1).unwrap().len(), 1);
        assert_eq!(vault.search("", 10).unwrap(), []);
    }
}
