//! Warns about IRIs that a bundled vocabulary does not define, such as a misspelt
//! `prov:wasGeneratedby` (see [`crate::vocabulary`]).
//!
//! JSON-LD accepts any IRI, so a misspelt term in a known namespace expands without error and
//! silently means nothing. The check has two parts:
//!
//! 1. The standard expansion says which IRIs a document really uses as properties, types and
//!    node identifiers. Only those are reported, so the approximations below cannot invent
//!    problems.
//! 2. To point at the text that produced an IRI, the document's top-level `@context` is read
//!    into a simple term map (term → IRI, prefixes, `@vocab`, `@id`/`@vocab` coercion) and the
//!    source is walked with it. Scoped and nested contexts are not modelled; an IRI that cannot
//!    be traced to the source is reported on the `@context` instead.
//!
//! Term definitions in an inline `@context` are checked as well, so a context document itself
//! gets warnings for the IRIs it defines.

use std::collections::{BTreeSet, HashMap};

use json_ld::json_syntax::JsonValue;
use json_ld::rdf_syntax::{Iri, IriBuf, IriRef};
use serde_json::Value;

use crate::cst::{self, Kind, LineIndex, Node, Span, escape_pointer_token};
use crate::problem::{Problem, Severity, Source};
use crate::uri::Fetch;
use crate::vocabulary::{UnknownTerm, unknown_term};

/// How deep remote contexts may import each other, and how far term definitions may chain.
const MAX_DEPTH: usize = 8;

/// The most remote contexts read for one document.
const MAX_CONTEXTS: usize = 32;

/// The problem code for an IRI its vocabulary does not define.
const CODE: &str = "json-ld/unknown-vocabulary-term";

/// One term definition, unexpanded.
#[derive(Debug, Clone, Default)]
struct TermDefinition {
    /// The `@id` as written (or the whole string value), if any.
    id: Option<String>,
    /// The `@type` coercion as written, such as `@id` or `xsd:dateTime`.
    coercion: Option<String>,
}

/// The terms, prefixes and `@vocab` of a document's top-level context.
#[derive(Debug, Default)]
struct ContextMap {
    /// Term definitions by term.
    terms: HashMap<String, TermDefinition>,
    /// The `@vocab` mapping as written.
    vocab: Option<String>,
}

impl ContextMap {
    /// Reads `context` (a URL, an object or an array of them), loading remote contexts
    /// through `fetch`. A context that cannot be loaded is skipped: expansion has already
    /// reported it.
    fn load(context: &Value, base: Option<&Iri>, fetch: &dyn Fetch) -> Self {
        let mut map = Self::default();
        let mut budget = MAX_CONTEXTS;
        map.add(context, base, fetch, 0, &mut budget);
        map
    }

    /// Adds one context value, later definitions replacing earlier ones.
    fn add(
        &mut self,
        context: &Value,
        base: Option<&Iri>,
        fetch: &dyn Fetch,
        depth: usize,
        budget: &mut usize,
    ) {
        if depth > MAX_DEPTH {
            return;
        }
        match context {
            Value::Array(items) => items.iter().for_each(|item| self.add(item, base, fetch, depth, budget)),
            Value::String(reference) if *budget > 0 => {
                *budget -= 1;
                let Some(url) = resolve(reference, base) else { return };
                let Ok(text) = fetch.fetch_context(&url) else { return };
                let Ok(document) = serde_json::from_str::<Value>(&text) else { return };
                if let Some(inner) = document.get("@context") {
                    let inner_base = IriBuf::new(url).ok();
                    self.add(inner, inner_base.as_deref(), fetch, depth + 1, budget);
                }
            }
            Value::Object(members) => members.iter().for_each(|(key, value)| self.define(key, value)),
            Value::Null => *self = Self::default(),
            _ => {}
        }
    }

    /// Records one member of a context object.
    fn define(&mut self, key: &str, value: &Value) {
        if key == "@vocab" {
            self.vocab = value.as_str().map(str::to_owned);
            return;
        }
        if key.starts_with('@') {
            return;
        }
        let definition = match value {
            Value::String(id) => TermDefinition { id: Some(id.clone()), coercion: None },
            Value::Object(members) => TermDefinition {
                id: members.get("@id").and_then(Value::as_str).map(str::to_owned),
                coercion: members.get("@type").and_then(Value::as_str).map(str::to_owned),
            },
            _ => {
                self.terms.remove(key);
                return;
            }
        };
        self.terms.insert(key.to_owned(), definition);
    }

