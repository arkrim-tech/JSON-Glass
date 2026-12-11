import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fuzzyFilter, fuzzyMatch } from '../../ui/js/fuzzy.js';

test('matches subsequences case-insensitively and reports positions', () => {
  assert.deepEqual(fuzzyMatch('fmt', 'Format document').positions, [0, 3, 5]);
  assert.equal(fuzzyMatch('xyz', 'Format document'), null);
});

test('ranks word starts and consecutive runs above scattered matches', () => {
  const ranked = fuzzyFilter('person', ['data/reports/one.json', 'schemas/person.schema.json', 'p/e/r/s/o/n.json'], (s) => s);
  assert.equal(ranked[0].item, 'schemas/person.schema.json');
});

test('an empty query keeps the given order and respects the limit', () => {
  assert.deepEqual(
    fuzzyFilter(' ', ['b', 'a', 'c'], (s) => s, 2).map((m) => m.item),
    ['b', 'a'],
  );
});

test('spaces in the query are ignored', () => {
  assert.ok(fuzzyMatch('sort keys', 'Sort keys'));
  assert.ok(fuzzyMatch('so ke', 'Sort keys'));
});
