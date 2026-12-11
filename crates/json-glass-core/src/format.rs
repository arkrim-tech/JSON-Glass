//! Lossless pretty printing, minifying and key sorting.
//!
//! The formatter re-emits the original text of every scalar and key, so numbers such as
//! `1.0`, `1e3` or a 40-digit integer, and string escapes such as `\u00e9`, survive untouched.

use serde::Deserialize;

use crate::cst::{self, Kind, LineIndex, Node};
use crate::problem::Problem;

/// How to indent nested values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase", tag = "kind", content = "width")]
pub enum Indent {
    /// A number of spaces per level (1 to 8; clamped).
    Spaces(u8),
    /// One tab per level.
    Tab,
    /// No whitespace at all.
    Minified,
}

/// Formatting options.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Style {
    /// Indentation of nested values.
    pub indent: Indent,
    /// Sort every object's keys by Unicode code point, at every depth.
    #[serde(default)]
    pub sort_keys: bool,
}

impl Default for Style {
    fn default() -> Self {
        Self { indent: Indent::Spaces(2), sort_keys: false }
    }
}

/// Formats `text` in `style`.
///
/// A pretty-printed result ends with one newline; a minified result has none.
///
/// # Errors
///
/// Returns the located syntax [`Problem`] when `text` is not valid JSON; invalid text is
/// never rewritten.
pub fn format(text: &str, style: Style) -> Result<String, Box<Problem>> {
    let root = cst::parse(text).map_err(|e| Box::new(LineIndex::new(text).syntax_problem(&e)))?;
    let unit = match style.indent {
        Indent::Spaces(width) => " ".repeat(usize::from(width.clamp(1, 8))),
        Indent::Tab => "\t".to_owned(),
        Indent::Minified => String::new(),
    };
    let mut writer = Writer {
        text,
        unit,
        pretty: style.indent != Indent::Minified,
        sort_keys: style.sort_keys,
        out: String::with_capacity(text.len()),
    };
    writer.node(&root, 0);
    if writer.pretty {
        writer.out.push('\n');
    }
    Ok(writer.out)
}

/// Output buffer and options for one formatting run.
struct Writer<'a> {
    text: &'a str,
    unit: String,
    pretty: bool,
    sort_keys: bool,
    out: String,
}

impl Writer<'_> {
    /// Starts a new line indented to `depth`, when pretty printing.
    fn newline(&mut self, depth: usize) {
        if !self.pretty {
            return;
        }
        self.out.push('\n');
        for _ in 0..depth {
            self.out.push_str(&self.unit);
        }
    }

    /// Writes `node` at nesting `depth`. Recursion is bounded by [`cst::MAX_DEPTH`].
    fn node(&mut self, node: &Node, depth: usize) {
        match &node.kind {
            Kind::Array(items) if items.is_empty() => self.out.push_str("[]"),
            Kind::Object(members) if members.is_empty() => self.out.push_str("{}"),
            Kind::Array(items) => {
                self.out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        self.out.push(',');
                    }
                    self.newline(depth + 1);
                    self.node(item, depth + 1);
                }
                self.newline(depth);
                self.out.push(']');
            }
            Kind::Object(members) => {
                let mut ordered: Vec<_> = members.iter().collect();
                if self.sort_keys {
                    ordered.sort_by(|a, b| a.key.cmp(&b.key));
                }
                self.out.push('{');
                for (i, member) in ordered.into_iter().enumerate() {
                    if i > 0 {
                        self.out.push(',');
                    }
                    self.newline(depth + 1);
                    self.out.push_str(&self.text[member.key_span.start..member.key_span.end]);
                    self.out.push_str(if self.pretty { ": " } else { ":" });
                    self.node(&member.value, depth + 1);
                }
                self.newline(depth);
                self.out.push('}');
            }
            _ => self.out.push_str(&self.text[node.span.start..node.span.end]),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"{"b":[1.0,1e3,123456789012345678901234567890],"a":{"z":"\u00e9","y":[]},"c":{}}"#;

    #[test]
    fn pretty_prints_with_two_spaces_and_keeps_scalars_verbatim() {
        let expected = "{\n  \"b\": [\n    1.0,\n    1e3,\n    123456789012345678901234567890\n  ],\n  \"a\": {\n    \"z\": \"\\u00e9\",\n    \"y\": []\n  },\n  \"c\": {}\n}\n";
        assert_eq!(format(SAMPLE, Style::default()).unwrap(), expected);
    }

    #[test]
    fn minify_round_trips_pretty_output() {
        let pretty = format(SAMPLE, Style { indent: Indent::Tab, sort_keys: false }).unwrap();
        assert!(pretty.contains("\n\t\t1.0"));
        let minified = format(&pretty, Style { indent: Indent::Minified, sort_keys: false }).unwrap();
        assert_eq!(minified, SAMPLE);
    }

    #[test]
    fn sorts_keys_at_every_depth() {
        let sorted = format(SAMPLE, Style { indent: Indent::Minified, sort_keys: true }).unwrap();
        assert_eq!(
            sorted,
            r#"{"a":{"y":[],"z":"\u00e9"},"b":[1.0,1e3,123456789012345678901234567890],"c":{}}"#
        );
    }

    #[test]
    fn formatting_is_idempotent() {
        let once = format(SAMPLE, Style { indent: Indent::Spaces(4), sort_keys: true }).unwrap();
        let twice = format(&once, Style { indent: Indent::Spaces(4), sort_keys: true }).unwrap();
        assert_eq!(once, twice);
    }

    #[test]
    fn refuses_invalid_json_with_a_located_problem() {
        let problem = format("{\n  \"a\": 1,\n}", Style::default()).unwrap_err();
        assert_eq!(problem.start.map(|p| p.line), Some(3));
        assert!(problem.message.contains("Trailing commas"));
    }

    #[test]
    fn style_deserialises_from_the_ui_shape() {
        let style: Style =
            serde_json::from_str(r#"{"indent":{"kind":"spaces","width":4},"sortKeys":true}"#).unwrap();
        assert_eq!(style, Style { indent: Indent::Spaces(4), sort_keys: true });
        let tab: Style = serde_json::from_str(r#"{"indent":{"kind":"tab"}}"#).unwrap();
        assert_eq!(tab.indent, Indent::Tab);
    }
}
