//! Warns about IRIs that a bundled vocabulary does not define, such as a misspelt
//! `prov:wasGeneratedby` (see [`crate::vocabulary`]).
//!
//! JSON-LD accepts any IRI, so a misspelt term in a known namespace expands without error and
//! silently means nothing. The check has two parts:
//!
//! 1. The standard expansion says which IRIs a document really uses as properties, types and
//!    node identifiers. Only those are reported, so the approximations below cannot invent
//!    problems.
//! 2. To point at the text that produced an IRI, the source is walked with a simple term map
//!    (term → IRI, prefixes following the JSON-LD 1.1 prefix rules, `@vocab`, `@reverse`,
//!    `@id`/`@vocab` coercion and keyword aliases such as `"type": "@type"`). Every embedded
//!    `@context` (on the top-level node, on each item of a top-level array, or on any nested
//!    node) applies to its node and the nodes inside it. Type- and property-scoped contexts are
//!    not modelled; an IRI that cannot be traced to the source is reported on the `@context`.
//!
//! Term definitions in an inline `@context` are checked as well, so a context document itself
//! gets warnings for the IRIs it defines.

use std::collections::{BTreeSet, HashMap};
use std::rc::Rc;

use json_ld::json_syntax::JsonValue;
use json_ld::rdf_syntax::{Iri, IriBuf, IriRef};
use serde_json::{Map, Value};

use crate::cst::{self, Kind, LineIndex, Node, Span, escape_pointer_token};
use crate::problem::{Problem, Severity, Source};
use crate::uri::Fetch;
use crate::vocabulary::{UnknownTerm, unknown_term};

/// How deep remote contexts may import each other, and how far term definitions may chain.
const MAX_DEPTH: usize = 8;

/// The most distinct remote contexts read for one document.
const MAX_CONTEXTS: usize = 32;

/// The problem code for an IRI its vocabulary does not define.
const CODE: &str = "json-ld/unknown-vocabulary-term";

/// The characters an IRI must end with for a simple term to act as a prefix (JSON-LD 1.1,
/// Create Term Definition, step 14.2.3: the RFC 3987 gen-delims).
const GEN_DELIMS: [char; 7] = [':', '/', '?', '#', '[', ']', '@'];

/// One term definition, unexpanded.
#[derive(Debug, Clone, Default)]
struct TermDefinition {
    /// The `@id` as written (or the whole string value), if any.
    id: Option<String>,
    /// The `@reverse` property as written, if any.
    reverse: Option<String>,
    /// The `@type` coercion as written, such as `@id` or `xsd:dateTime`.
    coercion: Option<String>,
    /// `true` for the plain string form, which may act as a prefix by default.
    simple: bool,
    /// An explicit `@prefix` flag.
    prefix: Option<bool>,
}

/// What one or more consecutive context objects define. Layers are shared, never copied.
#[derive(Debug, Default)]
struct Layer {
    /// Term definitions by term, `None` for a term this layer removes.
    terms: HashMap<String, Option<TermDefinition>>,
    /// The `@vocab` mapping as written, `Some(None)` when this layer removes it.
    vocab: Option<Option<String>>,
}

impl Layer {
    /// Records one member of a context object.
    fn define(&mut self, key: &str, value: &Value) {
        if key == "@vocab" {
            self.vocab = Some(value.as_str().map(str::to_owned));
            return;
        }
        if key.starts_with('@') {
            return;
        }
        let text = |members: &Map<String, Value>, name: &str| {
            members.get(name).and_then(Value::as_str).map(str::to_owned)
        };
        let definition = match value {
            Value::String(id) => {
                Some(TermDefinition { id: Some(id.clone()), simple: true, ..TermDefinition::default() })
            }
            Value::Object(members) => Some(TermDefinition {
                id: text(members, "@id"),
                reverse: text(members, "@reverse"),
                coercion: text(members, "@type"),
                simple: false,
                prefix: members.get("@prefix").and_then(Value::as_bool),
            }),
            _ => None,
        };
        self.terms.insert(key.to_owned(), definition);
    }
}

