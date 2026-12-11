//! A lossless, position-tracking RFC 8259 parser.
//!
//! `serde_json` discards where each value came from and normalises numbers. JSON Glass needs
//! both: diagnostics point at a line and column, and the formatter must not rewrite `1.0` as
//! `1` or `1e3` as `1000`. This parser keeps a byte span for every value and key so both can
//! work from the original text.

use crate::problem::{Position, Problem, Severity, Source};

/// Deepest nesting the parser accepts. Bounds recursion so hostile input cannot overflow the stack.
pub const MAX_DEPTH: usize = 512;

/// A half-open byte range `[start, end)` into the source text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Span {
    /// Byte offset of the first byte.
    pub start: usize,
    /// Byte offset one past the last byte.
    pub end: usize,
}

/// One `"key": value` entry of an object.
#[derive(Debug, Clone, PartialEq)]
pub struct Member {
    /// The key with its escapes decoded.
    pub key: String,
    /// Span of the key including its quotes.
    pub key_span: Span,
    /// The member's value.
    pub value: Node,
}

/// What kind of JSON value a [`Node`] is.
#[derive(Debug, Clone, PartialEq)]
pub enum Kind {
    /// `null`
    Null,
    /// `true` or `false`
    Bool,
    /// A number, kept as written.
    Number,
    /// A string, kept as written.
    String,
    /// An array and its items in order.
    Array(Vec<Node>),
    /// An object and its members in document order, duplicates included.
    Object(Vec<Member>),
}

/// A JSON value and where it sits in the source text.
#[derive(Debug, Clone, PartialEq)]
pub struct Node {
    /// The value's kind and children.
    pub kind: Kind,
    /// The value's span, from its first to its last character.
    pub span: Span,
}

/// A syntax error at a byte offset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyntaxError {
    /// What is wrong and, where the cause is recognisable, how to fix it.
    pub message: String,
    /// Byte offset where the error was detected.
    pub offset: usize,
}

/// Converts byte offsets into line, column and UTF-16 positions.
pub struct LineIndex<'a> {
    text: &'a str,
    /// Byte offset of the start of each line.
    line_starts: Vec<usize>,
}

impl<'a> LineIndex<'a> {
    /// Indexes the line starts of `text`.
    pub fn new(text: &'a str) -> Self {
        let mut line_starts = vec![0];
        line_starts.extend(text.match_indices('\n').map(|(i, _)| i + 1));
        Self { text, line_starts }
    }

    /// Returns the editor position of byte `offset` (clamped to the text and to a char boundary).
    pub fn position(&self, offset: usize) -> Position {
        let mut offset = offset.min(self.text.len());
        while !self.text.is_char_boundary(offset) {
            offset -= 1;
        }
        let line = self.line_starts.partition_point(|&start| start <= offset) - 1;
        let line_start = self.line_starts[line];
        let column = utf16_len(&self.text[line_start..offset]);
        // Summing per line would be quadratic over many lookups; one pass over the prefix is
        // linear and documents are small enough that this is not the bottleneck.
        let utf16_offset = utf16_len(&self.text[..offset]);
        Position { line: to_u32(line + 1), column: to_u32(column + 1), offset: to_u32(utf16_offset) }
    }

    /// Turns a [`SyntaxError`] into a located [`Problem`].
    pub fn syntax_problem(&self, error: &SyntaxError) -> Problem {
        let start = self.position(error.offset);
        let end = self.position(next_char_boundary(self.text, error.offset));
        Problem::new(Severity::Error, Source::Syntax, "syntax/invalid", &error.message).spanning(start, end)
    }

    /// Returns `problem` located at `span`.
    pub fn locate(&self, problem: Problem, span: Span) -> Problem {
        problem.spanning(self.position(span.start), self.position(span.end))
    }
}

