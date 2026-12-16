/**
 * @file End-to-end tests: drive the real JSON Glass binary through WebDriver.
 *
 * Usage: `npm run test:e2e` after `cargo build -p json-glass`. On Linux without a display
 * the script re-runs itself under `xvfb-run`. Results go to stdout and to
 * `reports/e2e/results.json`; screenshots go to `reports/e2e/`.
 *
 * Set `JSON_GLASS_BIN` to test another binary (for example a release build).
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { KEYS, Session, sleep, startDriver } from './webdriver.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BINARY = process.env.JSON_GLASS_BIN ?? join(ROOT, 'target/debug', process.platform === 'win32' ? 'json-glass.exe' : 'json-glass');
const REPORTS = join(ROOT, 'reports/e2e');

/**
 * Re-runs this script under a virtual display when Linux has none.
 *
 * @returns {void} Exits the process with the child's status when it re-ran.
 */
function ensureDisplay() {
  if (process.platform !== 'linux' || process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return;
  const child = spawnSync('xvfb-run', ['-a', '-s', '-screen 0 1440x900x24', process.execPath, ...process.argv.slice(1)], { stdio: 'inherit' });
  if (child.error) {
    console.error('No display and xvfb-run is not available. Install xvfb or run inside a desktop session.');
    process.exit(1);
  }
  process.exit(child.status ?? 1);
}

/** In-page snippets shared by the tests. */
const page = {
  rightBar: 'return document.querySelector(".sidebar.right").innerText',
  editorText: 'return document.querySelector(".doc-source .editor-input").value',
  selection: 'const i = document.querySelector(".doc-source .editor-input"); return i.value.slice(i.selectionStart, i.selectionEnd)',
  statusBar: 'return document.querySelector(".status-bar").innerText',
  tabs: 'return [...document.querySelectorAll(".tab")].map((t) => t.innerText.trim())',
};

/**
 * Opens a file through the explorer, expanding its folder first when needed.
 *
 * @param {Session} session The WebDriver session.
 * @param {string} path Vault-relative path of the file.
 * @returns {Promise<void>} Resolves when the file's tab is active and analysed.
 */
async function openFromExplorer(session, path) {
  const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  if (folder) {
    await session.waitFor(
      `folder ${folder}`,
      `
      const row = document.querySelector('.explorer-row[data-path="' + arguments[0] + '"]');
      if (!row) return false;
      if (row.getAttribute('aria-expanded') !== 'true') row.click();
      return true;`,
      [folder],
    );
  }
  await session.click(`.explorer-row[data-path="${path}"]`);
  await session.waitFor(
    `${path} to be analysed`,
    `
    const tab = document.querySelector('.tab.active');
    return tab && tab.dataset.path === arguments[0] && !document.querySelector('.status-line.pending')
      && document.querySelectorAll('.status-line').length === 3;`,
    [path],
  );
}

/**
 * Replaces the editor's whole text by typing, as a person would.
 *
 * @param {Session} session The WebDriver session.
 * @param {string} text The text to type. Auto-closing brackets apply.
 * @returns {Promise<void>} Resolves when the text was typed.
 */
async function retype(session, text) {
  // Select-all is done in the page: WebKitWebDriver does not turn Ctrl+A into a selection.
  await session.execute('const input = document.querySelector(".doc-source .editor-input"); input.focus(); input.select();');
  // Delete first: typing a bracket over a selection wraps the selection instead of replacing it.
  await session.type(KEYS.backspace + text);
}

/**
 * Runs a command through the command palette.
 *
 * @param {Session} session The WebDriver session.
 * @param {string} query Text that selects the command as the first match.
 * @returns {Promise<void>} Resolves when the command was started.
 */
async function runCommand(session, query) {
  await session.chord(KEYS.ctrl, 'p');
  await session.waitFor('the palette', 'return Boolean(document.querySelector(".palette-input"))');
  await session.type(query);
  await session.type(KEYS.enter);
  await session.waitFor('the palette to close', 'return !document.querySelector(".palette-overlay")');
}

/**
 * A local stand-in for a vocabulary server: serves one JSON-LD context with an ETag and
 * answers 304 when the copy the app holds is current. Change `body` to publish a new version.
 */
const vocabularyServer = {
  body: '{ "@context": { "name": "http://xmlns.com/foaf/0.1/name" } }\n',
  requests: 0,
  /** Requests that named the current version's ETag and were answered 304. */
  notModified: 0,
  server: null,
  url: '',

  /**
   * Starts listening on a free port of 127.0.0.1.
   *
   * @returns {Promise<void>} Resolves when the server accepts connections.
   */
  start() {
    this.server = createServer((request, response) => {
      this.requests += 1;
      const etag = `"${createHash('sha256').update(this.body).digest('hex').slice(0, 16)}"`;
      if (request.headers['if-none-match'] === etag) {
        this.notModified += 1;
        return response.writeHead(304).end();
      }
      response.writeHead(200, { 'Content-Type': 'application/ld+json', ETag: etag }).end(this.body);
    });
    return new Promise((done) =>
      this.server.listen(0, '127.0.0.1', () => {
        this.url = `http://127.0.0.1:${this.server.address().port}/ns/people/v1`;
        done();
      }),
    );
  },

  /**
   * Stops the server, so that checks meet a refused connection.
   *
   * @returns {Promise<void>} Resolves when it is closed.
   */
  stop() {
    return new Promise((done) => (this.server?.listening ? this.server.close(() => done()) : done()));
  },
};

/**
 * Turns the online checks of linked vocabularies on or off in the settings dialog. The
 * preference outlives the app, so tests set it rather than rely on its default.
 *
 * @param {Session} session The WebDriver session.
 * @param {boolean} on Whether checks run by themselves.
 * @returns {Promise<void>} Resolves when the setting is applied and the dialog closed.
 */
async function setOnlineChecks(session, on) {
  await session.chord(KEYS.ctrl, ',');
  await session.waitFor(
    'the online checks setting',
    `
    const toggle = document.querySelector('#setting-check-online-for-updates');
    if (toggle && toggle.checked !== arguments[0]) toggle.click();
    return Boolean(toggle);`,
    [on],
  );
  await session.click('.modal .button', 'Done');
  await session.waitFor('the settings to close', 'return !document.querySelector(".modal")');
}

/**
 * Waits until the vault's settings file holds what a test expects. The settings dialog closes
 * before the file is written.
 *
 * @param {string} vault Path of the temporary vault.
 * @param {string} description What is being waited for, for the failure message.
 * @param {(config: {schemas: object[], contexts: object}) => boolean} expected Tells whether the settings are right.
 * @returns {Promise<string>} The file's text.
 */
async function waitForConfig(vault, description, expected) {
  let text = '';
  for (let attempt = 0; attempt < 50; attempt += 1) {
    text = readFileSync(join(vault, '.json-glass/config.json'), 'utf8');
    if (expected(JSON.parse(text))) return text;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${description}; config.json is ${text}`);
}

/** Returns the text of the "Linked vocabularies" list. */
const vocabularyText = 'return document.querySelector(".vocab-card")?.innerText ?? ""';

/** The tests, in order. Each gets the session and the temporary vault's path. */
const TESTS = [
  [
    'opens the vault named on the command line',
    async (s) => {
      const rows = await s.execute('return [...document.querySelectorAll(".explorer-row")].map((r) => r.dataset.path)');
      assert.deepEqual(rows, ['data', 'linked-data', 'schemas']);
      assert.equal(await s.execute('return document.querySelector(".welcome").hidden'), true);
    },
  ],
  [
    'reports located schema violations for an associated file',
    async (s) => {
      await openFromExplorer(s, 'data/broken.json');
      const text = await s.execute(page.rightBar);
      assert.match(text, /Problems \(5\)/);
      assert.match(text, /5 errors/);
      assert.match(text, /Property "nickname" is not allowed here/);
      assert.equal(await s.execute('return document.querySelectorAll(".editor-dot.error").length'), 5);
      assert.equal(await s.execute('return document.querySelectorAll(".editor-marks .mark.error").length'), 5);
      await s.screenshotToDisk(join(REPORTS, '01-schema-errors.png'));
    },
  ],
  [
    'jumps from a problem to its place in the source',
    async (s) => {
      await s.click('.problem', 'France');
      assert.equal(await s.execute(page.selection), '"France"');
      assert.match(await s.execute(page.statusBar), /Ln 7, Col 16/);
    },
  ],
  [
    'accepts a valid file and resolves a relative $ref',
    async (s) => {
      await openFromExplorer(s, 'data/ada.json');
      const text = await s.execute(page.rightBar);
      assert.match(text, /No problems found/);
      assert.match(text, /Valid · person\.schema\.json/);
      assert.match(await s.execute(page.statusBar), /✓ Valid/);
    },
  ],
  [
    'uses the schema a file declares with $schema',
    async (s) => {
      await openFromExplorer(s, 'data/declared.json');
      assert.match(await s.execute(page.rightBar), /Valid · From \$schema · address\.schema\.json/);
    },
  ],
  [
    'checks a schema file against its meta-schema',
    async (s) => {
      await openFromExplorer(s, 'schemas/person.schema.json');
      assert.match(await s.execute(page.rightBar), /This file is a schema/);
      assert.match(await s.execute(page.statusBar), /JSON Schema/);
    },
  ],
  [
    'validates JSON-LD offline with the bundled schema.org context',
    async (s) => {
      await openFromExplorer(s, 'linked-data/person.jsonld');
      const text = await s.execute(page.rightBar);
      assert.match(text, /Valid JSON-LD 1\.1/);
      assert.match(text, /No problems found/);
    },
  ],
  [
    'warns about a term the @context does not define',
    async (s) => {
      await openFromExplorer(s, 'linked-data/typo.jsonld');
      const text = await s.execute(page.rightBar);
      assert.match(text, /1 warning/);
      assert.match(text, /"hompage" is not defined by the @context/);
      await s.screenshotToDisk(join(REPORTS, '02-json-ld-warning.png'));
    },
  ],
  [
    'warns about a misspelt vocabulary term and suggests the right one',
    async (s, vault) => {
      const record = {
        '@context': { prov: 'http://www.w3.org/ns/prov#' },
        '@type': 'prov:Entity',
        'prov:wasGeneratedby': { '@id': 'https://example.org/run/1' },
      };
      writeFileSync(join(vault, 'linked-data/provenance.jsonld'), `${JSON.stringify(record, null, 2)}\n`);
      await runCommand(s, 'refresh file list');
      await openFromExplorer(s, 'linked-data/provenance.jsonld');
      const text = await s.execute(page.rightBar);
      assert.match(text, /1 warning/);
      assert.match(text, /which is not defined by PROV-O\. Did you mean "prov:wasGeneratedBy"\?/);
      await runCommand(s, 'close tab');
      await s.waitFor('the tab to close', 'return !document.querySelector(\'.tab[data-path="linked-data/provenance.jsonld"]\')');
    },
  ],
  [
    'explains a syntax error while typing and refuses to format',
    async (s) => {
      await openFromExplorer(s, 'data/ada.json');
      await retype(s, '{"a": 1,}');
      assert.equal(await s.execute(page.editorText), '{"a": 1,}');
      await s.waitFor('the syntax problem', 'return document.querySelector(".sidebar.right").innerText.includes("Trailing commas are not allowed")');
      assert.match(await s.execute(page.rightBar), /Not well-formed/);
      assert.deepEqual(await s.execute(page.tabs), ['broken.json', 'ada.json', 'declared.json', 'person.schema.json', 'person.jsonld', 'typo.jsonld']);
      assert.equal(await s.execute('return document.querySelector(".tab.active").classList.contains("dirty")'), true);
      await s.chord(KEYS.shift, KEYS.alt, 'f');
      await s.waitFor('the format error notice', 'return Boolean(document.querySelector(".toast.error"))');
      assert.equal(await s.execute(page.editorText), '{"a": 1,}');
    },
  ],
  [
    'sorts keys, pretty prints losslessly and saves to disk',
    async (s, vault) => {
      await retype(s, '{"name":"Ada","email":"ada@example.org","age":36.0');
      await runCommand(s, 'sort keys');
      const expected = '{\n  "age": 36.0,\n  "email": "ada@example.org",\n  "name": "Ada"\n}\n';
      await s.waitFor('the formatted text', `return document.querySelector(".doc-source .editor-input").value === arguments[0]`, [expected]);
      await s.chord(KEYS.ctrl, 's');
      await s.waitFor('the tab to be clean', 'return !document.querySelector(".tab.active").classList.contains("dirty")');
      assert.equal(readFileSync(join(vault, 'data/ada.json'), 'utf8'), expected);
      await s.waitFor(
        'the schema error for 36.0 not being an integer to be absent',
        'return document.querySelector(".sidebar.right").innerText.includes("No problems found")',
      );
    },
  ],
  [
    'creates a new file from the keyboard',
    async (s, vault) => {
      await s.chord(KEYS.ctrl, 'n');
      await s.waitFor('the name prompt', 'return Boolean(document.querySelector(".modal input"))');
      await s.type('notes/todo');
      await s.type(KEYS.enter);
      await s.waitFor('the new tab', 'return document.querySelector(".tab.active")?.dataset.path === "notes/todo.json"');
      assert.equal(existsSync(join(vault, 'notes/todo.json')), true);
    },
  ],
  [
    'searches the vault and opens a hit at its line',
    async (s) => {
      await s.chord(KEYS.ctrl, KEYS.shift, 'f');
      await s.waitFor('the search field', 'return document.activeElement?.classList.contains("search-input")');
      await s.type('babbage');
      await s.click('.search-hit', 'Charles Babbage');
      await s.waitFor('the hit to open', 'return document.querySelector(".tab.active")?.dataset.path === "linked-data/person.jsonld"');
      assert.match(await s.execute(page.statusBar), /Ln 10, Col/);
    },
  ],
  [
    'shows the document as a tree and reveals a node in the source',
    async (s) => {
      await s.click('.mode-button', 'Split');
      await s.waitFor('tree rows', 'return document.querySelectorAll(".doc-tree .tree-row").length > 5');
      await s.execute('document.querySelector(\'.doc-tree .tree-row[data-pointer="/jobTitle"]\').click()');
      assert.equal(await s.execute(page.selection), '"jobTitle": "Mathematician"');
      await s.screenshotToDisk(join(REPORTS, '03-split-view.png'));
    },
  ],
  [
    'shows the application and third-party licences',
    async (s) => {
      await runCommand(s, 'show licences');
      await s.waitFor('the licences dialog', 'return Boolean(document.querySelector(".licence-text"))');
      const text = 'return document.querySelector(".licence-text").textContent';
      assert.match(await s.execute(text), /MIT License/);
      const focus = 'const t = document.querySelector(".licence-text"); t.focus(); return document.activeElement === t';
      assert.equal(await s.execute(focus), true, 'the licence text can be scrolled from the keyboard');
      const titles = await s.execute('return [...document.querySelectorAll(".licence-picker option")].map((o) => o.textContent)');
      assert.ok(titles.includes('Third-party notices'));
      await s.execute('const p = document.querySelector(".licence-picker"); p.value = String(arguments[0]); p.dispatchEvent(new Event("change"));', [
        titles.indexOf('Rust dependencies'),
      ]);
      assert.match(await s.execute(text), /crates\.io\/crates\/json-ld\//);
      await s.execute('document.querySelector(".modal-footer .primary").click()');
      await s.waitFor('the licences dialog to close', 'return !document.querySelector(".modal-overlay")');
    },
  ],
  [
    'switches to the light theme from the command palette',
    async (s) => {
      await runCommand(s, 'light theme');
      assert.equal(await s.execute('return document.documentElement.dataset.theme'), 'light');
      await s.screenshotToDisk(join(REPORTS, '04-light-theme.png'));
      await runCommand(s, 'light theme');
      assert.equal(await s.execute('return document.documentElement.dataset.theme'), 'dark');
    },
  ],
  [
    'associates a schema through the picker and stores it in the vault settings',
    async (s, vault) => {
      await openFromExplorer(s, 'notes/todo.json');
      await s.click('.status-actions .link-button', 'Choose schema');
      await s.waitFor('the schema picker', 'return Boolean(document.querySelector(".palette-input"))');
      await s.type('address');
      await s.type(KEYS.enter);
      await s.waitFor('the association to apply', 'return document.querySelector(".sidebar.right").innerText.includes("address.schema.json")');
      assert.match(await s.execute(page.rightBar), /2 errors|1 error/);
      const config = JSON.parse(readFileSync(join(vault, '.json-glass/config.json'), 'utf8'));
      assert.deepEqual(config.schemas[0], { fileMatch: ['notes/todo.json'], schema: 'schemas/address.schema.json' });
      await s.click('.status-actions .link-button', 'Remove');
      await s.waitFor('the association to be removed', 'return document.querySelector(".sidebar.right").innerText.includes("No schema")');
    },
  ],
  [
    'warns about duplicate keys',
    async (s) => {
      await retype(s, '{"a": 1, "a": 2');
      await s.waitFor('the duplicate key warning', 'return document.querySelector(".sidebar.right").innerText.includes("Duplicate key \\"a\\"")');
      assert.equal(await s.execute('return document.querySelectorAll(".editor-marks .mark.warning").length'), 1);
    },
  ],
  [
    'asks before closing a tab with unsaved changes and can discard them',
    async (s, vault) => {
      await s.chord(KEYS.ctrl, 'w');
      await s.waitFor('the unsaved changes dialog', 'return document.querySelector(".modal")?.innerText.includes("Unsaved changes")');
      await s.click('.modal .button', 'Cancel');
      assert.equal(await s.execute('return document.querySelector(".tab.active").dataset.path'), 'notes/todo.json');
      await s.chord(KEYS.ctrl, 'w');
      await s.click('.modal .button', "Don't save");
      await s.waitFor('the tab to close', 'return !document.querySelector(\'.tab[data-path="notes/todo.json"]\')');
      assert.equal(readFileSync(join(vault, 'notes/todo.json'), 'utf8'), '{\n  \n}\n');
    },
  ],
  [
    'renames and deletes a file from the explorer menu',
    async (s, vault) => {
      const openMenuOn = (path) =>
        s.execute(
          `
      const row = document.querySelector('.explorer-row[data-path="' + arguments[0] + '"]');
      const box = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + 20, clientY: box.top + 5 }));`,
          [path],
        );
      await openMenuOn('notes/todo.json');
      await s.click('.menu-item', 'Rename');
      await s.waitFor('the rename prompt', 'return document.querySelector(".modal input")?.value === "todo.json"');
      await s.type('done.json');
      await s.type(KEYS.enter);
      await s.waitFor('the renamed row', 'return Boolean(document.querySelector(\'.explorer-row[data-path="notes/done.json"]\'))');
      assert.equal(existsSync(join(vault, 'notes/done.json')), true);
      assert.equal(existsSync(join(vault, 'notes/todo.json')), false);
      await openMenuOn('notes/done.json');
      await s.click('.menu-item', 'Delete');
      await s.click('.modal .button.danger', 'Delete');
      await s.waitFor('the row to disappear', 'return !document.querySelector(\'.explorer-row[data-path="notes/done.json"]\')');
      assert.equal(existsSync(join(vault, 'notes/done.json')), false);
    },
  ],
  [
    'opens a file with the quick switcher',
    async (s) => {
      await s.chord(KEYS.ctrl, 'o');
      await s.waitFor('the quick switcher', 'return Boolean(document.querySelector(".palette-input"))');
      await s.type('brok');
      await s.type(KEYS.enter);
      await s.waitFor('the file to open', 'return document.querySelector(".tab.active")?.dataset.path === "data/broken.json"');
    },
  ],
  [
    'shows an outline that navigates the source',
    async (s) => {
      await s.click('.side-tab', 'Outline');
      await s.waitFor('outline rows', 'return document.querySelectorAll(".outline .tree-row").length >= 6');
      await s.execute('document.querySelector(\'.outline .tree-row[data-pointer="/age"]\').click()');
      assert.equal(await s.execute(page.selection), '"age": -4');
      await s.click('.side-tab', 'Problems');
    },
  ],
  [
    'applies settings immediately',
    async (s) => {
      await s.chord(KEYS.ctrl, ',');
      await s.waitFor('the settings dialog', 'return Boolean(document.querySelector("#setting-font-size"))');
      await s.execute('const select = document.querySelector("#setting-font-size"); select.value = "18"; select.dispatchEvent(new Event("change"));');
      assert.equal(await s.execute('return getComputedStyle(document.querySelector(".doc-source .editor")).getPropertyValue("--editor-font-size")'), '18px');
      await s.execute('const select = document.querySelector("#setting-font-size"); select.value = "14"; select.dispatchEvent(new Event("change"));');
      await s.click('.modal .button', 'Done');
    },
  ],
  [
    'warns about an unmapped remote context and maps it to a vault file from the panel',
    async (s, vault) => {
      writeFileSync(join(vault, 'linked-data/remote.jsonld'), '{\n  "@context": "https://example.org/ns/people/v1",\n  "name": "Ada"\n}\n');
      writeFileSync(join(vault, 'linked-data/people.context.jsonld'), '{ "@context": { "name": "http://xmlns.com/foaf/0.1/name" } }\n');
      await runCommand(s, 'refresh file list');
      await openFromExplorer(s, 'linked-data/remote.jsonld');
      const text = await s.execute(page.rightBar);
      assert.match(text, /Skipped: the context is not available offline/);
      assert.match(text, /https:\/\/example\.org\/ns\/people\/v1/);
      assert.match(text, /json-ld\/context-unavailable/);
      await s.screenshotToDisk(join(REPORTS, '04-unmapped-context.png'));
      await s.click('.status-line .link-button', 'Map to a vault file');
      await s.waitFor('the file picker', 'return Boolean(document.querySelector(".palette-input"))');
      await s.type('people.context');
      await s.type(KEYS.enter);
      await s.waitFor('the context to validate', 'return document.querySelector(".sidebar.right").innerText.includes("Valid JSON-LD 1.1")');
      const config = JSON.parse(readFileSync(join(vault, '.json-glass/config.json'), 'utf8'));
      assert.equal(config.contexts['https://example.org/ns/people/v1'], 'linked-data/people.context.jsonld');
      assert.equal(config.schemas.length, 1, 'the schema association is kept');
    },
  ],
  [
    'edits schema associations and URL mappings in the vault settings dialog',
    async (s, vault) => {
      await runCommand(s, 'vault settings');
      await s.waitFor('the vault settings dialog', 'return Boolean(document.querySelector(".vault-settings .config-row"))');
      await s.click('.config-add', 'Add URL mapping');
      await s.click('.modal .button', 'Save');
      await s.waitFor('the URL error', 'return document.querySelector(".vault-settings")?.innerText.includes("Enter an absolute URL")');
      // One at a time: removing a row redraws the others, so buttons found earlier are stale.
      await s.waitFor(
        'every URL mapping to be removed',
        `
        const remove = document.querySelector('.config-row[data-section="contexts"] [aria-label="Remove"]');
        remove?.click();
        return !remove;`,
      );
      await s.click('.config-add', 'Add schema association');
      await s.execute(`
        const select = document.querySelector('.config-row[data-section="schemas"][data-index="1"] select');
        select.value = 'schemas/person.schema.json';
        select.dispatchEvent(new Event('change'));`);
      assert.equal(
        await s.execute('return document.querySelector(\'.config-row[data-section="schemas"][data-index="1"] input\').value'),
        'linked-data/remote.jsonld',
      );
      await s.click('.modal .button', 'Save');
      await s.waitFor('the dialog to close', 'return !document.querySelector(".modal")');
      const config = JSON.parse(await waitForConfig(vault, 'the dialog to be saved', ({ schemas }) => schemas.length === 2));
      assert.deepEqual(config.contexts, {});
      assert.deepEqual(config.schemas[1], { fileMatch: ['linked-data/remote.jsonld'], schema: 'schemas/person.schema.json' });
      await s.waitFor('the context warning to return', 'return document.querySelector(".sidebar.right").innerText.includes("not available offline")');
      assert.match(await s.execute(page.rightBar), /errors? · person\.schema\.json/, 'the new association applies');
    },
  ],
  [
    'opens config.json from the dialog, creating it when missing, and keeps its tab current',
    async (s, vault) => {
      const file = join(vault, '.json-glass/config.json');
      const tab = 'return document.querySelector(".tab.active")?.dataset.path';
      rmSync(file);
      await runCommand(s, 'vault settings');
      await s.click('.config-add', 'Add URL mapping');
      await s.execute(`
        const input = document.querySelector('.config-row[data-section="contexts"] input');
        input.value = 'https://example.org/draft';
        input.dispatchEvent(new Event('input'));`);
      await s.click('.modal .button', 'Edit config.json');
      await s.waitFor('the question', 'return document.querySelector(".modal")?.innerText.includes("Discard changes?")');
      await s.click('.modal .button', 'Cancel');
      await s.waitFor(
        'the dialog with its draft',
        `return document.querySelector('.vault-settings .config-row[data-section="contexts"] input')?.value === 'https://example.org/draft'`,
      );
      await s.click('.modal .button', 'Edit config.json');
      await s.waitFor('the question again', 'return document.querySelector(".modal")?.innerText.includes("Discard changes?")');
      await s.click('.modal .button', 'Discard');
      await s.waitFor('the settings file', `${tab} === '.json-glass/config.json'`);
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).schemas.length, 2, 'the settings in use were written');

      await runCommand(s, 'vault settings');
      await s.execute('document.querySelector(\'.config-row[data-section="schemas"][data-index="1"] [aria-label="Remove"]\').click()');
      await s.click('.modal .button', 'Save');
      await s.waitFor('the dialog to close', 'return !document.querySelector(".modal")');
      const text = await waitForConfig(vault, 'the rule to be removed', ({ schemas }) => schemas.length === 1);
      await s.waitFor('the tab to follow', `${page.editorText} === ${JSON.stringify(text)}`);
      await runCommand(s, 'close tab');
      await s.waitFor('the tab to close', `${tab} !== '.json-glass/config.json'`);
    },
  ],
  [
    'offers to download a linked vocabulary that has no local copy, then validates with it',
    async (s, vault) => {
      await vocabularyServer.start();
      writeFileSync(join(vault, 'linked-data/linked.jsonld'), `{\n  "@context": "${vocabularyServer.url}",\n  "name": "Ada"\n}\n`);
      await runCommand(s, 'refresh file list');
      await openFromExplorer(s, 'linked-data/linked.jsonld');
      assert.equal(vocabularyServer.requests, 0, 'nothing is requested while online checks are off');
      // Turning checks on checks the active document; off again before other tabs are analysed.
      await setOnlineChecks(s, true);
      await setOnlineChecks(s, false);
      await s.waitFor('the download offer', `return (${vocabularyText.slice(7)}).includes("Not downloaded yet")`);
      assert.match(await s.execute(page.rightBar), /Skipped: the context is not available offline/);
      await s.click('.vocab-line .link-button', 'Download');
      await s.waitFor('the copy to be used', 'return document.querySelector(".sidebar.right").innerText.includes("Valid JSON-LD 1.1")');
      await s.waitFor('the up-to-date line', `return (${vocabularyText.slice(7)}).includes("Up to date")`);
      assert.doesNotMatch(await s.execute(vocabularyText), /Download/, 'no download is offered for a current copy');
      const index = JSON.parse(readFileSync(join(vault, '.json-glass/cache/index.json'), 'utf8'));
      const entry = index.entries[vocabularyServer.url];
      assert.equal(readFileSync(join(vault, entry.path), 'utf8'), vocabularyServer.body);
      await s.screenshotToDisk(join(REPORTS, '05-linked-vocabulary.png'));
    },
  ],
  [
    'offers an update when the online version changes, and nothing when it has not',
    async (s, vault) => {
      const { requests, notModified } = vocabularyServer;
      await runCommand(s, 'check linked vocabularies');
      await s.waitFor('the recheck', `return (${vocabularyText.slice(7)}).includes("Up to date")`);
      assert.equal(vocabularyServer.requests, requests + 1);
      assert.equal(vocabularyServer.notModified, notModified + 1, 'the check sent the ETag of the local copy');
      vocabularyServer.body = '{ "@context": { "name": "http://xmlns.com/foaf/0.1/name", "nick": "http://xmlns.com/foaf/0.1/nick" } }\n';
      await runCommand(s, 'check linked vocabularies');
      await s.waitFor('the update offer', `return (${vocabularyText.slice(7)}).includes("Update available")`);
      await s.click('.vocab-line .link-button', 'Download update');
      await s.waitFor('the updated copy', `return (${vocabularyText.slice(7)}).includes("Up to date")`);
      const index = JSON.parse(readFileSync(join(vault, '.json-glass/cache/index.json'), 'utf8'));
      assert.equal(readFileSync(join(vault, index.entries[vocabularyServer.url].path), 'utf8'), vocabularyServer.body);
    },
  ],
  [
    'reports a connection error and keeps validating with the local copy',
    async (s) => {
      await vocabularyServer.stop();
      await runCommand(s, 'check linked vocabularies');
      await s.waitFor('the connection error', `return (${vocabularyText.slice(7)}).includes("Connection error")`);
      const text = await s.execute(vocabularyText);
      assert.match(text, /Could not connect to 127\.0\.0\.1:\d+/);
      assert.match(text, /Validating with the local copy from \d{4}-\d{2}-\d{2}/);
      assert.match(await s.execute(page.rightBar), /Valid JSON-LD 1\.1/);
    },
  ],
  [
    'refuses file access outside the vault and unknown vault paths',
    async (s) => {
      const attempt = `
      const done = arguments[arguments.length - 1];
      window.__TAURI__.core.invoke(arguments[0], arguments[1]).then(() => done('allowed'), (error) => done(String(error)));`;
      const call = (command, args) =>
        s.execute(
          `return new Promise((resolve) => { const arguments_ = [${JSON.stringify(command)}, ${JSON.stringify(args)}, resolve]; (function () { ${attempt} }).apply(null, arguments_); })`,
        );
      assert.match(await call('read_file', { path: '../outside.json' }), /outside the vault/);
      assert.match(await call('write_file', { path: '/tmp/evil.json', text: '{}' }), /outside the vault/);
      assert.match(await call('open_recent', { path: '/' }), /not a recent vault/);
      assert.match(await call('check_remote', { url: 'http://169.254.169.254/latest/meta-data' }), /not linked by an open document/);
    },
  ],
];

/**
 * Runs every test against one application session.
 *
 * @param {Session} session The WebDriver session.
 * @param {string} vault Path of the temporary vault.
 * @returns {Promise<Array<{name: string, ok: boolean, error?: string, ms: number}>>} One result per test.
 */
async function runTests(session, vault) {
  const results = [];
  for (const [name, test] of TESTS) {
    const started = Date.now();
    try {
      await test(session, vault);
      results.push({ name, ok: true, ms: Date.now() - started });
      console.log(`ok ${results.length} - ${name}`);
    } catch (error) {
      results.push({ name, ok: false, error: String(error?.message ?? error), ms: Date.now() - started });
      console.log(`not ok ${results.length} - ${name}\n  ${String(error?.stack ?? error).replaceAll('\n', '\n  ')}`);
      await session
        .screenshotToDisk(join(REPORTS, `failure-${results.length}.png`))
        .catch((shotError) => console.error('Screenshot failed:', shotError.message));
    }
  }
  return results;
}

/**
 * Prepares a vault, starts the driver and the application, runs the tests and cleans up.
 *
 * @returns {Promise<number>} The process exit code: 0 when every test passed.
 */
async function main() {
  if (!existsSync(BINARY)) {
    console.error(`Application binary not found at ${BINARY}. Build it first: cargo build -p json-glass`);
    return 1;
  }
  mkdirSync(REPORTS, { recursive: true });
  const vault = mkdtempSync(join(tmpdir(), 'json-glass-e2e-'));
  cpSync(join(ROOT, 'examples/sample-vault'), vault, { recursive: true });
  const driver = await startDriver();
  let results;
  try {
    const session = await Session.open(BINARY, [vault]);
    try {
      await session.waitFor('the application to start', 'return document.body.dataset.ready === "true"');
      // Off first, so no test reaches a real server; the vocabulary tests use a local one.
      await setOnlineChecks(session, false);
      results = await runTests(session, vault);
    } finally {
      await session.close().catch((error) => console.error('Closing the session failed:', error.message));
    }
  } finally {
    driver.kill();
    await vocabularyServer.stop();
    rmSync(vault, { recursive: true, force: true });
  }
  const failed = results.filter((result) => !result.ok).length;
  writeFileSync(
    join(REPORTS, 'results.json'),
    `${JSON.stringify({ finishedAt: new Date().toISOString(), binary: BINARY, passed: results.length - failed, failed, results }, null, 2)}\n`,
  );
  console.log(`\n# e2e: ${results.length - failed} passed, ${failed} failed (${TESTS.length} total). Report: reports/e2e/results.json`);
  await sleep(100);
  return failed === 0 && results.length === TESTS.length ? 0 : 1;
}

ensureDisplay();
process.exit(await main());