/// One step of applying a context value.
#[derive(Debug)]
enum Step {
    /// `null`: forget everything inherited.
    Reset,
    /// Definitions written in the context itself.
    Define(Rc<Layer>),
    /// The context document at this absolute URL.
    Import(String),
}

/// Reads a context value (a URL, an object, `null` or an array of them) into steps.
/// Consecutive objects share one layer, so the number of layers stays small. An array inside the
/// array is not valid JSON-LD; expansion rejects such a document before this check runs.
fn steps(context: &Value, base: Option<&Iri>) -> Vec<Step> {
    let items = match context {
        Value::Array(items) => items.as_slice(),
        single => std::slice::from_ref(single),
    };
    let mut steps = Vec::new();
    let mut layer = Layer::default();
    for item in items {
        let step = match item {
            Value::Object(members) => {
                members.iter().for_each(|(key, value)| layer.define(key, value));
                continue;
            }
            Value::Null => Step::Reset,
            Value::String(reference) => match resolve(reference, base) {
                Some(url) => Step::Import(url),
                None => continue,
            },
            _ => continue,
        };
        steps.push(Step::Define(Rc::new(std::mem::take(&mut layer))));
        steps.push(step);
    }
    steps.push(Step::Define(Rc::new(layer)));
    steps.retain(
        |step| !matches!(step, Step::Define(layer) if layer.terms.is_empty() && layer.vocab.is_none()),
    );
    steps
}

/// The terms, prefixes and `@vocab` in effect at one place in a document: the layers of the
/// contexts that apply there. Extending a copy shares the inherited layers.
#[derive(Debug, Clone, Default)]
struct ContextMap {
    /// The layers, later ones replacing earlier definitions.
    layers: Vec<Rc<Layer>>,
}

/// Reads remote contexts for [`ContextMap::add`], each URL once and at most
/// [`MAX_CONTEXTS`] of them. A context that cannot be loaded counts as empty: expansion has
/// already reported it.
struct Loader<'a> {
    /// Where contexts come from.
    fetch: &'a dyn Fetch,
    /// The steps of each URL read so far, `None` when it could not be read.
    loaded: HashMap<String, Option<Rc<[Step]>>>,
}

impl Loader<'_> {
    /// Returns the steps of the context document at `url`. Once the limit is reached, a URL
    /// not read before is skipped without fetching it.
    fn context(&mut self, url: &str) -> Option<Rc<[Step]>> {
        if let Some(loaded) = self.loaded.get(url) {
            return loaded.clone();
        }
        if self.loaded.len() >= MAX_CONTEXTS {
            return None;
        }
        let base = IriBuf::new(url.to_owned()).ok();
        let context = self
            .fetch
            .fetch_context(url)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|document| document.get("@context").map(|c| Rc::from(steps(c, base.as_deref()))));
        self.loaded.insert(url.to_owned(), context.clone());
        context
    }
}

impl ContextMap {
    /// Applies the steps of one context value, later definitions replacing earlier ones.
    fn add(&mut self, steps: &[Step], loader: &mut Loader<'_>, depth: usize) {
        if depth > MAX_DEPTH {
            return;
        }
        for step in steps {
            match step {
                Step::Reset => self.layers.clear(),
                Step::Define(layer) => self.layers.push(Rc::clone(layer)),
                Step::Import(url) => {
                    if let Some(inner) = loader.context(url) {
                        self.add(&inner, loader, depth + 1);
                    }
                }
            }
        }
    }

    /// Returns the definition of `term` in effect.
    fn term(&self, term: &str) -> Option<&TermDefinition> {
        self.layers.iter().rev().find_map(|layer| layer.terms.get(term))?.as_ref()
    }

    /// Returns the `@vocab` mapping in effect, as written.
    fn vocab(&self) -> Option<&str> {
        self.layers.iter().rev().find_map(|layer| layer.vocab.as_ref())?.as_deref()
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
        self.term(term).and_then(|definition| definition.coercion.as_deref())
    }

