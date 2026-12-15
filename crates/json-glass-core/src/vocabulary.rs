//! Term lists of well-known RDF vocabularies, used to warn about IRIs that a vocabulary does
//! not define.
//!
//! The lists are generated from each vocabulary's published RDF by `npm run vocabularies` and
//! compiled into the binary, so the check works offline. See NOTICE.md for sources and licences.

use std::collections::BTreeSet;
use std::sync::OnceLock;

use serde::Deserialize;

/// The generated term lists.
const TERMS_JSON: &str = include_str!("../vocabularies/terms.json");

/// The largest edit distance at which a defined term is offered as a correction.
const MAX_SUGGESTION_DISTANCE: usize = 2;

/// Local names shorter than this get no edit-distance suggestion, only a case-insensitive one:
/// short codes such as `fix` and `ing` are too close to each other for a guess to help.
const MIN_SUGGESTION_LENGTH: usize = 5;

/// One vocabulary and the local names it defines.
#[derive(Debug, Deserialize)]
struct Vocabulary {
    /// Human-readable name, for messages.
    name: String,
    /// The namespace IRIs its terms live under.
    namespaces: Vec<String>,
    /// Every defined local name.
    terms: BTreeSet<String>,
}

/// The parsed contents of `terms.json`.
#[derive(Debug, Deserialize)]
struct TermFile {
    /// The vocabularies, in no particular order.
    vocabularies: Vec<Vocabulary>,
}

/// An IRI in a listed vocabulary's namespace that the vocabulary does not define.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnknownTerm {
    /// The vocabulary's name, such as `PROV-O`.
    pub vocabulary: &'static str,
    /// The local name that was not found.
    pub local: String,
    /// A defined local name that is probably what was meant.
    pub suggestion: Option<&'static str>,
}

/// Returns the bundled vocabularies, parsing them on first use.
fn vocabularies() -> &'static [Vocabulary] {
    static PARSED: OnceLock<Vec<Vocabulary>> = OnceLock::new();
    PARSED.get_or_init(|| match serde_json::from_str::<TermFile>(TERMS_JSON) {
        Ok(file) => file.vocabularies,
        Err(error) => {
            // A test guards the bundled file, so this is only reachable with a broken build.
            println!("vocabulary.parse_failed error=\"{error}\"");
            Vec::new()
        }
    })
}

/// Checks `iri` against the bundled vocabularies.
///
/// Returns `None` when the IRI is defined, or when no listed vocabulary owns its namespace
/// (then there is nothing to check it against). An IRI owns a namespace when it is the
/// namespace followed by a local name without `/` or `#`.
pub fn unknown_term(iri: &str) -> Option<UnknownTerm> {
    let (vocabulary, local) = vocabularies().iter().find_map(|v| {
        v.namespaces
            .iter()
            .filter_map(|ns| iri.strip_prefix(ns.as_str()))
            .find(|local| !local.is_empty() && !local.contains(['/', '#']))
            .map(|local| (v, local))
    })?;
    if vocabulary.terms.contains(local) {
        return None;
    }
    Some(UnknownTerm {
        vocabulary: vocabulary.name.as_str(),
        local: local.to_owned(),
        suggestion: suggest(local, &vocabulary.terms),
    })
}

/// Finds the defined term closest to `local`: the same name in another case, or else the
/// nearest within [`MAX_SUGGESTION_DISTANCE`] edits (ties go to the first alphabetically).
fn suggest<'a>(local: &str, terms: &'a BTreeSet<String>) -> Option<&'a str> {
    if let Some(same) = terms.iter().find(|t| t.eq_ignore_ascii_case(local)) {
        return Some(same);
    }
    if local.chars().count() < MIN_SUGGESTION_LENGTH {
        return None;
    }
    terms
        .iter()
        .filter_map(|term| bounded_distance(local, term, MAX_SUGGESTION_DISTANCE).map(|d| (d, term)))
        .min_by_key(|(distance, _)| *distance)
        .map(|(_, term)| term.as_str())
}

/// Returns the Levenshtein distance between `a` and `b` when it is at most `limit`.
fn bounded_distance(a: &str, b: &str, limit: usize) -> Option<usize> {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    if a.len().abs_diff(b.len()) > limit {
        return None;
    }
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.iter().enumerate() {
        let mut current = vec![i + 1; b.len() + 1];
        for (j, cb) in b.iter().enumerate() {
            let substitution = previous[j] + usize::from(ca != cb);
            current[j + 1] = substitution.min(previous[j + 1] + 1).min(current[j] + 1);
        }
        if current.iter().min().is_some_and(|best| *best > limit) {
            return None;
        }
        previous = current;
    }
    previous.last().copied().filter(|d| *d <= limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bundled_lists_parse_and_cover_the_expected_vocabularies() {
        let names: Vec<&str> = vocabularies().iter().map(|v| v.name.as_str()).collect();
        for expected in
            ["PROV-O", "PREMIS 3", "DCMI Metadata Terms", "FOAF", "Schema.org", "SKOS", "PREMIS Event Type"]
        {
            assert!(names.contains(&expected), "{expected} missing from {names:?}");
        }
    }

    #[test]
    fn defined_and_foreign_iris_are_not_reported() {
        assert_eq!(unknown_term("http://www.w3.org/ns/prov#wasGeneratedBy"), None);
        assert_eq!(unknown_term("http://id.loc.gov/vocabulary/preservation/eventType/fix"), None);
        assert_eq!(unknown_term("http://schema.org/name"), None);
        assert_eq!(unknown_term("https://schema.org/name"), None);
        assert_eq!(unknown_term("https://example.org/anything"), None);
        assert_eq!(unknown_term("http://www.w3.org/ns/prov#"), None, "the namespace itself is not a term");
        assert_eq!(unknown_term("http://purl.org/dc/terms/a/b"), None, "deeper paths are not terms");
    }

    #[test]
    fn misspelt_terms_are_reported_with_a_suggestion() {
        let unknown = unknown_term("http://www.w3.org/ns/prov#wasGeneratedby").unwrap();
        assert_eq!(unknown.vocabulary, "PROV-O");
        assert_eq!(unknown.local, "wasGeneratedby");
        assert_eq!(unknown.suggestion, Some("wasGeneratedBy"));

        let unknown = unknown_term("http://purl.org/dc/terms/createdd").unwrap();
        assert_eq!(unknown.suggestion, Some("created"));

        let unknown = unknown_term("http://id.loc.gov/vocabulary/preservation/eventType/xyz").unwrap();
        assert_eq!(unknown.vocabulary, "PREMIS Event Type");
        assert_eq!(unknown.suggestion, None, "short codes get no guess");
    }

    #[test]
    fn edit_distance_is_bounded() {
        assert_eq!(bounded_distance("kitten", "sitting", 3), Some(3));
        assert_eq!(bounded_distance("kitten", "sitting", 2), None);
        assert_eq!(bounded_distance("same", "same", 0), Some(0));
        assert_eq!(bounded_distance("a", "abcd", 2), None);
    }
}
