import assert from 'node:assert/strict';
import { test } from 'node:test';

import { tokenize } from '../../ui/js/json/tokenize.js';

/**
 * Tokenizes `text` and returns `[type, source]` pairs without whitespace.
 *
 * @param {string} text The document.
 * @returns {Array<[string, string]>} Token types and their text.
 */
function pairs(text) {
  return tokenize(text)
    .filter((t) => t.type !== 'whitespace')
    .map((t) => [t.type, text.slice(t.start, t.end)]);
}

test('tokens cover the whole text in order', () => {
  const text = '{\n  "a": [1, -2.5e+3, true, null, "x\\"y"]\n}';
  const tokens = tokenize(text);
  assert.equal(tokens[0].start, 0);
  assert.equal(tokens.at(-1).end, text.length);
  tokens.slice(1).forEach((token, i) => assert.equal(token.start, tokens[i].end));
});

test('keys are distinguished from string values', () => {
  assert.deepEqual(pairs('{"a" : "b", "c":{"d":"e"}}'), [
    ['brace', '{'],
    ['key', '"a"'],
    ['colon', ':'],
    ['string', '"b"'],
    ['comma', ','],
    ['key', '"c"'],
    ['colon', ':'],
    ['brace', '{'],
    ['key', '"d"'],
    ['colon', ':'],
    ['string', '"e"'],
    ['brace', '}'],
    ['brace', '}'],
  ]);
});

test('numbers and literals are recognised', () => {
  assert.deepEqual(
    pairs('[0, -1.5, 2e10, true, false, null]').filter(([t]) => t === 'number' || t === 'literal'),
    [
      ['number', '0'],
      ['number', '-1.5'],
      ['number', '2e10'],
      ['literal', 'true'],
      ['literal', 'false'],
      ['literal', 'null'],
    ],
  );
});

test('malformed input becomes invalid tokens instead of throwing', () => {
  assert.deepEqual(pairs("{'a': nope}"), [
    ['brace', '{'],
    ['invalid', "'a'"],
    ['colon', ':'],
    ['invalid', 'nope'],
    ['brace', '}'],
  ]);
});

test('an unclosed string ends at the line break', () => {
  const text = '{"a": "oops\n}';
  assert.deepEqual(
    pairs(text).map(([type]) => type),
    ['brace', 'key', 'colon', 'invalid', 'brace'],
  );
});

test('escaped quotes and backslashes stay inside the string', () => {
  assert.deepEqual(
    pairs('["a\\\\", "b\\"c"]').filter(([t]) => t === 'string'),
    [
      ['string', '"a\\\\"'],
      ['string', '"b\\"c"'],
    ],
  );
});

test('empty text yields no tokens', () => {
  assert.deepEqual(tokenize(''), []);
});
