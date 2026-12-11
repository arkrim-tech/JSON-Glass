/**
 * @file A tolerant JSON tokenizer for syntax highlighting and for the tree view.
 *
 * It never throws: text that is not valid JSON becomes `invalid` tokens, so the editor
 * can colour a document while the owner is still typing it. Authoritative validation is
 * done by the Rust core; this module only has to agree with it on well-formed input.
 */

/**
 * @typedef {object} Token
 * @property {'brace'|'bracket'|'colon'|'comma'|'string'|'key'|'number'|'literal'|'whitespace'|'invalid'} type
 *   What the token is. A string directly followed by a colon is a `key`.
 * @property {number} start Offset of the first UTF-16 code unit.
 * @property {number} end Offset one past the last code unit.
 */

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const WHITESPACE = /[ \t\r\n]+/y;
const LITERAL = /true|false|null/y;
const PUNCTUATION = { '{': 'brace', '}': 'brace', '[': 'bracket', ']': 'bracket', ':': 'colon', ',': 'comma' };

/**
 * Finds the end of the string that starts at `start`.
 *
 * @param {string} text The document.
 * @param {number} start Offset of the opening quote.
 * @returns {{end: number, closed: boolean}} Where the string ends (exclusive) and whether
 *   it has a closing quote. An unclosed string ends at the line break.
 */
function scanString(text, start) {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') return { end: i + 1, closed: true };
    if (ch === '\n') return { end: i, closed: false };
    i += ch === '\\' ? 2 : 1;
  }
  return { end: text.length, closed: false };
}

/**
 * Matches a sticky regular expression at `pos`.
 *
 * @param {RegExp} pattern A regular expression with the `y` flag.
 * @param {string} text The document.
 * @param {number} pos Where to match.
 * @returns {number} The end offset of the match, or -1.
 */
function matchAt(pattern, text, pos) {
  pattern.lastIndex = pos;
  return pattern.test(text) ? pattern.lastIndex : -1;
}

/**
 * Reads the token that starts at `pos`.
 *
 * @param {string} text The document.
 * @param {number} pos Where the token starts.
 * @returns {Token} The token; always at least one code unit long.
 */
function readToken(text, pos) {
  const ch = text[pos];
  if (PUNCTUATION[ch]) return { type: PUNCTUATION[ch], start: pos, end: pos + 1 };
  if (ch === '"') {
    const { end, closed } = scanString(text, pos);
    return { type: closed ? 'string' : 'invalid', start: pos, end: Math.max(end, pos + 1) };
  }
  for (const [pattern, type] of [
    [WHITESPACE, 'whitespace'],
    [NUMBER, 'number'],
    [LITERAL, 'literal'],
  ]) {
    const end = matchAt(pattern, text, pos);
    if (end > pos) return { type, start: pos, end };
  }
  let end = pos + 1;
  while (end < text.length && !/[\s{}[\]:,"]/.test(text[end])) end += 1;
  return { type: 'invalid', start: pos, end };
}

/**
 * Splits `text` into tokens that cover it completely, in order.
 *
 * @param {string} text The document.
 * @returns {Token[]} The tokens. Strings that are object keys have type `key`.
 */
export function tokenize(text) {
  const tokens = [];
  let pos = 0;
  while (pos < text.length) {
    const token = readToken(text, pos);
    tokens.push(token);
    pos = token.end;
  }
  markKeys(tokens);
  return tokens;
}

/**
 * Retypes each string token that is followed by a colon as a `key`.
 *
 * @param {Token[]} tokens Tokens in document order; modified in place.
 * @returns {void}
 */
function markKeys(tokens) {
  let lastString = null;
  for (const token of tokens) {
    if (token.type === 'whitespace') continue;
    if (token.type === 'colon' && lastString) lastString.type = 'key';
    lastString = token.type === 'string' ? token : null;
  }
}
