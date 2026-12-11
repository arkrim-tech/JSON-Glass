import assert from 'node:assert/strict';
import { test } from 'node:test';

import { editForKey } from '../../ui/js/editor/keys.js';

const PREFS = { indent: '  ', autoClose: true };

/**
 * Applies the edit for `key` to `text` with the caret (or selection) marked by `|`.
 *
 * @param {string} key The key pressed.
 * @param {string} marked Text with one `|` for a caret or two for a selection.
 * @param {object} [options] `shift` and preference overrides.
 * @returns {string|null} The resulting text with `|` at the caret, or `null` when unhandled.
 */
function press(key, marked, options = {}) {
  const start = marked.indexOf('|');
  const second = marked.indexOf('|', start + 1);
  const text = marked.replaceAll('|', '');
  const end = second < 0 ? start : second - 1;
  const edit = editForKey(key, options.shift ?? false, text, start, end, { ...PREFS, ...options });
  if (!edit) return null;
  const result = text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
  return `${result.slice(0, edit.caret)}|${result.slice(edit.caret)}`;
}

test('Tab inserts one indent level and Shift+Tab removes one', () => {
  assert.equal(press('Tab', '{|}'), '{  |}');
  assert.equal(press('Tab', '{|}', { indent: '\t' }), '{\t|}');
  assert.equal(press('Tab', '    "a|"', { shift: true }), '  "a|"');
  assert.equal(press('Tab', '"a|"', { shift: true }), null);
});

test('Enter keeps indentation and indents after an opening bracket', () => {
  assert.equal(press('Enter', '  "a": 1,|'), '  "a": 1,\n  |');
  assert.equal(press('Enter', '  "a": [|'), '  "a": [\n    |');
});

test('Enter between a bracket pair opens a block', () => {
  assert.equal(press('Enter', '  "a": {|}'), '  "a": {\n    |\n  }');
});

test('opening characters insert their partner', () => {
  assert.equal(press('{', '|'), '{|}');
  assert.equal(press('[', '"a": |,'), '"a": [|],');
  assert.equal(press('"', '{|}'), '{"|"}');
});

test('pairing stays out of the way next to other text', () => {
  assert.equal(press('"', '"abc|'), null);
  assert.equal(press('{', '|abc'), null);
});

test('typing a closer steps over an existing one', () => {
  assert.equal(press('}', '{|}'), '{}|');
  assert.equal(press('"', '"a|"'), '"a"|');
  assert.equal(press('"', '"a\\|"'), null);
});

test('a selection is wrapped', () => {
  assert.equal(press('"', '|abc|'), '"abc"|');
  assert.equal(press('[', '|1, 2|'), '[1, 2]|');
});

test('Backspace inside an empty pair removes both characters', () => {
  assert.equal(press('Backspace', '{|}'), '|');
  assert.equal(press('Backspace', '{"a|"}'), null);
});

test('auto-close can be turned off', () => {
  assert.equal(press('{', '|', { autoClose: false }), null);
  assert.equal(press('Enter', '{|}', { autoClose: false }), '{\n  |\n}');
});