    /// Returns the keyword `term` is an alias of, such as `@type` for `"type": "@type"`.
    fn keyword(&self, term: &str) -> Option<&str> {
        let definition = self.term(term)?;
        definition.id.as_deref().filter(|id| id.starts_with('@') && definition.reverse.is_none())
    }

    /// Expands `value` as the JSON-LD IRI expansion algorithm would, as far as this map knows.
    fn expand(&self, value: &str, vocab: bool, depth: usize) -> Option<String> {
        if depth > MAX_DEPTH || value.starts_with('@') {
            return None;
        }
        if vocab && let Some(definition) = self.term(value) {
            return self.definition_iri(value, definition, depth + 1);
        }
        if let Some((prefix, suffix)) = value.split_once(':') {
            if prefix == "_" {
                return None;
            }
            if suffix.starts_with("//") {
                return Some(value.to_owned());
            }
            let namespace = self.term(prefix).and_then(|d| self.prefix_iri(prefix, d, depth + 1));
            return Some(namespace.map_or_else(|| value.to_owned(), |ns| format!("{ns}{suffix}")));
        }
        let vocab_iri = if vocab { self.vocab() } else { None };
        vocab_iri.and_then(|v| self.expand(v, false, depth + 1)).map(|v| format!("{v}{value}"))
    }

    /// Returns the IRI `term` stands for when used as the prefix of a compact IRI, or `None`
    /// when JSON-LD 1.1 does not let it act as one: an explicit `@prefix` decides; otherwise
    /// only a plain string definition of a term without `:` or `/` whose IRI ends with a
    /// gen-delim character qualifies.
    fn prefix_iri(&self, term: &str, definition: &TermDefinition, depth: usize) -> Option<String> {
        let iri = self.definition_iri(term, definition, depth)?;
        let by_default = definition.simple && !term.contains([':', '/']) && iri.ends_with(GEN_DELIMS);
        definition.prefix.unwrap_or(by_default).then_some(iri)
    }

