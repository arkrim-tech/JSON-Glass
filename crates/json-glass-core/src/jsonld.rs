//! JSON-LD 1.1 validation by running the standard expansion algorithm offline.
//!
//! A document is valid JSON-LD when expansion succeeds. On top of that, terms that no
//! `@context` defines are reported as warnings, because processors silently drop them and
//! that is the most common JSON-LD authoring mistake. IRIs in a well-known vocabulary's
//! namespace that the vocabulary does not define are warned about too (see [`crate::terms`]).

use std::collections::BTreeSet;
use std::sync::Arc;

use json_ld::algorithms::JsonLdExpansionPolicy;
use json_ld::json_syntax::tracing::{JsonFragmentPathSegment, JsonObjectEntryPart};
use json_ld::json_syntax::{JsonParse, JsonValue};
use json_ld::rdf_syntax::{Iri, IriBuf};
use json_ld::{
    JsonLdDocument, JsonLdDocumentForm, JsonLdError, JsonLdLoadError, JsonLdLoader, JsonLdLocatedError,
    JsonLdOptions, JsonLdProcessor,
};

use crate::cst::{self, Kind, LineIndex, Node, Span, escape_pointer_token};
use crate::problem::{Problem, Severity, Source};
use crate::terms;
use crate::uri::Fetch;

/// Contexts shipped with the application, so the vocabularies they define validate offline:
/// schema.org, the W3ID security vocabulary (v2 imports v1) and OAPR v1.
const BUNDLED_CONTEXTS: &[(&str, &str)] = &[
    ("schema.org", include_str!("../contexts/schema.org.jsonld")),
    ("schema.org/docs/jsonldcontext.jsonld", include_str!("../contexts/schema.org.jsonld")),
    ("w3id.org/security/v1", include_str!("../contexts/security-v1.jsonld")),
    ("w3id.org/security/v2", include_str!("../contexts/security-v2.jsonld")),
    ("authenticmemory.org/ns/oapr/v1/oapr.jsonld", include_str!("../contexts/oapr-v1.jsonld")),
];

/// Returns the bundled context for `url`, ignoring `http`/`https` and a trailing slash.
pub fn bundled_context(url: &str) -> Option<&'static str> {
    let bare = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://"))?;
    let bare = bare.trim_end_matches('/');
    BUNDLED_CONTEXTS.iter().find(|(key, _)| *key == bare).map(|(_, text)| *text)
}

/// Returns `true` when the document's top level carries an `@context`.
pub fn has_context(root: &Node) -> bool {
    match &root.kind {
        Kind::Object(members) => members.iter().any(|m| m.key == "@context"),
        Kind::Array(items) => items
            .iter()
            .any(|item| matches!(&item.kind, Kind::Object(m) if m.iter().any(|m| m.key == "@context"))),
        _ => false,
    }
}

/// Loads remote contexts through the host's [`Fetch::fetch_context`].
struct ContextLoader(Arc<dyn Fetch>);

/// The reason a context could not be loaded, as text for the owner.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
struct LoadFailure(String);

impl JsonLdLoader for ContextLoader {
    fn load(&self, url: &Iri) -> Result<JsonLdDocument, JsonLdLoadError> {
        let fail = |reason: String| JsonLdLoadError::new(url.to_owned(), LoadFailure(reason));
        let text = self.0.fetch_context(url.as_str()).map_err(fail)?;
        let (value, _) =
            JsonValue::parse_str(&text).map_err(|e| fail(format!("it is not valid JSON ({e})")))?;
        Ok(JsonLdDocument::new(Some(url.to_owned()), None, value))
    }
}