    /// Expands a property or type: a term, a compact IRI, an absolute IRI or a word under
    /// `@vocab`.
    fn vocab_iri(&self, value: &str) -> Option<String> {
        self.expand(value, true, 0)
    }

    /// Expands a node identifier: a compact or absolute IRI. Terms and `@vocab` do not apply.
    fn id_iri(&self, value: &str) -> Option<String> {
        self.expand(value, false, 0)
    }

    /// Returns how `term` coerces its string values, if it defines that.
    fn coercion(&self, term: &str) -> Option<&str> {
        self.terms.get(term).and_then(|definition| definition.coercion.as_deref())
    }

    /// Expands `value` as the JSON-LD IRI expansion algorithm would, as far as this map knows.
    fn expand(&self, value: &str, vocab: bool, depth: usize) -> Option<String> {
        if depth > MAX_DEPTH || value.starts_with('@') {
            return None;
        }
        if vocab && let Some(definition) = self.terms.get(value) {
            return self.definition_iri(value, definition, depth + 1);
        }
        if let Some((prefix, suffix)) = value.split_once(':') {
            if prefix == "_" {
                return None;
            }
            if suffix.starts_with("//") {
                return Some(value.to_owned());
            }
            return match self.terms.get(prefix) {
                Some(definition) => {
                    self.definition_iri(prefix, definition, depth + 1).map(|ns| format!("{ns}{suffix}"))
                }
                None => Some(value.to_owned()),
            };
        }
        let vocab_iri = if vocab { self.vocab.as_deref() } else { None };
        vocab_iri.and_then(|v| self.expand(v, false, depth + 1)).map(|v| format!("{v}{value}"))
    }

    /// Returns the IRI a term definition maps `term` to.
    fn definition_iri(&self, term: &str, definition: &TermDefinition, depth: usize) -> Option<String> {
        match &definition.id {
            Some(id) => self.expand(id, id != term, depth),
            None if term.contains(':') => self.expand(term, false, depth),
            None => {
                self.vocab.as_deref().and_then(|v| self.expand(v, false, depth)).map(|v| format!("{v}{term}"))
            }
        }
    }
}

/// Resolves a context reference against `base`, returning an absolute IRI.
fn resolve(reference: &str, base: Option<&Iri>) -> Option<String> {
    if let Ok(iri) = IriBuf::new(reference.to_owned()) {
        return Some(iri.into_string());
    }
    let relative = IriRef::new(reference).ok()?;
    Some(relative.resolved(base?).into_string())
}

/// Returns the warnings for IRIs in listed vocabularies that those vocabularies do not
/// define. `expanded` is the document's expansion and `root` its syntax tree.
pub fn problems(
    expanded: &JsonValue,
    text: &str,
    root: &Node,
    index: &LineIndex<'_>,
    base: Option<&Iri>,
    fetch: &dyn Fetch,
) -> Vec<Problem> {
    let unknown: BTreeSet<String> =
        expanded_iris(expanded).into_iter().filter(|iri| unknown_term(iri).is_some()).collect();
    let context = serde_json::from_str::<Value>(text).ok().and_then(|v| v.get("@context").cloned());
    let map = context.map(|c| ContextMap::load(&c, base, fetch)).unwrap_or_default();
    let mut walk =
        Walk { text, index, map: &map, unknown: &unknown, reported: BTreeSet::new(), problems: Vec::new() };
    walk.node(root, String::new());
    let untraced: Vec<&String> = unknown.iter().filter(|iri| !walk.reported.contains(*iri)).collect();
    let (pointer, span) = context_location(root);
    for iri in untraced {
        walk.report(iri, iri, &pointer, span);
    }
    walk.problems
}

