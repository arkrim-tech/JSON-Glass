//! JSON Schema validation (drafts 4, 6, 7, 2019-09 and 2020-12) with located diagnostics.

use std::sync::Arc;

use jsonschema::{ValidationError, error::ValidationErrorKind};
use serde_json::Value;

use crate::cst::{self, LineIndex, Node, escape_pointer_token};
use crate::problem::{Problem, Severity, Source};
use crate::uri::Fetch;

/// A schema to validate against.
pub struct SchemaInput<'a> {
    /// The schema's JSON text.
    pub text: &'a str,
    /// Base URI used to resolve relative `$ref`s when the schema has no `$id`.
    pub base_uri: &'a str,
    /// How to name the schema in messages, such as its vault path.
    pub label: &'a str,
}

/// Adapts a [`Fetch`] to the retriever interface of the `jsonschema` crate.
struct FetchRetriever(Arc<dyn Fetch>);

impl jsonschema::Retrieve for FetchRetriever {
    fn retrieve(
        &self,
        uri: &jsonschema::Uri<String>,
    ) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
        let text = self.0.fetch(uri.as_str())?;
        Ok(serde_json::from_str(&text)?)
    }
}

/// Returns `true` when `value` declares itself a JSON Schema through a `$schema` URI.
pub fn is_schema_document(value: &Value) -> bool {
    value.get("$schema").and_then(Value::as_str).is_some_and(|uri| uri.contains("json-schema.org/"))
}

/// Validates `instance_text` against `schema` and returns every violation.
///
/// Returns no problems when the instance is not valid JSON: the syntax check reports that.
/// A schema that cannot be read, is itself invalid, or has a `$ref` that cannot be loaded
/// yields a single error that names the schema.
pub fn validate(instance_text: &str, schema: &SchemaInput<'_>, fetch: Arc<dyn Fetch>) -> Vec<Problem> {
    let Ok(root) = cst::parse(instance_text) else { return Vec::new() };
    let Ok(instance) = serde_json::from_str::<Value>(instance_text) else { return Vec::new() };
    let schema_value = match serde_json::from_str::<Value>(schema.text) {
        Ok(value) => value,
        Err(error) => return vec![unusable_schema(schema.label, &format!("it is not valid JSON ({error})"))],
    };
    let built = jsonschema::options()
        .with_base_uri(schema.base_uri.to_owned())
        .with_retriever(FetchRetriever(fetch))
        .should_validate_formats(true)
        .build(&schema_value);
    let validator = match built {
        Ok(validator) => validator,
        Err(error) => return vec![unusable_schema(schema.label, &describe_build_error(&error))],
    };
    let index = LineIndex::new(instance_text);
    let mut problems: Vec<Problem> = validator
        .iter_errors(&instance)
        .flat_map(|error| violation_problems(&error, &root, &index))
        .collect();
    problems.sort_by_key(|p| p.start.map(|s| s.offset));
    problems
}

/// Validates a schema document against the meta-schema its `$schema` names.
///
/// Returns no problems when the text is not valid JSON.
pub fn validate_schema_document(schema_text: &str) -> Vec<Problem> {
    let Ok(root) = cst::parse(schema_text) else { return Vec::new() };
    let Ok(schema) = serde_json::from_str::<Value>(schema_text) else { return Vec::new() };
    let validator = match jsonschema::meta::validator_for(&schema) {
        Ok(validator) => validator,
        Err(error) => {
            let message = format!("This schema's meta-schema is not available: {error}");
            return vec![Problem::new(
                Severity::Warning,
                Source::Schema,
                "schema/unknown-meta-schema",
                message,
            )];
        }
    };
    let index = LineIndex::new(schema_text);
    let mut problems: Vec<Problem> = validator
        .iter_errors(&schema)
        .flat_map(|error| violation_problems(&error, &root, &index))
        .map(|mut problem| {
            problem.message = format!("Invalid schema: {}", problem.message);
            problem
        })
        .collect();
    problems.sort_by_key(|p| p.start.map(|s| s.offset));
    problems
}

/// Builds the single error reported when a schema cannot be used at all.
fn unusable_schema(label: &str, reason: &str) -> Problem {
    let message = format!("The schema {label} cannot be used: {reason}.");
    Problem::new(Severity::Error, Source::Schema, "schema/unusable", message)
}