/// Counts UTF-16 code units in `text`.
fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// Saturating conversion for positions; a document over 4 GiB is not editable here anyway.
fn to_u32(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

/// Returns the byte offset just after the character at `offset`.
fn next_char_boundary(text: &str, offset: usize) -> usize {
    text[offset.min(text.len())..].chars().next().map_or(text.len(), |c| offset + c.len_utf8())
}

/// Parses `text` as a single JSON value.
///
/// # Errors
///
/// Returns the first [`SyntaxError`], with a hint when the cause is a common habit from
/// JavaScript or JSON5 (comments, trailing commas, single quotes, unquoted keys).
pub fn parse(text: &str) -> Result<Node, SyntaxError> {
    let mut parser = Parser { text, bytes: text.as_bytes(), pos: 0 };
    parser.skip_bom();
    parser.skip_whitespace()?;
    if parser.pos >= parser.bytes.len() {
        return Err(parser.error("The document is empty. JSON needs one value, such as {} or []."));
    }
    let node = parser.value(0)?;
    parser.skip_whitespace()?;
    if parser.pos < parser.bytes.len() {
        return Err(parser
            .error("Unexpected text after the end of the JSON value. A document holds exactly one value."));
    }
    Ok(node)
}

/// Recursive-descent parser state.
struct Parser<'a> {
    text: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl Parser<'_> {
    /// Builds an error at the current position.
    fn error(&self, message: &str) -> SyntaxError {
        SyntaxError { message: message.to_owned(), offset: self.pos.min(self.bytes.len()) }
    }

    /// Returns the byte at the current position, if any.
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    /// Skips a UTF-8 byte order mark, which editors sometimes prepend.
    fn skip_bom(&mut self) {
        if self.text.starts_with('\u{feff}') {
            self.pos = '\u{feff}'.len_utf8();
        }
    }

    /// Skips JSON whitespace; rejects comments with a hint.
    fn skip_whitespace(&mut self) -> Result<(), SyntaxError> {
        while let Some(byte) = self.peek() {
            match byte {
                b' ' | b'\t' | b'\n' | b'\r' => self.pos += 1,
                b'/' => return Err(self.error("Comments are not allowed in JSON. Remove the comment.")),
                _ => break,
            }
        }
        Ok(())
    }

    /// Parses any value at nesting `depth`.
    fn value(&mut self, depth: usize) -> Result<Node, SyntaxError> {
        if depth > MAX_DEPTH {
            return Err(self.error("The document is nested too deeply (more than 512 levels)."));
        }
        match self.peek() {
            Some(b'{') => self.object(depth),
            Some(b'[') => self.array(depth),
            Some(b'"') => self.string().map(|(_, span)| Node { kind: Kind::String, span }),
            Some(b'-' | b'0'..=b'9') => self.number(),
            Some(b't') => self.literal("true", Kind::Bool),
            Some(b'f') => self.literal("false", Kind::Bool),
            Some(b'n') => self.literal("null", Kind::Null),
            Some(b'\'') => Err(self.error("Strings must use double quotes (\"), not single quotes (').")),
            Some(b']' | b'}' | b',' | b':') => Err(self.error("Expected a value here.")),
            Some(_) => Err(self.error(
                "Unexpected character. A value must be an object, array, string, number, true, false or null.",
            )),
            None => Err(self.error("Unexpected end of the document; a value is missing.")),
        }
    }

    /// Parses `true`, `false` or `null`.
    fn literal(&mut self, word: &str, kind: Kind) -> Result<Node, SyntaxError> {
        if !self.text[self.pos..].starts_with(word) {
            return Err(
                self.error("Unknown word. Did you mean true, false or null? Text needs double quotes.")
            );
        }
        let start = self.pos;
        self.pos += word.len();
        Ok(Node { kind, span: Span { start, end: self.pos } })
    }

    /// Parses a number without converting it.
    fn number(&mut self) -> Result<Node, SyntaxError> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => {
                self.pos += 1;
                if matches!(self.peek(), Some(b'0'..=b'9')) {
                    return Err(self.error("Numbers cannot have leading zeros."));
                }
            }
            Some(b'1'..=b'9') => self.digits(),
            _ => return Err(self.error("A digit is expected after the minus sign.")),
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            self.required_digits("A digit is expected after the decimal point.")?;
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            self.required_digits("A digit is expected in the exponent.")?;
        }
        Ok(Node { kind: Kind::Number, span: Span { start, end: self.pos } })
    }

    /// Consumes zero or more digits.
    fn digits(&mut self) {
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.pos += 1;
        }
    }

    /// Consumes one or more digits or fails with `message`.
    fn required_digits(&mut self, message: &str) -> Result<(), SyntaxError> {
        if !matches!(self.peek(), Some(b'0'..=b'9')) {
            return Err(self.error(message));
        }
        self.digits();
        Ok(())
    }

    /// Parses a string and returns its decoded value and span (quotes included).
    fn string(&mut self) -> Result<(String, Span), SyntaxError> {
        let start = self.pos;
        self.pos += 1;
        let mut decoded = String::new();
        loop {
            let chunk_start = self.pos;
            while let Some(byte) = self.peek() {
                if byte == b'"' || byte == b'\\' || byte < 0x20 {
                    break;
                }
                self.pos += 1;
            }
            decoded.push_str(&self.text[chunk_start..self.pos]);
            match self.peek() {
                Some(b'"') => {
                    self.pos += 1;
                    return Ok((decoded, Span { start, end: self.pos }));
                }
                Some(b'\\') => self.escape(&mut decoded)?,
                Some(_) => {
                    return Err(self.error(
                        "Line breaks and control characters are not allowed inside a string. Use \\n or close the string.",
                    ));
                }
                None => {
                    self.pos = start;
                    return Err(self.error("This string is never closed. Add a closing double quote."));
                }
            }
        }
    }

    /// Parses one backslash escape and appends what it stands for to `decoded`.
    fn escape(&mut self, decoded: &mut String) -> Result<(), SyntaxError> {
        self.pos += 1;
        let simple = match self.peek() {
            Some(b'"') => '"',
            Some(b'\\') => '\\',
            Some(b'/') => '/',
            Some(b'b') => '\u{8}',
            Some(b'f') => '\u{c}',
            Some(b'n') => '\n',
            Some(b'r') => '\r',
            Some(b't') => '\t',
            Some(b'u') => {
                self.pos += 1;
                decoded.push(self.unicode_escape()?);
                return Ok(());
            }
            _ => {
                self.pos -= 1;
                return Err(self.error(
                    "Invalid escape. Valid escapes are \\\" \\\\ \\/ \\b \\f \\n \\r \\t and \\uXXXX.",
                ));
            }
        };
        self.pos += 1;
        decoded.push(simple);
        Ok(())
    }

    /// Parses the hex digits of a `\u` escape, joining a surrogate pair when present.
    fn unicode_escape(&mut self) -> Result<char, SyntaxError> {
        let first = self.hex4()?;
        if !(0xD800..0xDC00).contains(&first) {
            // A lone low surrogate is legal JSON text but not a Unicode scalar; show U+FFFD.
            return Ok(char::from_u32(first).unwrap_or(char::REPLACEMENT_CHARACTER));
        }
        if !self.text[self.pos..].starts_with("\\u") {
            return Ok(char::REPLACEMENT_CHARACTER);
        }
        let rewind = self.pos;
        self.pos += 2;
        let second = self.hex4()?;
        if !(0xDC00..0xE000).contains(&second) {
            self.pos = rewind;
            return Ok(char::REPLACEMENT_CHARACTER);
        }
        let scalar = 0x10000 + ((first - 0xD800) << 10) + (second - 0xDC00);
        Ok(char::from_u32(scalar).unwrap_or(char::REPLACEMENT_CHARACTER))
    }

    /// Parses exactly four hex digits.
    fn hex4(&mut self) -> Result<u32, SyntaxError> {
        let digits = self.text.get(self.pos..self.pos + 4).unwrap_or("");
        let valid = digits.len() == 4 && digits.bytes().all(|b| b.is_ascii_hexdigit());
        let Some(value) = valid.then(|| u32::from_str_radix(digits, 16).ok()).flatten() else {
            return Err(self.error("A \\u escape needs exactly four hexadecimal digits."));
        };
        self.pos += 4;
        Ok(value)
    }

    /// Parses an array.
    fn array(&mut self, depth: usize) -> Result<Node, SyntaxError> {
        let start = self.pos;
        self.pos += 1;
        let mut items = Vec::new();
        self.skip_whitespace()?;
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(Node { kind: Kind::Array(items), span: Span { start, end: self.pos } });
        }
        loop {
            self.skip_whitespace()?;
            if self.peek() == Some(b']') {
                return Err(self.error("Trailing commas are not allowed. Remove the comma before ]."));
            }
            items.push(self.value(depth + 1)?);
            self.skip_whitespace()?;
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(Node { kind: Kind::Array(items), span: Span { start, end: self.pos } });
                }
                Some(_) => return Err(self.error("Expected , or ] after an array item.")),
                None => {
                    self.pos = start;
                    return Err(self.error("This array is never closed. Add a closing ]."));
                }
            }
        }
    }

    /// Parses an object.
    fn object(&mut self, depth: usize) -> Result<Node, SyntaxError> {
        let start = self.pos;
        self.pos += 1;
        let mut members = Vec::new();
        self.skip_whitespace()?;
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(Node { kind: Kind::Object(members), span: Span { start, end: self.pos } });
        }
        loop {
            self.skip_whitespace()?;
            members.push(self.member(depth)?);
            self.skip_whitespace()?;
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(Node { kind: Kind::Object(members), span: Span { start, end: self.pos } });
                }
                Some(_) => return Err(self.error("Expected , or } after an object member.")),
                None => {
                    self.pos = start;
                    return Err(self.error("This object is never closed. Add a closing }."));
                }
            }
        }
    }

    /// Parses one `"key": value` member.
    fn member(&mut self, depth: usize) -> Result<Member, SyntaxError> {
        let (key, key_span) = match self.peek() {
            Some(b'"') => self.string()?,
            Some(b'}') => {
                return Err(self.error("Trailing commas are not allowed. Remove the comma before }."));
            }
            Some(b'\'') => return Err(self.error("Keys must use double quotes (\"), not single quotes (').")),
            Some(_) => return Err(self.error("Object keys must be strings in double quotes.")),
            None => return Err(self.error("Unexpected end of the document inside an object.")),
        };
        self.skip_whitespace()?;
        if self.peek() != Some(b':') {
            return Err(self.error("Expected : after the object key."));
        }
        self.pos += 1;
        self.skip_whitespace()?;
        let value = self.value(depth + 1)?;
        Ok(Member { key, key_span, value })
    }
}

