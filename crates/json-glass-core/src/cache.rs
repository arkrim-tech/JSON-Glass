//! The vault's cache of linked vocabularies: local copies of the remote JSON-LD contexts and
//! JSON Schemas that documents name, so validation keeps working offline.
//!
//! Copies live in `.json-glass/cache/` inside the vault and are described by
//! `.json-glass/cache/index.json`. This module only reads and writes those files through
//! [`Vault`]; downloading is the desktop host's job.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::vault::{CONFIG_DIR, Vault};

/// Largest vocabulary accepted into the cache, in bytes.
pub const MAX_DOCUMENT_BYTES: usize = 5 * 1024 * 1024;

/// Longest file-name stem derived from a URL, before the hash suffix.
const MAX_STEM_CHARS: usize = 60;

/// One cached copy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheEntry {
    /// Vault-relative path of the copy.
    pub path: String,
    /// SHA-256 of the copy's text, as lowercase hex.
    pub sha256: String,
    /// The server's `ETag` for this copy, used to ask whether it changed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
    /// The server's `Last-Modified` for this copy, used when there is no `ETag`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_modified: Option<String>,
    /// When the copy was downloaded, as an RFC 3339 UTC timestamp.
    pub downloaded_at: String,
}

/// What the server sent for a vocabulary, ready to be cached.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Download {
    /// The document's text.
    pub text: String,
    /// The response's `ETag`, if any.
    pub etag: Option<String>,
    /// The response's `Last-Modified`, if any.
    pub last_modified: Option<String>,
}

/// The cache index: which URL is held in which file.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheIndex {
    /// Cached copies by URL (without fragment).
    #[serde(default)]
    pub entries: BTreeMap<String, CacheEntry>,
}

impl CacheIndex {
    /// Vault-relative path of the cache folder.
    pub fn dir() -> String {
        format!("{CONFIG_DIR}/cache")
    }

    /// Vault-relative path of the index file.
    pub fn path() -> String {
        format!("{}/index.json", Self::dir())
    }

    /// Reads the index from disk; a missing file gives an empty index.
    ///
    /// A malformed index is reported in the returned message and treated as empty, so the
    /// next download rebuilds it instead of blocking validation.
    pub fn load_from_disk(vault: &Vault) -> (Self, Option<String>) {
        let Ok(text) = vault.read_file(&Self::path()) else { return (Self::default(), None) };
        match serde_json::from_str(&text) {
            Ok(index) => (index, None),
            Err(error) => {
                (Self::default(), Some(format!("{} is not valid and was ignored: {error}", Self::path())))
            }
        }
    }

    /// Returns the entry for `url`, ignoring any fragment, without looking at its file. Use
    /// [`CacheIndex::verified_entry_from_disk`] before relying on the copy.
    pub fn get(&self, url: &str) -> Option<&CacheEntry> {
        self.entries.get(cache_key(url))
    }

    /// Returns the entry for `url` only when its file is still on disk with the recorded text.
    pub fn verified_entry_from_disk(&self, vault: &Vault, url: &str) -> Option<CacheEntry> {
        let entry = self.get(url)?;
        let text = vault.read_file(&entry.path).ok()?;
        (sha256_hex(&text) == entry.sha256).then(|| entry.clone())
    }

    /// Saves `download` as the copy of `url`: writes the file, then the index.
    ///
    /// `now` is the RFC 3339 time recorded as the download time.
    ///
    /// # Errors
    ///
    /// Returns a message for the owner when the document is unusable or cannot be written.
    pub fn store_on_disk(
        &mut self,
        vault: &Vault,
        url: &str,
        download: &Download,
        now: &str,
    ) -> Result<CacheEntry, String> {
        check_document(&download.text)?;
        let key = cache_key(url).to_owned();
        // Never taken from the index: an edited index could name any other vault file.
        let path = file_path_for(&key);
        vault.write_file(&path, &download.text).map_err(|e| e.to_string())?;
        let entry = CacheEntry {
            path,
            sha256: sha256_hex(&download.text),
            etag: download.etag.clone(),
            last_modified: download.last_modified.clone(),
            downloaded_at: now.to_owned(),
        };
        self.entries.insert(key, entry.clone());
        let text = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        vault.write_file(&Self::path(), &format!("{text}\n")).map_err(|e| e.to_string())?;
        Ok(entry)
    }
}

