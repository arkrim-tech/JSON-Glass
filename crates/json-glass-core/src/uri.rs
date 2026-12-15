//! The `vault:` URI scheme used as the base URI of documents inside a vault.
//!
//! Schemas and JSON-LD documents reference neighbours with relative URIs such as
//! `./defs.json`. Giving every vault file the base `vault:///<relative path>` lets the
//! standard URI resolution in the validators turn those into vault paths, while keeping
//! absolute file system paths out of diagnostics and away from the validators.

/// The scheme prefix of every vault URI.
pub const VAULT_PREFIX: &str = "vault:///";

/// Loads the text of a document a validator asks for.
///
/// The desktop host implements this over the open vault. Implementations MUST NOT reach
/// outside the vault or onto the network unless the owner has explicitly allowed it.
pub trait Fetch: Send + Sync {
    /// Returns the text of the document at `uri`, or a sentence explaining why it is unavailable.
    fn fetch(&self, uri: &str) -> Result<String, String>;

    /// Returns the text of the JSON-LD context at `uri`.
    ///
    /// The default serves the contexts bundled with the application first, then [`Fetch::fetch`].
    /// The vault overrides this so that a mapped or cached copy wins over the bundled one.
    fn fetch_context(&self, uri: &str) -> Result<String, String> {
        match crate::jsonld::bundled_context(uri) {
            Some(text) => Ok(text.to_owned()),
            None => self.fetch(uri),
        }
    }
}

/// A [`Fetch`] that has no documents; for validating self-contained input.
pub struct NoFetch;

impl Fetch for NoFetch {
    fn fetch(&self, uri: &str) -> Result<String, String> {
        Err(format!("{uri} is not available: nothing outside this document can be loaded here."))
    }
}

/// Builds the vault URI of a vault-relative path with `/` separators.
pub fn to_vault_uri(relative_path: &str) -> String {
    let mut uri = String::from(VAULT_PREFIX);
    for (i, segment) in relative_path.split('/').filter(|s| !s.is_empty()).enumerate() {
        if i > 0 {
            uri.push('/');
        }
        for byte in segment.bytes() {
            match byte {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                    uri.push(char::from(byte))
                }
                _ => uri.push_str(&format!("%{byte:02X}")),
            }
        }
    }
    uri
}

/// Returns the vault-relative path a vault URI names, ignoring any fragment or query.
///
/// Returns `None` for other schemes and for malformed percent-encoding.
pub fn from_vault_uri(uri: &str) -> Option<String> {
    let rest = uri.strip_prefix(VAULT_PREFIX)?;
    let path = rest.split(['#', '?']).next().unwrap_or(rest);
    let mut bytes = Vec::with_capacity(path.len());
    let mut input = path.bytes();
    while let Some(byte) = input.next() {
        if byte != b'%' {
            bytes.push(byte);
            continue;
        }
        let hex = [input.next()?, input.next()?];
        bytes.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
    }
    String::from_utf8(bytes).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_paths_with_spaces_and_unicode() {
        let path = "data/my file é #1.json";
        let uri = to_vault_uri(path);
        assert_eq!(uri, "vault:///data/my%20file%20%C3%A9%20%231.json");
        assert_eq!(from_vault_uri(&uri).as_deref(), Some(path));
    }

    #[test]
    fn drops_fragments_and_rejects_other_schemes() {
        assert_eq!(from_vault_uri("vault:///a/b.json#/$defs/x").as_deref(), Some("a/b.json"));
        assert_eq!(from_vault_uri("https://example.com/a.json"), None);
        assert_eq!(from_vault_uri("vault:///bad%zz"), None);
    }
}