/// Describes why building a validator failed, including where in the schema.
fn describe_build_error(error: &ValidationError<'_>) -> String {
    let at = error.instance_path().as_str();
    let text = error.to_string();
    let text = text.trim_end_matches('.');
    if at.is_empty() { text.to_owned() } else { format!("{text} (at {at} in the schema)") }
}

/// Turns one validation error into located problems.
///
/// `additionalProperties` and `unevaluatedProperties` yield one problem per unexpected
/// property, located on that property's key, because that is where the author must act.
fn violation_problems(error: &ValidationError<'_>, root: &Node, index: &LineIndex<'_>) -> Vec<Problem> {
    let pointer = error.instance_path().as_str().to_owned();
    let schema_pointer = error.schema_path().as_str().to_owned();
    let keyword = keyword_of(&schema_pointer);
    let unexpected = match error.kind() {
        ValidationErrorKind::AdditionalProperties { unexpected }
        | ValidationErrorKind::UnevaluatedProperties { unexpected } => unexpected.as_slice(),
        _ => &[],
    };
    if unexpected.is_empty() {
        let problem =
            Problem::new(Severity::Error, Source::Schema, &format!("schema/{keyword}"), error.to_string());
        return vec![locate(problem, pointer, schema_pointer, root, index, false)];
    }
    unexpected
        .iter()
        .map(|name| {
            let message = format!("Property \"{name}\" is not allowed here by the schema.");
            let problem =
                Problem::new(Severity::Error, Source::Schema, &format!("schema/{keyword}"), message);
            let child = format!("{pointer}/{}", escape_pointer_token(name));
            locate(problem, child, schema_pointer.clone(), root, index, true)
        })
        .collect()
}

/// Returns the schema keyword a schema pointer ends in (`type`, `required`, ...).
fn keyword_of(schema_pointer: &str) -> &str {
    schema_pointer
        .rsplit('/')
        .find(|token| !token.is_empty() && token.parse::<usize>().is_err())
        .unwrap_or("schema")
}