/// Validates `text` as JSON-LD 1.1.
///
/// `document_uri` is the base IRI for relative references, normally the file's vault URI.
/// Returns no problems when `text` is not valid JSON: the syntax check reports that.
/// Expansion stops at the first error, so at most one error is returned; undefined-term
/// warnings are only computed for documents that expand.
pub fn validate(text: &str, document_uri: Option<&str>, fetch: Arc<dyn Fetch>) -> Vec<Problem> {
    let Ok(root) = cst::parse(text) else { return Vec::new() };
    let Ok((value, _)) = JsonValue::parse_str(text) else { return Vec::new() };
    let base = document_uri.and_then(|uri| IriBuf::new(uri.to_owned()).ok());
    let document = JsonLdDocument::new(base.clone(), None, value);
    let loader = ContextLoader(Arc::clone(&fetch));
    let index = LineIndex::new(text);
    let relaxed =
        JsonLdOptions { expansion_policy: JsonLdExpansionPolicy::Relaxed, ..JsonLdOptions::default() };
    match document.expand_with(&loader, relaxed) {
        Ok(expanded) => {
            let expanded = expanded.to_json();
            let mut problems = undefined_term_problems(&expanded, &root, &index);
            problems.extend(terms::problems(&expanded, text, &root, &index, base.as_deref(), fetch.as_ref()));
            problems.sort_by_key(|p| p.start.map(|s| s.offset));
            problems
        }
        Err(error) => vec![expansion_problem(&error, base.as_deref(), &root, &index)],
    }
}

/// Turns an expansion failure into one located problem.
fn expansion_problem(
    error: &JsonLdLocatedError,
    base: Option<&Iri>,
    root: &Node,
    index: &LineIndex<'_>,
) -> Problem {
    let frame = error
        .location
        .iter()
        .find(|f| f.file.form == JsonLdDocumentForm::Original && f.file.iri.as_deref() == base);
    let (pointer, span) = match frame {
        Some(frame) => resolve_fragment(root, &frame.fragment),
        None => context_fallback(root),
    };
    let foreign = error.location.iter().filter_map(|f| f.file.iri.as_deref()).find(|iri| Some(*iri) != base);
    let problem = match &error.value {
        JsonLdError::ContextLoadingFailed(load) => unavailable_problem(load),
        other => invalid_problem(other, foreign),
    };
    index.locate(problem.at(pointer), span)
}

/// Builds the warning for a context that could not be loaded.
fn unavailable_problem(load: &JsonLdLoadError) -> Problem {
    let message = format!(
        "The context {} could not be loaded: {}. JSON-LD validation of this document was skipped.",
        load.target, load.cause
    );
    Problem::new(Severity::Warning, Source::JsonLd, "json-ld/context-unavailable", message)
        .about(load.target.as_str())
}

/// Builds the error for a document that violates JSON-LD 1.1.
fn invalid_problem(error: &JsonLdError, foreign: Option<&Iri>) -> Problem {
    let spec_code = error.code().as_str().to_owned();
    let place = foreign.map(|iri| format!(" (raised while processing {iri})")).unwrap_or_default();
    let message = format!("{error}{place}. JSON-LD 1.1 error code: \"{spec_code}\".");
    let slug = spec_code.replace('@', "").split_whitespace().collect::<Vec<_>>().join("-");
    Problem::new(Severity::Error, Source::JsonLd, &format!("json-ld/{slug}"), message)
}

/// Follows a processor fragment path through the document, as far as it matches.
///
/// The processor normalises some shapes (a single `@context` is treated as a one-item
/// array), so a segment that does not match the source is skipped instead of failing.
fn resolve_fragment(root: &Node, fragment: &[JsonFragmentPathSegment]) -> (String, Span) {
    let mut node = root;
    let mut pointer = String::new();
    let mut span = root.span;
    for segment in fragment {
        match (segment, &node.kind) {
            (JsonFragmentPathSegment::ObjectEntry(key, occurrence, part), Kind::Object(members)) => {
                let Some(member) = members.iter().filter(|m| &m.key == key).nth(*occurrence) else { break };
                pointer.push('/');
                pointer.push_str(&escape_pointer_token(key));
                node = &member.value;
                span = if *part == JsonObjectEntryPart::Key { member.key_span } else { node.span };
            }
            (JsonFragmentPathSegment::ArrayItem(i), Kind::Array(items)) => {
                let Some(item) = items.get(*i) else { break };
                pointer.push_str(&format!("/{i}"));
                node = item;
                span = node.span;
            }
            _ => {}
        }
    }
    (pointer, span)
}

/// Locates an error that arose outside the document on its `@context`, or on its start.
fn context_fallback(root: &Node) -> (String, Span) {
    match cst::locate_pointer(root, "/@context") {
        Some(located) => ("/@context".to_owned(), located.key.unwrap_or(located.value)),
        None => (String::new(), Span { start: root.span.start, end: root.span.start + 1 }),
    }
}

