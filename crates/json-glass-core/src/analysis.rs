//! Runs every applicable check on one document and decides which schema applies to it.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::cst::{self, LineIndex};
use crate::problem::{Problem, Severity, Source};
use crate::schema::{self, SchemaInput};
use crate::uri::{Fetch, from_vault_uri, to_vault_uri};
use crate::vault::{CONFIG_DIR, Vault};
use crate::{glob, jsonld};

/// Most vault files scanned when indexing schemas by `$id`.
const MAX_INDEXED_FILES: usize = 2_000;
/// Largest file considered when indexing schemas by `$id` (4 MiB).
const MAX_INDEXED_BYTES: u64 = 4 * 1024 * 1024;

/// One schema association: files matching any glob validate against `schema`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaRule {
    /// Globs over vault-relative paths (`*`, `**`, `?`); a glob without `/` matches file names.
    pub file_match: Vec<String>,
    /// Vault-relative path of the schema file.
    pub schema: String,
}

/// The vault's settings, stored as `.json-glass/config.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultConfig {
    /// Schema associations, first match wins.
    #[serde(default)]
    pub schemas: Vec<SchemaRule>,
    /// Remote JSON-LD context or schema URLs mapped to vault-relative local copies.
    #[serde(default)]
    pub contexts: HashMap<String, String>,
}

impl VaultConfig {
    /// Vault-relative path of the settings file.
    pub fn path() -> String {
        format!("{CONFIG_DIR}/config.json")
    }

    /// Reads the settings from disk; a missing or unreadable file gives the defaults.
    ///
    /// A malformed file is reported in the returned message so the UI can say so, and the
    /// defaults are used, rather than blocking all validation.
    pub fn load_from_disk(vault: &Vault) -> (Self, Option<String>) {
        let Ok(text) = vault.read_file(&Self::path()) else { return (Self::default(), None) };
        match serde_json::from_str(&text) {
            Ok(config) => (config, None),
            Err(error) => {
                (Self::default(), Some(format!("{} is not valid and was ignored: {error}", Self::path())))
            }
        }
    }

    /// Checks that every rule and mapping can be used, before the settings are saved.
    ///
    /// Each schema rule needs at least one pattern and a schema path; each mapping needs an
    /// absolute URL and a file. Paths must be vault-relative. Files are not required to exist:
    /// a missing one is reported when a document is validated.
    ///
    /// # Errors
    ///
    /// Returns one sentence per unusable entry, joined by spaces.
    pub fn validate(&self) -> Result<(), String> {
        let rule_errors = self.schemas.iter().enumerate().flat_map(|(i, rule)| rule_errors(i + 1, rule));
        let context_errors = self.contexts.iter().flat_map(|(url, path)| context_errors(url, path));
        let mut errors: Vec<String> = rule_errors.collect();
        let mut sorted_context_errors: Vec<String> = context_errors.collect();
        sorted_context_errors.sort();
        errors.extend(sorted_context_errors);
        if errors.is_empty() { Ok(()) } else { Err(errors.join(" ")) }
    }

    /// Writes the settings to disk.
    ///
    /// # Errors
    ///
    /// Returns a message for the owner when the file cannot be written.
    pub fn save_to_disk(&self, vault: &Vault) -> Result<(), String> {
        let text = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        vault.write_file(&Self::path(), &format!("{text}\n")).map_err(|e| e.to_string())
    }

    /// Returns the schema path of the first rule matching `path`.
    pub fn schema_for(&self, path: &str) -> Option<&str> {
        self.schemas
            .iter()
            .find(|rule| rule.file_match.iter().any(|pattern| glob::matches(pattern, path)))
            .map(|rule| rule.schema.as_str())
    }

    /// Associates exactly `path` with `schema`, replacing an earlier exact association.
    pub fn associate(&mut self, path: &str, schema: &str) {
        self.dissociate(path);
        self.schemas.insert(0, SchemaRule { file_match: vec![path.to_owned()], schema: schema.to_owned() });
    }