/// Returns `true` for the URLs the cache can hold: `http` and `https`, in any letter case.
pub fn is_remote(url: &str) -> bool {
    strip_http_scheme(url).is_some()
}

/// Returns what follows `http://` or `https://` in `url`, or `None` for any other scheme.
/// Schemes are case-insensitive (RFC 3986 §3.1).
pub fn strip_http_scheme(url: &str) -> Option<&str> {
    let (scheme, rest) = url.split_once("://")?;
    (scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http")).then_some(rest)
}

/// Returns `url` without its fragment, which never changes the document served.
pub fn cache_key(url: &str) -> &str {
    url.split('#').next().unwrap_or(url)
}

/// Returns the SHA-256 of `text` as lowercase hex.
pub fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Derives a stable, readable vault path for the copy of `url`.
///
/// The host name becomes a folder; the rest becomes a file-name stem of safe characters with
/// a short hash, so different URLs never share a file.
pub fn file_path_for(url: &str) -> String {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
    let host = slug(host, MAX_STEM_CHARS);
    let stem = slug(path, MAX_STEM_CHARS);
    let hash = &sha256_hex(url)[..10];
    let name = if stem.is_empty() { hash.to_owned() } else { format!("{stem}-{hash}") };
    format!("{}/{}/{name}.json", CacheIndex::dir(), if host.is_empty() { "unknown-host" } else { &host })
}

/// Keeps ASCII letters, digits, `.` and `-`; turns everything else into single `-`.
fn slug(text: &str, max: usize) -> String {
    let mut out = String::new();
    for c in text.chars() {
        let keep = c.is_ascii_alphanumeric() || c == '.' || c == '-';
        if keep {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= max {
            break;
        }
    }
    out.trim_matches(['-', '.']).to_owned()
}

/// Checks that `text` can be cached as a vocabulary: small enough, JSON, an object or boolean.
///
/// # Errors
///
/// Returns a sentence for the owner saying why the document was refused.
pub fn check_document(text: &str) -> Result<(), String> {
    if text.len() > MAX_DOCUMENT_BYTES {
        return Err(format!("it is larger than {} MiB", MAX_DOCUMENT_BYTES / (1024 * 1024)));
    }
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(_) | Value::Bool(_)) => Ok(()),
        Ok(_) => Err("it is JSON but not an object, so it is neither a context nor a schema".to_owned()),
        Err(error) => Err(format!("it is not JSON ({error})")),
    }
}

/// Formats seconds since the Unix epoch as an RFC 3339 UTC timestamp, such as `2026-12-14T09:30:00Z`.
pub fn format_utc(unix_seconds: u64) -> String {
    let days = unix_seconds / 86_400;
    let rest = unix_seconds % 86_400;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z", rest / 3600, rest % 3600 / 60, rest % 60)
}