/// Where a JSON Pointer landed in a document.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Located {
    /// Span of the value the pointer names.
    pub value: Span,
    /// Span of the key that holds the value, when the parent is an object.
    pub key: Option<Span>,
}

/// Resolves an RFC 6901 JSON Pointer against a parsed document.
///
/// Returns `None` when the pointer does not name a value. For a duplicated key the last
/// occurrence wins, which is the value most JSON parsers keep.
pub fn locate_pointer(root: &Node, pointer: &str) -> Option<Located> {
    let mut current = Located { value: root.span, key: None };
    let mut node = root;
    if pointer.is_empty() {
        return Some(current);
    }
    for raw in pointer.strip_prefix('/')?.split('/') {
        let token = raw.replace("~1", "/").replace("~0", "~");
        match &node.kind {
            Kind::Object(members) => {
                let member = members.iter().rev().find(|m| m.key == token)?;
                node = &member.value;
                current = Located { value: node.span, key: Some(member.key_span) };
            }
            Kind::Array(items) => {
                node = items.get(token.parse::<usize>().ok()?)?;
                current = Located { value: node.span, key: None };
            }
            _ => return None,
        }
    }
    Some(current)
}

/// Escapes one reference token for use in a JSON Pointer.
pub fn escape_pointer_token(token: &str) -> String {
    token.replace('~', "~0").replace('/', "~1")
}

