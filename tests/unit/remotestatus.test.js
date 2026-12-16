import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CheckLog, describeRemote, localCopyText, urlsToCheck } from '../../ui/js/remotestatus.js';

const URL = 'https://example.org/ns/v1';
const cached = { url: URL, source: 'cached', path: '.json-glass/cache/example.org/ns-v1.json', downloadedAt: '2026-12-14T09:00:00Z' };
const bundled = { url: 'https://schema.org', source: 'bundled' };
const missing = { url: URL, source: 'missing' };
const vault = { url: URL, source: 'vault', path: 'record-schema.jsonld' };

test('vault files are never checked online and offer nothing', () => {
  const row = describeRemote(vault, undefined, true);
  assert.equal(row.tone, 'ok');
  assert.equal(row.action, null);
  assert.match(row.detail, /record-schema\.jsonld.*Not checked online/);
});

test('an up-to-date copy offers no download', () => {
  for (const use of [cached, bundled]) {
    const row = describeRemote(use, { status: 'current' }, true);
    assert.equal(row.text, 'Up to date');
    assert.equal(row.action, null);
  }
  assert.match(describeRemote(cached, { status: 'current' }, true).detail, /local copy from 2026-12-14/);
});

test('a newer online version offers an update, a missing copy a download', () => {
  assert.equal(describeRemote(cached, { status: 'outdated', size: 10 }, true).action, 'update');
  assert.equal(describeRemote(bundled, { status: 'outdated', size: 10 }, true).action, 'update');
  const absent = describeRemote(missing, { status: 'absent', size: 10 }, true);
  assert.equal(absent.action, 'download');
  assert.equal(absent.tone, 'warning');
});

test('a connection error is reported and validation keeps the local copy', () => {
  const check = { status: 'failed', message: 'could not connect to example.org: timed out', connection: true };
  const withCopy = describeRemote(cached, check, true);
  assert.equal(withCopy.text, 'Connection error');
  assert.equal(withCopy.tone, 'warning');
  assert.equal(withCopy.detail, 'Could not connect to example.org: timed out. Validating with the local copy from 2026-12-14.');
  assert.equal(withCopy.action, 'check');
  const withoutCopy = describeRemote(missing, check, true);
  assert.equal(withoutCopy.tone, 'error');
  assert.match(withoutCopy.detail, /no local copy/);
});

test('a server error is a failed check, not a connection error', () => {
  const row = describeRemote(cached, { status: 'failed', message: 'example.org answered HTTP 404 Not Found', connection: false }, true);
  assert.equal(row.text, 'Check failed');
  assert.match(row.detail, /^Example\.org answered HTTP 404/);
});

test('before a check, the row says whether online checks are on', () => {
  assert.match(describeRemote(cached, undefined, true).detail, /Not checked online yet/);
  assert.match(describeRemote(cached, undefined, false).detail, /Online checks are off/);
  assert.equal(describeRemote(missing, undefined, false).action, 'check');
  assert.equal(describeRemote(cached, { status: 'checking' }, true).tone, 'pending');
});

test('local copies are described in words', () => {
  assert.equal(localCopyText(bundled), 'the copy built into JSON Glass');
  assert.equal(localCopyText({ url: URL, source: 'cached' }), 'the local copy');
  assert.equal(localCopyText(missing), '');
});

test('only unchecked, non-vault URLs are checked unless forced', () => {
  const uses = [cached, bundled, vault, { url: 'https://c.example', source: 'missing' }];
  const checked = new Set(['https://schema.org']);
  assert.deepEqual(
    urlsToCheck(uses, (url) => checked.has(url), false),
    [URL, 'https://c.example'],
  );
  assert.deepEqual(
    urlsToCheck(uses, () => true, true),
    [URL, 'https://schema.org', 'https://c.example'],
  );
});

test('an answer is recorded only while its check is the latest', () => {
  const log = new CheckLog();
  const finish = log.begin(URL);
  assert.equal(log.get(URL).status, 'checking');
  assert.equal(finish({ status: 'current' }), true);
  assert.equal(log.get(URL).status, 'current');

  const late = log.begin(URL);
  log.clear();
  assert.equal(late({ status: 'outdated' }), false, 'another vault was opened');
  assert.equal(log.get(URL), undefined);
  const next = log.begin(URL);
  assert.equal(late({ status: 'outdated' }), false, 'the new vault checks the same URL');
  assert.equal(next({ status: 'absent' }), true);
  assert.equal(log.replace(URL, undefined, { status: 'current' }), false);
  assert.equal(log.get(URL).status, 'absent');
});