/// Reports each use of a term that expansion could not map to an IRI.
fn undefined_term_problems(expanded: &JsonValue, root: &Node, index: &LineIndex<'_>) -> Vec<Problem> {
    let mut undefined = BTreeSet::new();
    collect_undefined_terms(expanded, &mut undefined);
    if undefined.is_empty() {
        return Vec::new();
    }
    let mut problems = Vec::new();
    let mut stack = vec![(root, String::new())];
    while let Some((node, pointer)) = stack.pop() {
        match &node.kind {
            Kind::Object(members) => {
                for member in members.iter().filter(|m| m.key != "@context") {
                    let child = format!("{pointer}/{}", escape_pointer_token(&member.key));
                    if undefined.contains(member.key.as_str()) {
                        problems.push(
                            index.locate(undefined_term(&member.key).at(child.clone()), member.key_span),
                        );
                    }
                    stack.push((&member.value, child));
                }
            }
            Kind::Array(items) => {
                stack.extend(items.iter().enumerate().map(|(i, item)| (item, format!("{pointer}/{i}"))));
            }
            _ => {}
        }
    }
    problems.sort_by_key(|p| p.start.map(|s| s.offset));
    problems
}

/// Builds the warning for one use of an undefined term.
fn undefined_term(term: &str) -> Problem {
    let message = format!(
        "\"{term}\" is not defined by the @context, so JSON-LD processors ignore this property. Define the term, set @vocab, or use a full IRI."
    );
    Problem::new(Severity::Warning, Source::JsonLd, "json-ld/undefined-term", message)
}