/// Converts days since 1970-01-01 to a proleptic Gregorian date (Howard Hinnant's algorithm).
fn civil_from_days(days: u64) -> (u64, u64, u64) {
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + u64::from(month <= 2);
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault() -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::open(dir.path()).unwrap();
        (dir, vault)
    }

    fn download(text: &str) -> Download {
        Download { text: text.to_owned(), etag: Some("\"v1\"".into()), last_modified: None }
    }

    #[test]
    fn stores_copies_and_reads_them_back_after_a_restart() {
        let (_dir, vault) = vault();
        let mut index = CacheIndex::default();
        let url = "https://example.org/ns/people/v1#frag";
        let entry =
            index.store_on_disk(&vault, url, &download("{\"@context\":{}}"), "2026-12-14T09:00:00Z").unwrap();
        assert!(entry.path.starts_with(".json-glass/cache/example.org/ns-people-v1-"), "{}", entry.path);
        assert_eq!(vault.read_file(&entry.path).unwrap(), "{\"@context\":{}}");
        let (reloaded, warning) = CacheIndex::load_from_disk(&vault);
        assert_eq!(warning, None);
        assert_eq!(reloaded.get("https://example.org/ns/people/v1"), Some(&entry));
        assert_eq!(reloaded.verified_entry_from_disk(&vault, url), Some(entry));
    }

    #[test]
    fn an_update_replaces_the_same_file() {
        let (_dir, vault) = vault();
        let mut index = CacheIndex::default();
        let first = index.store_on_disk(&vault, "https://a.example/c", &download("{}"), "t1").unwrap();
        let second =
            index.store_on_disk(&vault, "https://a.example/c", &download("{\"x\":1}"), "t2").unwrap();
        assert_eq!(first.path, second.path);
        assert_ne!(first.sha256, second.sha256);
        assert_eq!(index.entries.len(), 1);
    }

    #[test]
    fn an_edited_index_cannot_redirect_an_update_to_another_file() {
        let (dir, vault) = vault();
        std::fs::write(dir.path().join("mine.json"), "{\"keep\":true}").unwrap();
        let mut index = CacheIndex::default();
        let url = "https://a.example/c";
        let mut entry = index.store_on_disk(&vault, url, &download("{}"), "t1").unwrap();
        entry.path = "mine.json".into();
        index.entries.insert(url.into(), entry);
        let updated = index.store_on_disk(&vault, url, &download("{\"x\":1}"), "t2").unwrap();
        assert_eq!(updated.path, file_path_for(url));
        assert_eq!(vault.read_file("mine.json").unwrap(), "{\"keep\":true}");
    }

    #[test]
    fn a_changed_or_deleted_copy_is_not_trusted() {
        let (dir, vault) = vault();
        let mut index = CacheIndex::default();
        let entry = index.store_on_disk(&vault, "https://a.example/c", &download("{}"), "t").unwrap();
        std::fs::write(dir.path().join(&entry.path), "{\"edited\":true}").unwrap();
        assert_eq!(index.verified_entry_from_disk(&vault, "https://a.example/c"), None);
        std::fs::remove_file(dir.path().join(&entry.path)).unwrap();
        assert_eq!(index.verified_entry_from_disk(&vault, "https://a.example/c"), None);
    }

    #[test]
    fn unusable_documents_are_refused_and_nothing_is_written() {
        let (_dir, vault) = vault();
        let mut index = CacheIndex::default();
        for (text, reason) in [("<html>", "not JSON"), ("[1]", "not an object"), ("\"x\"", "not an object")] {
            let error = index.store_on_disk(&vault, "https://a.example/c", &download(text), "t").unwrap_err();
            assert!(error.contains(reason), "{error}");
        }
        assert!(index.entries.is_empty());
        assert!(vault.read_file(&CacheIndex::path()).is_err());
        let big = format!("{{\"x\":\"{}\"}}", "a".repeat(MAX_DOCUMENT_BYTES));
        assert!(check_document(&big).unwrap_err().contains("larger than 5 MiB"));
        assert_eq!(check_document("true"), Ok(()));
    }

    #[test]
    fn a_malformed_index_is_reported_and_ignored() {
        let (_dir, vault) = vault();
        vault.write_file(&CacheIndex::path(), "{oops").unwrap();
        let (index, warning) = CacheIndex::load_from_disk(&vault);
        assert!(index.entries.is_empty());
        assert!(warning.unwrap().contains("not valid"));
    }

    #[test]
    fn file_paths_are_safe_distinct_and_inside_the_cache() {
        let a = file_path_for("https://schema.org");
        let b = file_path_for("https://schema.org/");
        assert!(a.starts_with(".json-glass/cache/schema.org/") && a.ends_with(".json"), "{a}");
        assert_ne!(a, b);
        let odd = file_path_for("http://x.example:8080/../a b/%2e%2e/c?q=1");
        assert!(
            !odd.contains("..") && !odd.contains(' ') && !odd.contains(':') && !odd.contains('?'),
            "{odd}"
        );
        assert_eq!(cache_key("https://a.example/c#x"), "https://a.example/c");
        assert!(
            is_remote("http://a")
                && is_remote("https://a")
                && is_remote("HTTPS://a")
                && !is_remote("vault:///a")
                && !is_remote("urn:x")
        );
    }

    #[test]
    fn formats_utc_timestamps() {
        assert_eq!(format_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_utc(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(format_utc(1797242096), "2026-12-14T09:54:56Z");
    }

    #[test]
    fn hashes_are_sha256_hex() {
        assert_eq!(sha256_hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    }
}
