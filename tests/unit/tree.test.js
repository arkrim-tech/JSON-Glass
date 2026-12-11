import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildTree, decodeString, escapePointerToken, nodeAtOffset, nodeAtPointer, summarize } from '../../ui/js/json/tree.js';

const TEXT = '{\n  "name": "Ada",\n  "tags": ["x", {"deep": null}],\n  "a/b": 1,\n  "n": 2,\n  "n": 3\n}';

test('builds nodes with types, pointers and offsets', () => {
  const root = buildTree(TEXT);
  assert.equal(root.type, 'object');
  assert.deepEqual(
    root.children.map((c) => [c.key, c.type, c.pointer]),
    [
      ['name', 'string', '/name'],
      ['tags', 'array', '/tags'],
      ['a/b', 'number', '/a~1b'],
      ['n', 'number', '/n'],
      ['n', 'number', '/n'],
    ],
  );
  const tags = root.children[1];
  assert.equal(TEXT.slice(tags.start, tags.end), '["x", {"deep": null}]');
  assert.equal(TEXT.slice(tags.keyStart, tags.keyStart + 6), '"tags"');
  assert.equal(tags.children[1].children[0].pointer, '/tags/1/deep');
  assert.equal(root.end, TEXT.length);
});

test('finds the innermost node at an offset, including on keys', () => {
  const root = buildTree(TEXT);
  assert.equal(nodeAtOffset(root, TEXT.indexOf('null')).pointer, '/tags/1/deep');
  assert.equal(nodeAtOffset(root, TEXT.indexOf('"tags"') + 2).pointer, '/tags');
  assert.equal(nodeAtOffset(root, 1).pointer, '');
  assert.equal(nodeAtOffset(root, TEXT.length + 5), null);
});

test('resolves pointers; the last duplicate key wins', () => {
  const root = buildTree(TEXT);
  assert.equal(nodeAtPointer(root, '/a~1b').raw, '1');
  assert.equal(nodeAtPointer(root, '/n').raw, '3');
  assert.equal(nodeAtPointer(root, '/tags/0').raw, '"x"');
  assert.equal(nodeAtPointer(root, '/missing/x'), null);
  assert.equal(nodeAtPointer(root, ''), root);
});

test('recovers what it can from malformed documents', () => {
  const root = buildTree('{"a": 1, "b": [1, 2,, oops], "c": {"d": ');
  assert.deepEqual(
    root.children.map((c) => c.key),
    ['a', 'b', 'c'],
  );
  assert.equal(root.children[1].children.length, 2);
  assert.equal(root.children[2].children.length, 0);
});

test('returns null when there is no value', () => {
  assert.equal(buildTree(''), null);
  assert.equal(buildTree('   '), null);
  assert.equal(buildTree('oops'), null);
});

test('terminates on deeply nested input', () => {
  const root = buildTree('['.repeat(5000));
  assert.equal(root.type, 'array');
});

test('summaries and helpers', () => {
  const root = buildTree(TEXT);
  assert.equal(summarize(root), '{5}');
  assert.equal(summarize(root.children[1]), '[2]');
  assert.equal(summarize(root.children[0]), '"Ada"');
  assert.equal(summarize(buildTree(`"${'x'.repeat(300)}"`)).length, 118);
  assert.equal(escapePointerToken('a/b~c'), 'a~1b~0c');
  assert.equal(decodeString('"a\\u00e9\\n"'), 'aé\n');
  assert.equal(decodeString('"bad\\q"'), 'bad\\q');
});