    /// Returns the IRI a term definition maps `term` to: its `@reverse` property, its `@id`,
    /// or the term itself as a compact IRI or under `@vocab`.
    fn definition_iri(&self, term: &str, definition: &TermDefinition, depth: usize) -> Option<String> {
        if let Some(reverse) = &definition.reverse {
            return self.expand(reverse, reverse != term, depth);
        }
        match &definition.id {
            Some(id) => self.expand(id, id != term, depth),
            None if term.contains(':') => self.expand(term, false, depth),
            None => self.vocab().and_then(|v| self.expand(v, false, depth)).map(|v| format!("{v}{term}")),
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
    let loader = Loader { fetch, loaded: HashMap::new() };
    let mut walk = Walk {
        text,
        index,
        base,
        loader,
        unknown: &unknown,
        reported: BTreeSet::new(),
        problems: Vec::new(),
    };
    walk.document(root);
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
    /// The document's IRI, for relative context references.
    base: Option<&'a Iri>,
    /// Reads remote contexts.
    loader: Loader<'a>,
    /// IRIs the expansion uses that their vocabulary does not define.
    unknown: &'a BTreeSet<String>,
    /// IRIs already reported somewhere.
    reported: BTreeSet<String>,
    /// The warnings so far.
    problems: Vec<Problem>,
}

impl Walk<'_> {
    /// Walks the document iteratively. Each node is checked with the context in effect there:
    /// its parent's, extended by its own `@context` when it has one. The stack owns the
    /// contexts, so each is freed once the nodes it applies to have been walked.
    fn document(&mut self, root: &Node) {
        let mut stack = vec![(root, String::new(), Rc::new(ContextMap::default()))];
        while let Some((node, pointer, mut scope)) = stack.pop() {
            match &node.kind {
                Kind::Array(items) => {
                    stack.extend(
                        items
                            .iter()
                            .enumerate()
                            .map(|(i, item)| (item, format!("{pointer}/{i}"), Rc::clone(&scope))),
                    );
                }
                Kind::Object(members) => {
                    let context =
                        members.iter().find(|m| m.key == "@context").and_then(|m| self.json(&m.value));
                    if let Some(context) = context {
                        let mut map = ContextMap::clone(&scope);
                        map.add(&steps(&context, self.base), &mut self.loader, 0);
                        scope = Rc::new(map);
                    }
                    for member in members {
                        let child = format!("{pointer}/{}", escape_pointer_token(&member.key));
                        if self.member(&scope, &member.key, member.key_span, &member.value, &child) {
                            stack.push((&member.value, child, Rc::clone(&scope)));
                        }
                    }
                }
                _ => {}
            }
        }
    }

    /// Checks one object member and returns whether its value should be walked.
    fn member(&mut self, map: &ContextMap, key: &str, key_span: Span, value: &Node, pointer: &str) -> bool {
        let keyword = if key.starts_with('@') { key } else { map.keyword(key).unwrap_or(key) };
        match keyword {
            "@context" => {
                self.definitions(map, value, pointer);
                false
            }
            "@type" => {
                self.values(map, value, pointer, true);
                false
            }
            "@id" => {
                self.values(map, value, pointer, false);
                false
            }
            "@value" => false,
            keyword if keyword.starts_with('@') => true,
            _ => {
                if let Some(iri) = map.vocab_iri(key).filter(|iri| self.unknown.contains(iri)) {
                    self.report(key, &iri, pointer, key_span);
                }
                match map.coercion(key) {
                    Some("@json") => false,
                    Some("@id") => {
                        self.values(map, value, pointer, false);
                        true
                    }
                    Some("@vocab") => {
                        self.values(map, value, pointer, true);
                        true
                    }
                    _ => true,
                }
            }
        }
    }

    /// Checks a string, or the strings of an array, used as IRIs.
    fn values(&mut self, map: &ContextMap, value: &Node, pointer: &str, vocab: bool) {
        for (item, pointer) in items_of(value, pointer) {
            let Some(written) = self.string(item) else { continue };
            let iri = if vocab { map.vocab_iri(&written) } else { map.id_iri(&written) };
            if let Some(iri) = iri.filter(|iri| self.unknown.contains(iri)) {
                self.report(&written, &iri, &pointer, item.span);
            }
        }
    }

    /// Checks the term definitions of an inline context: every IRI a definition maps to, and
    /// every type it coerces to. These are reported whether or not the document uses them.
    /// `map` already includes this context.
    fn definitions(&mut self, map: &ContextMap, context: &Node, pointer: &str) {
        for (object, pointer) in items_of(context, pointer) {
            let Kind::Object(members) = &object.kind else { continue };
            for member in members.iter().filter(|m| !m.key.starts_with('@')) {
                let child = format!("{pointer}/{}", escape_pointer_token(&member.key));
                self.definition(map, &member.key, member.key_span, &member.value, &child);
            }
        }
    }

    /// Checks one term definition.
    fn definition(&mut self, map: &ContextMap, term: &str, key_span: Span, value: &Node, pointer: &str) {
        let mut checks = Vec::new();
        match &value.kind {
            Kind::String => checks.push((value, pointer.to_owned(), false)),
            Kind::Object(members) => {
                for member in members {
                    let child = format!("{pointer}/{}", escape_pointer_token(&member.key));
                    match member.key.as_str() {
                        "@id" => checks.push((&member.value, child, false)),
                        "@reverse" | "@type" => checks.push((&member.value, child, true)),
                        _ => {}
                    }
                }
                let explicit = members.iter().any(|m| m.key == "@id" || m.key == "@reverse");
                if !explicit && let Some(iri) = map.expand(term, true, 0) {
                    self.report_definition(term, &iri, pointer, key_span);
                }
            }
            _ => {}
        }
        for (node, pointer, vocab) in checks {
            let Some(written) = self.string(node) else { continue };
            let iri = if vocab && written != term {
                map.vocab_iri(&written)
            } else {
                map.expand(&written, false, 0)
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

    /// Decodes any node.
    fn json(&self, node: &Node) -> Option<Value> {
        serde_json::from_str(self.text.get(node.span.start..node.span.end)?).ok()
    }
}

/// Returns an array's items with their pointers, or the value itself when it is not an array.
fn items_of<'n>(value: &'n Node, pointer: &str) -> Vec<(&'n Node, String)> {
    match &value.kind {
        Kind::Array(items) => {
            items.iter().enumerate().map(|(i, item)| (item, format!("{pointer}/{i}"))).collect()
        }
        _ => vec![(value, pointer.to_owned())],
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
    use std::collections::HashMap;
    use std::rc::Rc;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use serde_json::json;

    use crate::jsonld::validate;
    use crate::problem::Problem;
    use crate::uri::Fetch;

    use super::{ContextMap, Loader, MAX_CONTEXTS, steps};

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
    fn nested_preservation_metadata_is_checked() {
        let text = r#"{"@context": {
                "dcterms": "http://purl.org/dc/terms/",
                "premis": "http://www.loc.gov/premis/rdf/v3/",
                "hashfn": "http://id.loc.gov/vocabulary/preservation/cryptographicHashFunctions/"
            },
            "@type": "premis:File",
            "dcterms:creatd": "2026-01-01",
            "premis:fixity": {"premis:messageDigestAlgorithm": {"@id": "hashfn:sha256"}}}"#;
        let warnings = check(text);
        let pointers: Vec<&str> = warnings.iter().map(|(pointer, _)| pointer.as_str()).collect();
        assert_eq!(pointers, ["/dcterms:creatd", "/premis:fixity/premis:messageDigestAlgorithm"]);
    }

    #[test]
    fn keyword_aliases_are_followed_to_their_values() {
        let text = r#"{"@context": {"prov": "http://www.w3.org/ns/prov#", "type": "@type", "id": "@id"},
            "id": "prov:nothing", "type": "prov:Entiti"}"#;
        let pointers: Vec<String> = check(text).into_iter().map(|(pointer, _)| pointer).collect();
        assert_eq!(pointers, ["/id", "/type"]);
    }

    #[test]
    fn each_node_uses_the_context_in_effect_where_it_is() {
        let text = r#"[
            {"@context": {"p": "http://www.w3.org/ns/prov#"}, "p:generatd": "x"},
            {"@context": {"d": "http://purl.org/dc/terms/"}, "d:titel": "y",
             "d:hasPart": {"@context": {"f": "http://xmlns.com/foaf/0.1/"}, "f:nmae": "z"}}
        ]"#;
        let warnings = check(text);
        let pointers: Vec<&str> = warnings.iter().map(|(pointer, _)| pointer.as_str()).collect();
        assert_eq!(pointers, ["/0/p:generatd", "/1/d:titel", "/1/d:hasPart/f:nmae"]);
        assert!(
            warnings[1].1.starts_with("\"d:titel\" expands to http://purl.org/dc/terms/titel"),
            "{}",
            warnings[2].1
        );
    }