    /// Removes the exact association of `path`, leaving glob rules alone.
    pub fn dissociate(&mut self, path: &str) {
        self.schemas.retain(|rule| rule.file_match != [path.to_owned()]);
    }
}

/// Describes what makes schema rule number `number` (1-based) unusable.
fn rule_errors(number: usize, rule: &SchemaRule) -> Vec<String> {
    let mut errors = Vec::new();
    if rule.file_match.is_empty() || rule.file_match.iter().any(|p| p.trim().is_empty()) {
        errors.push(format!("Schema rule {number} needs at least one file pattern and no empty ones."));
    }
    if let Some(problem) = path_error(&rule.schema) {
        errors.push(format!("Schema rule {number}: {problem}"));
    }
    errors
}

/// Describes what makes the mapping of `url` to `path` unusable.
fn context_errors(url: &str, path: &str) -> Vec<String> {
    let mut errors = Vec::new();
    if !url.contains("://") || url.trim() != url {
        errors
            .push(format!("\"{url}\" is not an absolute URL; mappings are for remote contexts and schemas."));
    }
    if let Some(problem) = path_error(path) {
        errors.push(format!("The mapping for {url}: {problem}"));
    }
    errors
}

/// Returns why `path` is not a usable vault-relative file path, or `None` when it is.
fn path_error(path: &str) -> Option<String> {
    if path.trim().is_empty() {
        return Some("choose a file.".to_owned());
    }
    let climbs = path.split(['/', '\\']).any(|segment| segment == "..");
    if path.starts_with(['/', '\\']) || path.contains(':') || climbs {
        return Some(format!("\"{path}\" must be a path inside the vault, such as schemas/person.json."));
    }
    None
}

/// Serves documents to the validators from the vault only. Never touches the network.
pub struct VaultFetch {
    vault: Vault,
    config: VaultConfig,
    /// Lazily built map from a schema's `$id` to its vault path.
    ids: OnceLock<HashMap<String, String>>,
}

impl VaultFetch {
    /// Creates a fetcher over `vault` using the mappings in `config`.
    pub fn new(vault: Vault, config: VaultConfig) -> Self {
        Self { vault, config, ids: OnceLock::new() }
    }

    /// Returns the vault path that holds the document identified by `uri`, if any.
    ///
    /// Builds the `$id` index from disk on first use.
    pub fn local_path(&self, uri: &str) -> Option<String> {
        let bare = uri.split('#').next().unwrap_or(uri);
        if let Some(path) = from_vault_uri(bare) {
            return Some(path);
        }
        if let Some(path) = self.config.contexts.get(bare).or_else(|| self.config.contexts.get(uri)) {
            return Some(path.clone());
        }
        self.ids
            .get_or_init(|| index_schema_ids_from_disk(&self.vault))
            .get(bare.trim_end_matches('#'))
            .cloned()
    }
}

impl Fetch for VaultFetch {
    fn fetch(&self, uri: &str) -> Result<String, String> {
        let Some(path) = self.local_path(uri) else {
            return Err(format!(
                "JSON Glass works offline and does not download {uri}. Save a copy in the vault and map the URL to it under \"contexts\" in {}",
                VaultConfig::path()
            ));
        };
        self.vault.read_file(&path).map_err(|e| e.to_string())
    }
}

/// Reads the vault's JSON files from disk and maps each top-level `$id` (or `id`) to its path.
fn index_schema_ids_from_disk(vault: &Vault) -> HashMap<String, String> {
    let mut ids = HashMap::new();
    let Ok(listing) = vault.list() else { return ids };
    let candidates = listing.entries.into_iter().filter(|e| !e.is_dir && e.size <= MAX_INDEXED_BYTES);
    for entry in candidates.take(MAX_INDEXED_FILES) {
        let Ok(text) = vault.read_file(&entry.path) else { continue };
        let Ok(value) = serde_json::from_str::<Value>(&text) else { continue };
        let id = value.get("$id").or_else(|| value.get("id")).and_then(Value::as_str);
        if let Some(id) = id {
            ids.entry(id.trim_end_matches('#').to_owned()).or_insert(entry.path);
        }
    }
    ids
}

