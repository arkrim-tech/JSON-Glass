import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  draftErrors,
  fromDraft,
  isAbsoluteUrl,
  joinPatterns,
  mappedPath,
  missingFiles,
  moveItem,
  splitPatterns,
  toDraft,
  withContextMapping,
} from '../../ui/js/vaultconfig.js';

const CONFIG = {
  schemas: [
    { fileMatch: ['OAPR-Example1.json'], schema: 'OAPR-schema.json' },
    { fileMatch: ['data/*.json', 'more/**/*.json'], schema: 'schemas/person.json' },
  ],
  contexts: {
    'https://z.example/ctx': 'z.jsonld',
    'https://authenticmemory.org/ns/oapr/v1/namespaced': 'OAPR-schema.jsonld',
  },
};

test('settings round-trip through editable rows', () => {
  const draft = toDraft(CONFIG);
  assert.equal(draft.schemas[1].patterns, 'data/*.json, more/**/*.json');
  assert.deepEqual(
    draft.contexts.map((row) => row.url),
    ['https://authenticmemory.org/ns/oapr/v1/namespaced', 'https://z.example/ctx'],
  );
  assert.deepEqual(fromDraft(draft), CONFIG);
});

test('rows are copies, so editing them leaves the settings alone', () => {
  const draft = toDraft(CONFIG);
  draft.schemas[0].schema = 'other.json';
  draft.contexts.pop();
  assert.equal(CONFIG.schemas[0].schema, 'OAPR-schema.json');
  assert.equal(Object.keys(CONFIG.contexts).length, 2);
});

test('missing sections read as empty', () => {
  assert.deepEqual(toDraft({}), { schemas: [], contexts: [] });
});

test('patterns split on commas and new lines and are trimmed', () => {
  assert.deepEqual(splitPatterns(' a.json,\n b/*.json ,, '), ['a.json', 'b/*.json']);
});

test('patterns with commas, backslashes and outer spaces survive editing', () => {
  const fileMatch = ['a, b.json', 'c\\d.json', 'e\\,f.json', ' g.json ', '  h.json', ' ', 'i\\', 'j\nk.json', 'l*.json'];
  assert.deepEqual(splitPatterns(joinPatterns(fileMatch)), fileMatch);
  const config = { schemas: [{ fileMatch, schema: 's.json' }], contexts: {} };
  assert.deepEqual(fromDraft(toDraft(config)), config);
  assert.equal(joinPatterns(['a,b.json', 'c.json']), 'a\\,b.json, c.json');
  assert.deepEqual(splitPatterns('a\\,b.json, c\\d.json'), ['a,b.json', 'c\\d.json']);
});

test('fromDraft trims URLs, paths and schema names', () => {
  const config = fromDraft({ schemas: [{ patterns: 'a.json', schema: ' s.json ' }], contexts: [{ url: ' https://x.example/c ', path: ' c.jsonld ' }] });
  assert.deepEqual(config, { schemas: [{ fileMatch: ['a.json'], schema: 's.json' }], contexts: { 'https://x.example/c': 'c.jsonld' } });
});

test('valid rows have no errors', () => {
  assert.deepEqual(draftErrors(toDraft(CONFIG)), []);
});

test('each unusable field is reported once with its row', () => {
  const errors = draftErrors({
    schemas: [{ patterns: ' , ', schema: '' }],
    contexts: [
      { url: 'ctx.jsonld', path: 'a.jsonld' },
      { url: 'https://x.example/c', path: '' },
      { url: 'https://x.example/c', path: 'b.jsonld' },
    ],
  });
  assert.deepEqual(
    errors.map(({ section, index, field }) => `${section}[${index}].${field}`),
    ['schemas[0].patterns', 'schemas[0].schema', 'contexts[0].url', 'contexts[1].path', 'contexts[2].url'],
  );
  assert.match(errors.at(-1).message, /already mapped/);
});

test('only absolute URLs can be mapped', () => {
  assert.equal(isAbsoluteUrl('https://schema.org'), true);
  assert.equal(isAbsoluteUrl('http://json-schema.org/draft-07/schema#'), true);
  assert.equal(isAbsoluteUrl('ctx/people.jsonld'), false);
  assert.equal(isAbsoluteUrl('https:// spaced'), false);
  assert.equal(isAbsoluteUrl(''), false);
});

test('withContextMapping adds or replaces one mapping without changing the input', () => {
  const changed = withContextMapping(CONFIG, 'https://z.example/ctx', 'new.jsonld');
  assert.equal(changed.contexts['https://z.example/ctx'], 'new.jsonld');
  assert.equal(CONFIG.contexts['https://z.example/ctx'], 'z.jsonld');
  assert.equal(changed.schemas, CONFIG.schemas);
  assert.deepEqual(withContextMapping({}, 'https://a.example', 'a.jsonld'), { schemas: [], contexts: { 'https://a.example': 'a.jsonld' } });
});

test('a fragment does not make a mapping a different one', () => {
  assert.equal(mappedPath(CONFIG, 'https://z.example/ctx#v'), 'z.jsonld');
  assert.equal(mappedPath({ contexts: { 'https://a.example/s#': 's.json' } }, 'https://a.example/s#'), 's.json');
  assert.equal(mappedPath(CONFIG, 'https://other.example/'), undefined);
  assert.equal(mappedPath({}, 'https://other.example/'), undefined);
  const changed = withContextMapping({ contexts: { 'https://a.example/s#': 'old.json' } }, 'https://a.example/s#', 'new.json');
  assert.deepEqual(changed.contexts, { 'https://a.example/s': 'new.json' });
});

test('moveItem swaps neighbours and stops at the ends', () => {
  const list = ['a', 'b', 'c'];
  assert.equal(moveItem(list, 1, -1), true);
  assert.deepEqual(list, ['b', 'a', 'c']);
  assert.equal(moveItem(list, 0, -1), false);
  assert.equal(moveItem(list, 2, 1), false);
  assert.deepEqual(list, ['b', 'a', 'c']);
});

test('missingFiles lists referenced files that are not in the vault', () => {
  const draft = toDraft(CONFIG);
  const missing = missingFiles(draft, new Set(['OAPR-schema.json', 'OAPR-schema.jsonld']));
  assert.deepEqual([...missing].sort(), ['schemas/person.json', 'z.jsonld']);
});