/// Collects the keys of a relaxed expansion that are neither keywords nor IRIs.
///
/// Expansion turns every defined term into an IRI or blank node identifier, both of which
/// contain `:`. A surviving key without one is a term nothing defines.
///
/// A JSON literal (a value object typed `@json`) is opaque data, not JSON-LD, so its
/// contents are not searched.
fn collect_undefined_terms(value: &JsonValue, undefined: &mut BTreeSet<String>) {
    let mut stack = vec![value];
    while let Some(value) = stack.pop() {
        match value {
            JsonValue::Array(items) => stack.extend(items.iter()),
            JsonValue::Object(object) => {
                let json_literal = object.entries().iter().any(|(key, child)| {
                    key.as_str() == "@type" && matches!(child, JsonValue::String(s) if s.as_str() == "@json")
                });
                if json_literal {
                    continue;
                }
                for (key, child) in object.entries() {
                    let key = key.as_str();
                    if !key.starts_with('@') && !key.contains(':') {
                        undefined.insert(key.to_owned());
                    }
                    stack.push(child);
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::uri::NoFetch;

    /// Validates `text` as `vault:///doc.jsonld` with nothing fetchable.
    fn check(text: &str) -> Vec<Problem> {
        validate(text, Some("vault:///doc.jsonld"), Arc::new(NoFetch))
    }

    /// A [`Fetch`] serving one local context file.
    struct LocalContext;

    impl Fetch for LocalContext {
        fn fetch(&self, uri: &str) -> Result<String, String> {
            if uri == "vault:///ctx/people.jsonld" {
                return Ok(r#"{"@context":{"name":"http://xmlns.com/foaf/0.1/name"}}"#.to_owned());
            }
            Err(format!("{uri} is not in the vault"))
        }
    }

    #[test]
    fn valid_document_with_inline_context_has_no_problems() {
        let text = r#"{"@context":{"name":"http://xmlns.com/foaf/0.1/name"},"@id":"https://example.org/a","name":"Ada"}"#;
        assert_eq!(check(text), []);
    }

    #[test]
    fn bundled_schema_org_context_validates_offline() {
        let text = r#"{"@context":"https://schema.org","@type":"Person","name":"Ada","jobTitle":"Engineer"}"#;
        assert_eq!(check(text), []);
        assert!(bundled_context("http://schema.org/").is_some());
        assert!(bundled_context("https://w3id.org/security/v2").is_some());
        assert!(bundled_context("https://authenticmemory.org/ns/oapr/v1/oapr.jsonld").is_some());
        assert!(bundled_context("https://www.w3.org/ns/activitystreams").is_none());
        assert!(bundled_context("https://example.org/ctx").is_none());
    }

    #[test]
    fn undefined_terms_are_warned_on_their_keys_but_context_is_skipped() {
        let text = "{\n  \"@context\": {\"name\": \"http://xmlns.com/foaf/0.1/name\"},\n  \"name\": \"Ada\",\n  \"nmae\": \"typo\",\n  \"knows\": [{\"nmae\": 1}]\n}";
        let problems = check(text);
        let summary: Vec<_> = problems
            .iter()
            .map(|p| (p.code.as_str(), p.pointer.as_deref().unwrap(), p.start.unwrap().line))
            .collect();
        assert_eq!(
            summary,
            [
                ("json-ld/undefined-term", "/nmae", 4),
                ("json-ld/undefined-term", "/knows", 5),
                ("json-ld/undefined-term", "/knows/0/nmae", 5)
            ]
        );
        assert!(problems.iter().all(|p| p.severity == Severity::Warning));
    }

    #[test]
    fn keys_inside_json_literals_are_not_undefined_terms() {
        let text = r#"{"@context":{"data":{"@id":"http://example.org/data","@type":"@json"}},"data":{"plain":1,"nested":[{"deep":true}]},"typo":2}"#;
        let pointers: Vec<_> = check(text).iter().map(|p| p.pointer.clone().unwrap()).collect();
        assert_eq!(pointers, ["/typo"]);
    }

    #[test]
    fn spec_errors_are_located_and_carry_the_spec_code() {
        let text = "{\n  \"@context\": {\"name\": \"http://xmlns.com/foaf/0.1/name\"},\n  \"@id\": 12\n}";
        let problems = check(text);
        assert_eq!(problems.len(), 1);
        assert_eq!(problems[0].severity, Severity::Error);
        assert_eq!(problems[0].code, "json-ld/invalid-id-value");
        assert_eq!(problems[0].pointer.as_deref(), Some("/@id"));
        assert_eq!(problems[0].start.unwrap().line, 3);
        assert!(problems[0].message.contains("invalid @id value"));
    }

    #[test]
    fn invalid_term_definition_points_into_the_context() {
        let text = r#"{"@context":{"bad":{"@id":"http://x/y","@type":12}},"bad":1}"#;
        let problems = check(text);
        assert_eq!(problems.len(), 1);
        assert_eq!(problems[0].severity, Severity::Error);
        assert!(problems[0].pointer.as_deref().unwrap().starts_with("/@context"));
    }

    #[test]
    fn unavailable_remote_context_is_a_warning_on_the_context() {
        let problems = check(r#"{"@context":"https://example.org/ctx.jsonld","name":"x"}"#);
        assert_eq!(problems.len(), 1);
        assert_eq!(problems[0].severity, Severity::Warning);
        assert_eq!(problems[0].code, "json-ld/context-unavailable");
        assert_eq!(problems[0].pointer.as_deref(), Some("/@context"));
        assert!(problems[0].message.contains("https://example.org/ctx.jsonld"));
        assert_eq!(problems[0].resource.as_deref(), Some("https://example.org/ctx.jsonld"));
    }

    #[test]
    fn relative_contexts_load_through_the_fetcher() {
        let text = r#"{"@context":"ctx/people.jsonld","name":"Ada","other":1}"#;
        let problems = validate(text, Some("vault:///doc.jsonld"), Arc::new(LocalContext));
        assert_eq!(problems.len(), 1);
        assert_eq!(problems[0].pointer.as_deref(), Some("/other"));
    }

    #[test]
    fn detects_a_top_level_context() {
        assert!(has_context(&cst::parse(r#"{"@context":{}}"#).unwrap()));
        assert!(has_context(&cst::parse(r#"[{"@context":{}}]"#).unwrap()));
        assert!(!has_context(&cst::parse(r#"{"a":{"@context":{}}}"#).unwrap()));
    }

    #[test]
    fn invalid_json_is_left_to_the_syntax_check() {
        assert_eq!(check("{"), []);
    }
}