/// How the schema used for a document was chosen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SchemaOrigin {
    /// The document is itself a schema and was checked against its meta-schema.
    MetaSchema,
    /// The document's own `$schema` property names the schema.
    Declared,
    /// A rule in the vault settings matched the document's path.
    Associated,
}

/// The schema a document was validated against.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaUse {
    /// How the schema was chosen.
    pub origin: SchemaOrigin,
    /// What to show the owner: a vault path or the meta-schema URL.
    pub label: String,
    /// Vault path of the schema file, when it is one (so the UI can open it).
    pub path: Option<String>,
}

/// Everything the checks found out about one document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    /// All problems, ordered by position.
    pub problems: Vec<Problem>,
    /// `true` when the text is well-formed JSON.
    pub valid_json: bool,
    /// The schema that was applied, if any.
    pub schema: Option<SchemaUse>,
    /// `true` when JSON-LD validation ran.
    pub json_ld: bool,
}

/// Checks `text`, the content of the vault file at `path` (saved or not).
///
/// Runs, in order: syntax, duplicate keys, JSON Schema (meta-schema, declared `$schema`, or
/// an association from `config`), and JSON-LD for `.jsonld` files and documents with a
/// top-level `@context`. Later checks are skipped when the text is not well-formed.
pub fn analyze(vault: &Vault, config: &VaultConfig, path: &str, text: &str) -> Analysis {
    let index = LineIndex::new(text);
    let root = match cst::parse(text) {
        Ok(root) => root,
        Err(error) => {
            let problems = vec![index.syntax_problem(&error)];
            return Analysis { problems, valid_json: false, schema: None, json_ld: false };
        }
    };
    let mut problems = cst::duplicate_key_problems(&root, &index);
    let fetch = Arc::new(VaultFetch::new(vault.clone(), config.clone()));
    let value = serde_json::from_str::<Value>(text).unwrap_or(Value::Null);
    let (schema_use, schema_problems) = check_schema(vault, config, path, text, &value, &fetch);
    problems.extend(schema_problems);
    let json_ld = path.to_lowercase().ends_with(".jsonld") || jsonld::has_context(&root);
    if json_ld {
        problems.extend(jsonld::validate(text, Some(&to_vault_uri(path)), fetch));
    }
    problems.sort_by_key(|p| p.start.map(|s| s.offset));
    Analysis { problems, valid_json: true, schema: schema_use, json_ld }
}

/// Chooses the schema for a document and validates against it.
fn check_schema(
    vault: &Vault,
    config: &VaultConfig,
    path: &str,
    text: &str,
    value: &Value,
    fetch: &Arc<VaultFetch>,
) -> (Option<SchemaUse>, Vec<Problem>) {
    if schema::is_schema_document(value) {
        let label = value.get("$schema").and_then(Value::as_str).unwrap_or_default().to_owned();
        let used = SchemaUse { origin: SchemaOrigin::MetaSchema, label, path: None };
        return (Some(used), schema::validate_schema_document(text));
    }
    let declared = match value.get("$schema").and_then(Value::as_str) {
        Some(reference) => match resolve_declared(path, reference, fetch) {
            Ok(found) => found,
            Err(problem) => return (None, vec![*problem]),
        },
        None => None,
    };
    let associated = || config.schema_for(path).map(|found| (SchemaOrigin::Associated, found.to_owned()));
    let chosen = declared.map(|found| (SchemaOrigin::Declared, found)).or_else(associated);
    let Some((origin, schema_path)) = chosen else { return (None, Vec::new()) };
    let used = SchemaUse { origin, label: schema_path.clone(), path: Some(schema_path.clone()) };
    let schema_text = match vault.read_file(&schema_path) {
        Ok(schema_text) => schema_text,
        Err(error) => {
            let message = format!("The schema for this file could not be read: {error}");
            return (
                Some(used),
                vec![Problem::new(Severity::Error, Source::Schema, "schema/unusable", message)],
            );
        }
    };
    let input =
        SchemaInput { text: &schema_text, base_uri: &to_vault_uri(&schema_path), label: &schema_path };
    let fetch: Arc<dyn Fetch> = Arc::clone(fetch) as Arc<dyn Fetch>;
    (Some(used), schema::validate(text, &input, fetch))
}