    #[test]
    fn reverse_and_implicit_vocab_definitions_are_checked() {
        let text = r#"{"@context": {
            "@vocab": "http://www.w3.org/ns/prov#",
            "prov": "http://www.w3.org/ns/prov#",
            "madeBy": {"@reverse": "prov:generatd"},
            "atTme": {"@type": "@id"}
        }}"#;
        let pointers: Vec<String> = check(text).into_iter().map(|(pointer, _)| pointer).collect();
        assert_eq!(pointers, ["/@context/madeBy/@reverse", "/@context/atTme"]);
    }

    #[test]
    fn only_terms_that_may_act_as_prefixes_expand_compact_iris() {
        let text = r#"{"@context": {
            "dc": {"@id": "http://purl.org/dc/terms/"},
            "prov": {"@id": "http://www.w3.org/ns/prov#", "@prefix": true}
        }, "dc:nothing": "kept as the absolute IRI dc:nothing", "prov:nothing": "x"}"#;
        let pointers: Vec<String> = check(text).into_iter().map(|(pointer, _)| pointer).collect();
        assert_eq!(pointers, ["/prov:nothing"]);
    }

    #[test]
    fn the_bundled_contexts_define_only_known_terms() {
        for name in ["schema.org.jsonld", "security-v1.jsonld", "security-v2.jsonld"] {
            let text =
                std::fs::read_to_string(format!("{}/contexts/{name}", env!("CARGO_MANIFEST_DIR"))).unwrap();
            assert_eq!(check(&text), Vec::<(String, String)>::new(), "{name}");
        }
    }

    #[test]
    fn legacy_security_terms_from_the_bundled_contexts_are_accepted() {
        let text = r#"{"@context": "https://w3id.org/security/v2", "id": "https://example.org/key/1",
            "owner": "https://example.org/people/ada", "authentication": "https://example.org/key/1#auth"}"#;
        assert_eq!(check(text), []);
    }

    /// Serves a one-term context for every URL and counts the requests.
    #[derive(Default)]
    struct Counting(AtomicUsize);

    impl Fetch for Counting {
        fn fetch(&self, _uri: &str) -> Result<String, String> {
            self.0.fetch_add(1, Ordering::Relaxed);
            Ok(r#"{"@context": {"made": "http://purl.org/dc/terms/created"}}"#.to_owned())
        }
    }

    #[test]
    fn contexts_past_the_limit_are_never_fetched() {
        let fetch = Counting::default();
        let mut loader = Loader { fetch: &fetch, loaded: HashMap::new() };
        for _ in 0..3 {
            for i in 0..MAX_CONTEXTS + 2 {
                let loaded = loader.context(&format!("https://example.org/{i}"));
                assert_eq!(loaded.is_some(), i < MAX_CONTEXTS);
            }
        }
        assert_eq!(fetch.0.load(Ordering::Relaxed), MAX_CONTEXTS);
    }

    #[test]
    fn a_nested_context_array_is_an_error_and_is_not_checked_for_terms() {
        let text = r#"{"@context": [[{"prov": "http://www.w3.org/ns/prov#"}]], "prov:generatd": "x"}"#;
        let problems = validate(text, Some("vault:///test.jsonld"), Arc::new(Remote));
        let codes: Vec<&str> = problems.iter().map(|p| p.code.as_str()).collect();
        assert_eq!(codes, ["json-ld/invalid-context-entry"]);
    }

    #[test]
    fn embedded_contexts_share_inherited_and_remote_definitions() {
        let fetch = Counting::default();
        let mut loader = Loader { fetch: &fetch, loaded: HashMap::new() };
        let mut parent = ContextMap::default();
        parent.add(&steps(&json!({"a": "https://example.org/a"}), None), &mut loader, 0);
        let context = json!(["https://example.org/ctx", {"b": "https://example.org/b"}, {"a": null}]);
        let mut children = [parent.clone(), parent.clone()];
        for child in &mut children {
            child.add(&steps(&context, None), &mut loader, 0);
            assert_eq!(child.layers.len(), 3);
            assert!(Rc::ptr_eq(&child.layers[0], &parent.layers[0]));
        }
        assert!(Rc::ptr_eq(&children[0].layers[1], &children[1].layers[1]));
        assert_eq!(fetch.0.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn an_embedded_context_can_remove_inherited_definitions_for_its_node_only() {
        let text = r#"{"@context": {"@vocab": "http://www.w3.org/ns/prov#", "made": "http://purl.org/dc/terms/creatd"},
            "made": "x",
            "value": [
                {"@context": {"made": null}, "made": "x", "generatd": "x"},
                {"@context": {"@vocab": null}, "made": "x", "generatd": "x"},
                {"@context": null, "made": "x", "generatd": "x"},
                {"made": "x", "generatd": "x"}
            ]}"#;
        let pointers: Vec<String> = check(text).into_iter().map(|(pointer, _)| pointer).collect();
        assert_eq!(
            pointers,
            [
                "/@context/made",
                "/made",
                "/value/0/generatd",
                "/value/1/made",
                "/value/3/made",
                "/value/3/generatd"
            ]
        );
    }
}
