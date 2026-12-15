//! The diagnostic type shared by every validator in this crate.

use serde::Serialize;

/// How serious a [`Problem`] is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    /// The document is invalid.
    Error,
    /// The document is valid but probably not what the author meant.
    Warning,
    /// Context the author may want, such as a check that could not run.
    Info,
}

/// Which check produced a [`Problem`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Source {
    /// RFC 8259 syntax.
    Syntax,
    /// JSON Schema validation.
    Schema,
    /// JSON-LD 1.1 processing.
    JsonLd,
}

/// A position in a document, as editors count it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Position {
    /// 1-based line number.
    pub line: u32,
    /// 1-based column, counted in UTF-16 code units (what a webview text area uses).
    pub column: u32,
    /// 0-based offset from the start of the document, in UTF-16 code units.
    pub offset: u32,
}

/// One diagnostic about a document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    /// How serious the problem is.
    pub severity: Severity,
    /// The check that found it.
    pub source: Source,
    /// A stable machine-readable code, for example `schema/required`.
    pub code: String,
    /// A sentence a person can act on.
    pub message: String,
    /// JSON Pointer (RFC 6901) to the offending value, when known.
    pub pointer: Option<String>,
    /// JSON Pointer into the schema keyword that failed, for schema problems.
    pub schema_pointer: Option<String>,
    /// Where the offending text starts, when it could be located.
    pub start: Option<Position>,
    /// Where the offending text ends (exclusive), when it could be located.
    pub end: Option<Position>,
    /// The URL of an outside document the check needed and could not load, such as a remote
    /// JSON-LD context. The UI offers to map it to a vault file.
    pub resource: Option<String>,
}

impl Problem {
    /// Builds a problem with no location; attach one with [`Problem::at`] or [`Problem::spanning`].
    pub fn new(severity: Severity, source: Source, code: &str, message: impl Into<String>) -> Self {
        Self {
            severity,
            source,
            code: code.to_owned(),
            message: message.into(),
            pointer: None,
            schema_pointer: None,
            start: None,
            end: None,
            resource: None,
        }
    }

    /// Sets the JSON Pointer of the offending value.
    pub fn at(mut self, pointer: impl Into<String>) -> Self {
        self.pointer = Some(pointer.into());
        self
    }

    /// Names the outside document the check could not load.
    pub fn about(mut self, resource: impl Into<String>) -> Self {
        self.resource = Some(resource.into());
        self
    }

    /// Sets the start and end positions of the offending text.
    pub fn spanning(mut self, start: Position, end: Position) -> Self {
        self.start = Some(start);
        self.end = Some(end);
        self
    }
}