/// Reports every object key that appears more than once in the same object.
///
/// Duplicate keys are legal JSON but parsers disagree on which value survives, so each later
/// occurrence gets a warning.
pub fn duplicate_key_problems(root: &Node, index: &LineIndex<'_>) -> Vec<Problem> {
    let mut problems = Vec::new();
    let mut stack = vec![(root, String::new())];
    while let Some((node, pointer)) = stack.pop() {
        match &node.kind {
            Kind::Object(members) => {
                let mut seen = std::collections::HashSet::new();
                for member in members {
                    let child = format!("{pointer}/{}", escape_pointer_token(&member.key));
                    if !seen.insert(member.key.as_str()) {
                        let message = format!(
                            "Duplicate key \"{}\". Only one value survives parsing; remove or rename one.",
                            member.key
                        );
                        let problem =
                            Problem::new(Severity::Warning, Source::Syntax, "syntax/duplicate-key", message)
                                .at(child.clone());
                        problems.push(index.locate(problem, member.key_span));
                    }
                    stack.push((&member.value, child));
                }
            }
            Kind::Array(items) => {
                for (i, item) in items.iter().enumerate() {
                    stack.push((item, format!("{pointer}/{i}")));
                }
            }
            _ => {}
        }
    }
    problems.sort_by_key(|p| p.start.map(|s| s.offset));
    problems
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Parses `text` and returns the error message, panicking when it parses.
    fn error_of(text: &str) -> SyntaxError {
        parse(text).expect_err("expected a syntax error")
    }

    #[test]
    fn parses_every_value_kind() {
        let node = parse(r#"{"a":[1,-2.5e+3,true,false,null,"x\né"],"b":{}}"#).unwrap();
        let Kind::Object(members) = &node.kind else { panic!("not an object") };
        assert_eq!(members.len(), 2);
        let Kind::Array(items) = &members[0].value.kind else { panic!("not an array") };
        assert_eq!(items.len(), 6);
    }

    #[test]
    fn decodes_escapes_and_surrogate_pairs_in_keys() {
        let node = parse(r#"{"😀\t\"k\"": 1}"#).unwrap();
        let Kind::Object(members) = &node.kind else { panic!("not an object") };
        assert_eq!(members[0].key, "😀\t\"k\"");
    }

    #[test]
    fn accepts_a_byte_order_mark_and_surrounding_whitespace() {
        assert!(parse("\u{feff} \n[1]\n").is_ok());
    }

    #[test]
    fn explains_common_non_json_habits() {
        assert!(error_of("[1,]").message.contains("Trailing commas"));
        assert!(error_of(r#"{"a":1,}"#).message.contains("Trailing commas"));
        assert!(error_of("{'a':1}").message.contains("double quotes"));
        assert!(error_of("{a:1}").message.contains("double quotes"));
        assert!(error_of("// hi\n{}").message.contains("Comments"));
        assert!(error_of("[01]").message.contains("leading zeros"));
        assert!(error_of("").message.contains("empty"));
        assert!(error_of("{} {}").message.contains("after the end"));
        assert!(error_of("[nul]").message.contains("true, false or null"));
    }

    #[test]
    fn reports_unclosed_containers_at_their_opening() {
        assert_eq!(error_of("  [1, 2").offset, 2);
        assert_eq!(error_of(r#"{"a": "b"#).offset, 6);
    }

    #[test]
    fn rejects_excessive_nesting_without_overflowing() {
        let deep = "[".repeat(MAX_DEPTH + 2);
        assert!(error_of(&deep).message.contains("nested too deeply"));
    }

    #[test]
    fn positions_count_utf16_units() {
        let text = "{\n  \"é😀\": 1\n}";
        let index = LineIndex::new(text);
        let colon = text.find(':').unwrap();
        let position = index.position(colon);
        assert_eq!((position.line, position.column), (2, 8));
        assert_eq!(position.offset, 9);
    }

    #[test]
    fn locates_pointers_including_escaped_tokens() {
        let text = r#"{"a/b":{"c~d":[10,20]},"a/b":{"c~d":[30,40]}}"#;
        let root = parse(text).unwrap();
        let located = locate_pointer(&root, "/a~1b/c~0d/1").unwrap();
        assert_eq!(&text[located.value.start..located.value.end], "40");
        assert!(locate_pointer(&root, "/missing").is_none());
        assert!(locate_pointer(&root, "/a~1b/c~0d/9").is_none());
        assert_eq!(locate_pointer(&root, "").unwrap().value, root.span);
    }

    #[test]
    fn warns_on_each_duplicate_key() {
        let text = r#"{"a":1,"b":{"x":1,"x":2},"a":3}"#;
        let root = parse(text).unwrap();
        let problems = duplicate_key_problems(&root, &LineIndex::new(text));
        let pointers: Vec<_> = problems.iter().filter_map(|p| p.pointer.as_deref()).collect();
        assert_eq!(pointers, ["/b/x", "/a"]);
    }
}