/// Maps a document's `$schema` value to a vault path.
///
/// A relative reference resolves against the document's folder. An absolute URL is looked up
/// among the vault's schemas by `$id` and in the `contexts` mappings. Returns `Ok(None)` for
/// an empty reference, and an informational problem when the schema is not in the vault.
fn resolve_declared(path: &str, reference: &str, fetch: &VaultFetch) -> Result<Option<String>, Box<Problem>> {
    if reference.is_empty() {
        return Ok(None);
    }
    if !reference.contains("://") {
        let folder = path.rsplit_once('/').map_or("", |(folder, _)| folder);
        return Ok(Some(normalise_relative(folder, reference.split('#').next().unwrap_or(reference))));
    }
    fetch.local_path(reference).map(Some).ok_or_else(|| {
        let message = format!(
            "This file declares the schema {reference}, which is not in the vault. JSON Glass works offline, so the file was not validated against it. Save the schema in the vault (its $id is matched automatically) or associate a schema with this file."
        );
        let problem = Problem::new(Severity::Info, Source::Schema, "schema/not-available", message);
        Box::new(problem.at("/$schema").about(reference))
    })
}

/// Joins `reference` onto `folder`, resolving `.` and `..` without leaving the vault root.
fn normalise_relative(folder: &str, reference: &str) -> String {
    let mut parts: Vec<&str> = folder.split('/').filter(|s| !s.is_empty()).collect();
    for segment in reference.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// Builds a vault with a schema, a context and a settings file.
    fn sample() -> (tempfile::TempDir, Vault, VaultConfig) {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("schemas")).unwrap();
        fs::create_dir_all(dir.path().join("data")).unwrap();
        fs::create_dir_all(dir.path().join(".json-glass")).unwrap();
        let schema = r#"{"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://example.org/person.schema.json","type":"object","required":["name"],"properties":{"name":{"type":"string"}}}"#;
        fs::write(dir.path().join("schemas/person.schema.json"), schema).unwrap();
        fs::write(
            dir.path().join("schemas/ctx.jsonld"),
            r#"{"@context":{"name":"http://xmlns.com/foaf/0.1/name"}}"#,
        )
        .unwrap();
        let config = r#"{"schemas":[{"fileMatch":["data/*.json"],"schema":"schemas/person.schema.json"}],"contexts":{"https://example.org/ctx":"schemas/ctx.jsonld"}}"#;
        fs::write(dir.path().join(".json-glass/config.json"), config).unwrap();
        let vault = Vault::open(dir.path()).unwrap();
        let (config, warning) = VaultConfig::load_from_disk(&vault);
        assert_eq!(warning, None);
        (dir, vault, config)
    }

    /// Returns `(code, line)` for each problem.
    fn codes(analysis: &Analysis) -> Vec<(&str, u32)> {
        analysis.problems.iter().map(|p| (p.code.as_str(), p.start.map_or(0, |s| s.line))).collect()
    }

    #[test]
    fn syntax_errors_stop_further_checks() {
        let (_dir, vault, config) = sample();
        let analysis = analyze(&vault, &config, "data/a.json", "{\n  \"name\": 1,\n}");
        assert!(!analysis.valid_json);
        assert_eq!(codes(&analysis), [("syntax/invalid", 3)]);
        assert_eq!(analysis.schema, None);
    }

    #[test]
    fn associated_schema_applies_by_glob() {
        let (_dir, vault, config) = sample();
        let analysis = analyze(&vault, &config, "data/a.json", "{\n  \"name\": 1\n}");
        assert_eq!(codes(&analysis), [("schema/type", 2)]);
        let used = analysis.schema.unwrap();
        assert_eq!(used.origin, SchemaOrigin::Associated);
        assert_eq!(used.path.as_deref(), Some("schemas/person.schema.json"));
        assert_eq!(analyze(&vault, &config, "other/a.json", "{}").schema, None);
    }

    #[test]
    fn declared_relative_schema_wins_over_association() {
        let (dir, vault, config) = sample();
        fs::write(dir.path().join("data/strict.json"), r#"{"maxProperties":0}"#).unwrap();
        let analysis = analyze(&vault, &config, "data/a.json", r#"{"$schema":"./strict.json"}"#);
        assert_eq!(codes(&analysis), [("schema/maxProperties", 1)]);
        assert_eq!(analysis.schema.unwrap().origin, SchemaOrigin::Declared);
    }

    #[test]
    fn declared_url_is_matched_to_a_vault_schema_by_id() {
        let (_dir, vault, config) = sample();
        let text = r#"{"$schema":"https://example.org/person.schema.json","name":5}"#;
        let analysis = analyze(&vault, &config, "elsewhere.json", text);
        assert_eq!(codes(&analysis), [("schema/type", 1)]);
        assert_eq!(analysis.schema.unwrap().path.as_deref(), Some("schemas/person.schema.json"));
    }

    #[test]
    fn unknown_declared_url_is_an_info_not_an_error() {
        let (_dir, vault, config) = sample();
        let analysis = analyze(&vault, &config, "x.json", r#"{"$schema":"https://nowhere.example/s.json"}"#);
        assert_eq!(codes(&analysis), [("schema/not-available", 0)]);
        assert_eq!(analysis.problems[0].severity, Severity::Info);
        assert_eq!(analysis.problems[0].resource.as_deref(), Some("https://nowhere.example/s.json"));
    }

    #[test]
    fn a_declared_schema_url_can_be_mapped_like_a_context() {
        let (_dir, vault, mut config) = sample();
        config.contexts.insert("https://nowhere.example/s.json".into(), "schemas/person.schema.json".into());
        let analysis = analyze(&vault, &config, "x.json", r#"{"$schema":"https://nowhere.example/s.json"}"#);
        assert_eq!(codes(&analysis), [("schema/required", 1)]);
        assert_eq!(analysis.schema.unwrap().path.as_deref(), Some("schemas/person.schema.json"));
    }

    #[test]
    fn schema_documents_are_meta_validated() {
        let (_dir, vault, config) = sample();
        let text = r#"{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"nope"}"#;
        let analysis = analyze(&vault, &config, "schemas/new.json", text);
        assert_eq!(analysis.schema.unwrap().origin, SchemaOrigin::MetaSchema);
        assert_eq!(analysis.problems.len(), 1);
    }

    #[test]
    fn missing_schema_file_is_reported() {
        let (_dir, vault, mut config) = sample();
        config.associate("x.json", "schemas/gone.json");
        let analysis = analyze(&vault, &config, "x.json", "{}");
        assert_eq!(codes(&analysis), [("schema/unusable", 0)]);
    }

    #[test]
    fn json_ld_runs_for_contexts_and_uses_mapped_remote_contexts() {
        let (_dir, vault, config) = sample();
        let text = "{\n  \"@context\": \"https://example.org/ctx\",\n  \"name\": \"Ada\",\n  \"nmae\": 1\n}";
        let analysis = analyze(&vault, &config, "doc.json", text);
        assert!(analysis.json_ld);
        assert_eq!(codes(&analysis), [("json-ld/undefined-term", 4)]);
        assert!(!analyze(&vault, &config, "plain.json", "{}").json_ld);
        assert!(analyze(&vault, &config, "plain.jsonld", "{}").json_ld);
    }

    #[test]
    fn unmapped_remote_context_warns_and_names_the_url() {
        let (_dir, vault, mut config) = sample();
        config.contexts.clear();
        let text = r#"{"@context":"https://example.org/ctx","name":"Ada"}"#;
        let analysis = analyze(&vault, &config, "doc.json", text);
        assert_eq!(codes(&analysis), [("json-ld/context-unavailable", 1)]);
        let problem = &analysis.problems[0];
        assert_eq!(problem.severity, Severity::Warning);
        assert_eq!(problem.resource.as_deref(), Some("https://example.org/ctx"));
        assert!(problem.message.contains("\"contexts\" in .json-glass/config.json"));
    }

    #[test]
    fn mapping_to_a_missing_file_also_names_the_url() {
        let (_dir, vault, mut config) = sample();
        config.contexts.insert("https://example.org/ctx".into(), "schemas/gone.jsonld".into());
        let text = r#"{"@context":"https://example.org/ctx","name":"Ada"}"#;
        let analysis = analyze(&vault, &config, "doc.json", text);
        assert_eq!(analysis.problems[0].code, "json-ld/context-unavailable");
        assert_eq!(analysis.problems[0].resource.as_deref(), Some("https://example.org/ctx"));
    }

    #[test]
    fn usable_settings_validate() {
        let (_dir, _vault, config) = sample();
        assert_eq!(config.validate(), Ok(()));
        assert_eq!(VaultConfig::default().validate(), Ok(()));
    }

    #[test]
    fn unusable_settings_are_refused_with_reasons() {
        let mut config = VaultConfig::default();
        config.schemas.push(SchemaRule { file_match: vec![], schema: "s.json".into() });
        config.schemas.push(SchemaRule { file_match: vec!["*.json".into()], schema: "../out.json".into() });
        config.contexts.insert("ctx.jsonld".into(), "ctx.jsonld".into());
        config.contexts.insert("https://example.org/a".into(), String::new());
        let error = config.validate().unwrap_err();
        assert!(error.contains("Schema rule 1 needs at least one file pattern"), "{error}");
        assert!(error.contains("Schema rule 2: \"../out.json\" must be a path inside the vault"), "{error}");
        assert!(error.contains("\"ctx.jsonld\" is not an absolute URL"), "{error}");
        assert!(error.contains("The mapping for https://example.org/a: choose a file."), "{error}");
    }

    #[test]
    fn duplicate_keys_are_reported_alongside_other_checks() {
        let (_dir, vault, config) = sample();
        let analysis = analyze(&vault, &config, "data/a.json", r#"{"name":"a","name":"b"}"#);
        assert_eq!(codes(&analysis), [("syntax/duplicate-key", 1)]);
    }

    #[test]
    fn associations_can_be_added_removed_and_saved() {
        let (_dir, vault, mut config) = sample();
        config.associate("other/a.json", "schemas/person.schema.json");
        config.associate("other/a.json", "schemas/person.schema.json");
        assert_eq!(config.schemas.len(), 2);
        assert_eq!(config.schema_for("other/a.json"), Some("schemas/person.schema.json"));
        config.save_to_disk(&vault).unwrap();
        assert_eq!(VaultConfig::load_from_disk(&vault).0, config);
        config.dissociate("other/a.json");
        assert_eq!(config.schema_for("other/a.json"), None);
        assert_eq!(config.schemas.len(), 1);
    }

    #[test]
    fn malformed_settings_fall_back_to_defaults_with_a_warning() {
        let (dir, vault, _config) = sample();
        fs::write(dir.path().join(".json-glass/config.json"), "{oops").unwrap();
        let (config, warning) = VaultConfig::load_from_disk(&vault);
        assert_eq!(config, VaultConfig::default());
        assert!(warning.unwrap().contains("not valid"));
    }

    #[test]
    fn relative_references_cannot_climb_out_of_the_vault() {
        assert_eq!(normalise_relative("a/b", "../../../x.json"), "x.json");
        assert_eq!(normalise_relative("a/b", "./c/../d.json"), "a/b/d.json");
    }
}