/// Collects the properties, types and node identifiers of an expanded document. Literal
/// values (`@value`), JSON literals included, are not searched.
fn expanded_iris(value: &JsonValue) -> BTreeSet<String> {
    let mut iris = BTreeSet::new();
    let mut stack = vec![value];
    while let Some(value) = stack.pop() {
        match value {
            JsonValue::Array(items) => stack.extend(items.iter()),
            JsonValue::Object(object) => {
                for (key, child) in object.entries() {
                    match key.as_str() {
                        "@type" | "@id" => iris.extend(strings(child).map(str::to_owned)),
                        "@value" => {}
                        key if key.starts_with('@') => stack.push(child),
                        key => {
                            iris.insert(key.to_owned());
                            stack.push(child);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    iris
}

/// Returns a string value, or the strings of an array value.
fn strings(value: &JsonValue) -> impl Iterator<Item = &str> {
    let items: Vec<&JsonValue> = match value {
        JsonValue::Array(items) => items.iter().collect(),
        other => vec![other],
    };
    items.into_iter().filter_map(|item| item.as_str())
}

/// Where an IRI that cannot be traced to the source is reported.
fn context_location(root: &Node) -> (String, Span) {
    match cst::locate_pointer(root, "/@context") {
        Some(located) => ("/@context".to_owned(), located.key.unwrap_or(located.value)),
        None => (String::new(), Span { start: root.span.start, end: root.span.start + 1 }),
    }
}

/// The source walk: matches what the document says against the unknown IRIs.
struct Walk<'a> {
    /// The document text, for decoding strings.
    text: &'a str,
    /// Turns spans into positions.
    index: &'a LineIndex<'a>,
    /// The document's top-level context.
    map: &'a ContextMap,
    /// IRIs the expansion uses that their vocabulary does not define.
    unknown: &'a BTreeSet<String>,
    /// IRIs already reported somewhere.
    reported: BTreeSet<String>,
    /// The warnings so far.
    problems: Vec<Problem>,
}

impl Walk<'_> {
    /// Walks the document from `start`, iteratively.
    fn node(&mut self, start: &Node, pointer: String) {
        let mut stack = vec![(start, pointer)];
        while let Some((node, pointer)) = stack.pop() {
            match &node.kind {
                Kind::Array(items) => {
                    stack.extend(items.iter().enumerate().map(|(i, item)| (item, format!("{pointer}/{i}"))));
                }
                Kind::Object(members) => {
                    for member in members {
                        let child = format!("{pointer}/{}", escape_pointer_token(&member.key));
                        if self.member(&member.key, member.key_span, &member.value, &child) {
                            stack.push((&member.value, child));
                        }
                    }
                }
                _ => {}
            }
        }
    }

    /// Checks one object member and returns whether its value should be walked.
    fn member(&mut self, key: &str, key_span: Span, value: &Node, pointer: &str) -> bool {
        match key {
            "@context" => {
                self.definitions(value, pointer);
                false
            }
            "@type" => {
                self.values(value, pointer, true);
                false
            }
            "@id" => {
                self.values(value, pointer, false);
                false
            }
            "@value" => false,
            key if key.starts_with('@') => true,
            key => {
                if let Some(iri) = self.map.vocab_iri(key).filter(|iri| self.unknown.contains(iri)) {
                    self.report(key, &iri, pointer, key_span);
                }
                match self.map.coercion(key) {
                    Some("@json") => false,
                    Some("@id") => {
                        self.values(value, pointer, false);
                        true
                    }
                    Some("@vocab") => {
                        self.values(value, pointer, true);
                        true
                    }
                    _ => true,
                }
            }
        }
    }

    /// Checks a string, or the strings of an array, used as IRIs.
    fn values(&mut self, value: &Node, pointer: &str, vocab: bool) {
        let items: Vec<(&Node, String)> = match &value.kind {
            Kind::Array(items) => {
                items.iter().enumerate().map(|(i, item)| (item, format!("{pointer}/{i}"))).collect()
            }
            _ => vec![(value, pointer.to_owned())],
        };
        for (item, pointer) in items {
            let Some(written) = self.string(item) else { continue };
            let iri = if vocab { self.map.vocab_iri(&written) } else { self.map.id_iri(&written) };
            if let Some(iri) = iri.filter(|iri| self.unknown.contains(iri)) {
                self.report(&written, &iri, &pointer, item.span);
            }
        }
    }

    /// Checks the term definitions of an inline context: every IRI a definition maps to, and
    /// every type it coerces to. These are reported whether or not the document uses them.
    fn definitions(&mut self, context: &Node, pointer: &str) {
        let objects: Vec<(&Node, String)> = match &context.kind {
            Kind::Array(items) => {
                items.iter().enumerate().map(|(i, item)| (item, format!("{pointer}/{i}"))).collect()
            }
            _ => vec![(context, pointer.to_owned())],
        };
        for (object, pointer) in objects {
            let Kind::Object(members) = &object.kind else { continue };
            for member in members.iter().filter(|m| !m.key.starts_with('@')) {
                let child = format!("{pointer}/{}", escape_pointer_token(&member.key));
                self.definition(&member.key, member.key_span, &member.value, &child);
            }
        }
    }

    /// Checks one term definition.
    fn definition(&mut self, term: &str, key_span: Span, value: &Node, pointer: &str) {
        let mut checks = Vec::new();
        match &value.kind {
            Kind::String => checks.push((value, pointer.to_owned(), false)),
            Kind::Object(members) => {
                for member in members {
                    let child = format!("{pointer}/{}", escape_pointer_token(&member.key));
                    match member.key.as_str() {
                        "@id" => checks.push((&member.value, child, false)),
                        "@type" => checks.push((&member.value, child, true)),
                        _ => {}
                    }
                }
                let has_id = members.iter().any(|m| m.key == "@id");
                if !has_id && let Some(iri) = self.map.expand(term, false, 0) {
                    self.report_definition(term, &iri, pointer, key_span);
                }
            }
            _ => {}
        }
        for (node, pointer, vocab) in checks {
            let Some(written) = self.string(node) else { continue };
            let iri = if vocab {
                self.map.vocab_iri(&written)
            } else {
                self.map.expand(&written, written != term, 0)
            };
            if let Some(iri) = iri {
                self.report_definition(&written, &iri, &pointer, node.span);
            }
        }
    }

    /// Reports a definition's IRI when its vocabulary does not define it.
    fn report_definition(&mut self, written: &str, iri: &str, pointer: &str, span: Span) {
        if unknown_term(iri).is_some() {
            self.report(written, iri, pointer, span);
        }
    }

    /// Adds the warning for `written`, which expands to `iri`.
    fn report(&mut self, written: &str, iri: &str, pointer: &str, span: Span) {
        let Some(term) = unknown_term(iri) else { return };
        self.reported.insert(iri.to_owned());
        let problem = unknown_problem(written, iri, &term).at(pointer.to_owned());
        self.problems.push(self.index.locate(problem, span));
    }

    /// Decodes a string node.
    fn string(&self, node: &Node) -> Option<String> {
        if node.kind != Kind::String {
            return None;
        }
        serde_json::from_str(self.text.get(node.span.start..node.span.end)?).ok()
    }
}

/// Builds the warning for one IRI its vocabulary does not define.
fn unknown_problem(written: &str, iri: &str, term: &UnknownTerm) -> Problem {
    let shown = if written == iri { String::new() } else { format!(" expands to {iri}, which") };
    let hint = term
        .suggestion
        .map(|suggestion| {
            let corrected = match written.strip_suffix(term.local.as_str()) {
                Some(stem) => format!("{stem}{suggestion}"),
                None => format!("{}{suggestion}", &iri[..iri.len() - term.local.len()]),
            };
            format!(" Did you mean \"{corrected}\"?")
        })
        .unwrap_or_default();
    let message = format!("\"{written}\"{shown} is not defined by {}.{hint}", term.vocabulary);
    Problem::new(Severity::Warning, Source::JsonLd, CODE, message)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use crate::jsonld::validate;
    use crate::problem::Problem;
    use crate::uri::Fetch;

    /// Serves one remote context and the bundled ones.
    struct Remote;

    impl Fetch for Remote {
        fn fetch(&self, uri: &str) -> Result<String, String> {
            match uri {
                "https://example.org/ctx" => Ok(r#"{"@context": {
                    "prov": "http://www.w3.org/ns/prov#",
                    "xsd": "http://www.w3.org/2001/XMLSchema#",
                    "evt": "http://id.loc.gov/vocabulary/preservation/eventType/",
                    "generated": "prov:generatd",
                    "eventType": {"@id": "http://purl.org/dc/terms/type", "@type": "@id"},
                    "when": {"@id": "prov:atTime", "@type": "xsd:dateTimee"}
                }}"#
                .to_owned()),
                other => Err(format!("{other} is not served in this test")),
            }
        }
    }

    /// Validates `text` and keeps only the vocabulary-term warnings, as (pointer, message).
    fn check(text: &str) -> Vec<(String, String)> {
        let problems: Vec<Problem> = validate(text, Some("vault:///test.jsonld"), Arc::new(Remote));
        problems
            .into_iter()
            .filter(|p| p.code == super::CODE)
            .map(|p| (p.pointer.clone().unwrap_or_default(), p.message.clone()))
            .collect()
    }

    #[test]
    fn defined_terms_and_unlisted_namespaces_give_no_warnings() {
        let text = r#"{"@context": {"prov": "http://www.w3.org/ns/prov#", "ex": "https://example.org/"},
            "@type": "prov:Entity", "prov:wasGeneratedBy": {"@id": "ex:run-1"}, "ex:anything": 1}"#;
        assert_eq!(check(text), []);
    }

    #[test]
    fn a_misspelt_compact_iri_is_warned_on_its_key_with_a_suggestion() {
        let text = r#"{"@context": {"prov": "http://www.w3.org/ns/prov#"}, "prov:wasGeneratedby": "x"}"#;
        let warnings = check(text);
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].0, "/prov:wasGeneratedby");
        assert_eq!(
            warnings[0].1,
            "\"prov:wasGeneratedby\" expands to http://www.w3.org/ns/prov#wasGeneratedby, which is not defined by PROV-O. Did you mean \"prov:wasGeneratedBy\"?"
        );
    }

    #[test]
    fn types_and_coerced_values_are_checked_where_they_are_written() {
        let text = r#"{"@context": "https://example.org/ctx", "@type": ["prov:Entity", "prov:Entiti"],
            "eventType": "evt:fixx", "generated": "x"}"#;
        let pointers: Vec<String> = check(text).into_iter().map(|(pointer, _)| pointer).collect();
        assert_eq!(pointers, ["/@type/1", "/eventType", "/generated"]);
    }

    #[test]
    fn an_iri_only_the_remote_context_uses_is_warned_on_the_context() {
        let text = r#"{"@context": "https://example.org/ctx", "when": "2026-01-01T00:00:00Z"}"#;
        let warnings = check(text);
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].0, "/@context");
        assert!(
            warnings[0].1.contains("XMLSchema#dateTimee\" is not defined by XML Schema datatypes"),
            "{}",
            warnings[0].1
        );
    }

    #[test]
    fn a_context_document_is_checked_for_the_iris_it_defines() {
        let text = r#"{"@context": {
            "dcterms": "http://purl.org/dc/terms/",
            "xsd": "http://www.w3.org/2001/XMLSchema#",
            "title": "dcterms:title",
            "made": {"@id": "dcterms:creatd", "@type": "xsd:dateTime"},
            "dcterms:extentt": {"@type": "xsd:integr"}
        }}"#;
        let warnings = check(text);
        let pointers: Vec<&str> = warnings.iter().map(|(pointer, _)| pointer.as_str()).collect();
        assert_eq!(
            pointers,
            ["/@context/made/@id", "/@context/dcterms:extentt", "/@context/dcterms:extentt/@type"]
        );
        assert!(warnings[0].1.ends_with("Did you mean \"dcterms:created\"?"), "{}", warnings[0].1);
        assert!(warnings[2].1.ends_with("Did you mean \"xsd:integer\"?"), "{}", warnings[2].1);
    }

    #[test]
    fn json_literals_are_not_searched() {
        let text = r#"{"@context": {"prov": "http://www.w3.org/ns/prov#", "data": {"@id": "prov:value", "@type": "@json"}},
            "data": {"prov:nonsense": 1}}"#;
        assert_eq!(check(text), []);
    }

    #[test]
    fn records_using_the_bundled_oapr_context_are_checked_offline() {
        let text = r#"{"@context": "https://authenticmemory.org/ns/oapr/v1/oapr.jsonld",
            "@type": "oapr:ProofRecord",
            "dcterms:creatd": "2026-01-01",
            "premis:fixity": {"premis:messageDigestAlgorithm": {"@id": "hashfn:sha256"}}}"#;
        let warnings = check(text);
        let pointers: Vec<&str> = warnings.iter().map(|(pointer, _)| pointer.as_str()).collect();
        assert_eq!(pointers, ["/dcterms:creatd", "/premis:fixity/premis:messageDigestAlgorithm"]);
    }
}