/// Attaches pointers and the source span of `pointer` to `problem`.
fn locate(
    mut problem: Problem,
    pointer: String,
    schema_pointer: String,
    root: &Node,
    index: &LineIndex<'_>,
    prefer_key: bool,
) -> Problem {
    let located = cst::locate_pointer(root, &pointer);
    problem.schema_pointer = Some(schema_pointer);
    problem.pointer = Some(pointer);
    let Some(located) = located else { return problem };
    let span = if prefer_key { located.key.unwrap_or(located.value) } else { located.value };
    index.locate(problem, span)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::uri::NoFetch;

    const SCHEMA: &str = r#"{
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "required": ["name"],
        "additionalProperties": false,
        "properties": {
            "name": {"type": "string", "minLength": 2},
            "age": {"type": "integer", "minimum": 0},
            "email": {"type": "string", "format": "email"},
            "address": {"$ref": "address.json"}
        }
    }"#;

    /// Validates `instance` against [`SCHEMA`] with nothing fetchable.
    fn check(instance: &str) -> Vec<Problem> {
        let schema =
            SchemaInput { text: SCHEMA, base_uri: "vault:///schemas/person.json", label: "person.json" };
        validate(instance, &schema, Arc::new(NoFetch))
    }

    /// A [`Fetch`] that serves one address schema, as a vault would.
    struct OneFile;

    impl Fetch for OneFile {
        fn fetch(&self, uri: &str) -> Result<String, String> {
            if uri == "vault:///schemas/address.json" {
                return Ok(r#"{"type":"object","required":["city"]}"#.to_owned());
            }
            Err(format!("{uri} not found"))
        }
    }

    #[test]
    fn valid_instance_has_no_problems() {
        let schema =
            SchemaInput { text: SCHEMA, base_uri: "vault:///schemas/person.json", label: "person.json" };
        let problems =
            validate(r#"{"name":"Ada","age":36,"address":{"city":"London"}}"#, &schema, Arc::new(OneFile));
        assert_eq!(problems, []);
    }

    #[test]
    fn violations_are_located_on_the_offending_value() {
        let instance = "{\n  \"name\": \"A\",\n  \"age\": -1,\n  \"email\": \"nope\"\n}";
        let schema =
            SchemaInput { text: SCHEMA, base_uri: "vault:///schemas/person.json", label: "person.json" };
        let problems = validate(instance, &schema, Arc::new(OneFile));
        let summary: Vec<_> = problems
            .iter()
            .map(|p| (p.code.as_str(), p.pointer.as_deref().unwrap(), p.start.unwrap().line))
            .collect();
        assert_eq!(
            summary,
            [("schema/minLength", "/name", 2), ("schema/minimum", "/age", 3), ("schema/format", "/email", 4)]
        );
    }

    #[test]
    fn each_unexpected_property_is_reported_on_its_key() {
        let instance = "{\"name\":\"Ada\",\n\"x\":1,\n\"y\":2}";
        let schema =
            SchemaInput { text: SCHEMA, base_uri: "vault:///schemas/person.json", label: "person.json" };
        let problems = validate(instance, &schema, Arc::new(OneFile));
        let lines: Vec<_> =
            problems.iter().map(|p| (p.pointer.as_deref().unwrap(), p.start.unwrap().line)).collect();
        assert_eq!(lines, [("/x", 2), ("/y", 3)]);
        assert!(problems[0].message.contains("\"x\" is not allowed"));
    }

    #[test]
    fn missing_required_property_points_at_the_object() {
        let problems = validate(
            r#"{"age": 3}"#,
            &SchemaInput { text: r#"{"required":["name"]}"#, base_uri: "vault:///s.json", label: "s.json" },
            Arc::new(NoFetch),
        );
        assert_eq!(problems.len(), 1);
        assert_eq!(problems[0].code, "schema/required");
        assert_eq!(problems[0].pointer.as_deref(), Some(""));
    }

    #[test]
    fn relative_refs_resolve_through_the_fetcher() {
        let schema =
            SchemaInput { text: SCHEMA, base_uri: "vault:///schemas/person.json", label: "person.json" };
        let problems = validate(r#"{"name":"Ada","address":{}}"#, &schema, Arc::new(OneFile));
        assert_eq!(problems.len(), 1);
        assert_eq!(problems[0].pointer.as_deref(), Some("/address"));
    }

    #[test]
    fn unresolvable_ref_is_one_clear_error() {
        let problems = check(r#"{"name":"Ada"}"#);
        assert_eq!(problems.len(), 1);
        assert_eq!(problems[0].code, "schema/unusable");
        assert!(problems[0].message.contains("person.json"), "{}", problems[0].message);
    }

    #[test]
    fn unreadable_schema_is_one_clear_error() {
        let schema = SchemaInput { text: "{not json", base_uri: "vault:///s.json", label: "s.json" };
        let problems = validate("{}", &schema, Arc::new(NoFetch));
        assert_eq!(problems[0].code, "schema/unusable");
    }

    #[test]
    fn invalid_instance_json_is_left_to_the_syntax_check() {
        assert_eq!(check("{"), []);
    }

    #[test]
    fn older_drafts_are_honoured() {
        let draft4 = r#"{"$schema":"http://json-schema.org/draft-04/schema#","type":"number","minimum":5,"exclusiveMinimum":true}"#;
        let schema = SchemaInput { text: draft4, base_uri: "vault:///d4.json", label: "d4.json" };
        assert_eq!(validate("5", &schema, Arc::new(NoFetch)).len(), 1);
        assert_eq!(validate("6", &schema, Arc::new(NoFetch)), []);
    }

    #[test]
    fn schema_documents_are_checked_against_their_meta_schema() {
        let bad =
            "{\n  \"$schema\": \"https://json-schema.org/draft/2020-12/schema\",\n  \"type\": \"strnig\"\n}";
        let problems = validate_schema_document(bad);
        assert_eq!(problems.len(), 1, "{problems:?}");
        assert_eq!(problems[0].pointer.as_deref(), Some("/type"));
        assert_eq!(problems[0].start.unwrap().line, 3);
        assert!(problems[0].message.starts_with("Invalid schema:"));
        assert_eq!(validate_schema_document(SCHEMA), []);
    }

    #[test]
    fn recognises_schema_documents() {
        assert!(is_schema_document(
            &serde_json::json!({"$schema": "http://json-schema.org/draft-07/schema#"})
        ));
        assert!(!is_schema_document(&serde_json::json!({"$schema": "./local.json"})));
        assert!(!is_schema_document(&serde_json::json!([])));
    }
}
