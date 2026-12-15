/**
 * @file The right sidebar: validation status, the problem list and the outline.
 */

import { baseName, debounce, h } from '../dom.js';
import { icon } from '../icons.js';
import { nodeAtPointer } from '../json/tree.js';
import { checkUrl, downloadRemote, remoteCheck } from '../remote.js';
import { ACTION_LABELS, describeRemote } from '../remotestatus.js';
import { settings } from '../settings.js';
import { bus, state } from '../state.js';
import { isAbsoluteUrl, mappedPath, withoutFragment } from '../vaultconfig.js';
import { openFile, revealRange, treeOf } from '../workspace.js';
import { renderTree } from './treeview.js';

/** Outline expansion state per document. */
const outlineExpanded = new WeakMap();

/**
 * Builds the right sidebar.
 *
 * @param {object} actions Callbacks for the validation card's buttons.
 * @param {() => void} actions.chooseSchema Opens the schema picker for the active document.
 * @param {() => void} actions.removeSchema Removes the active document's schema association.
 * @param {(url: string) => void} actions.chooseLocalCopy Maps a remote URL to a vault file.
 * @param {(options?: {addContextUrl?: string}) => void} actions.openVaultSettings Opens the vault settings.
 * @returns {HTMLElement} The sidebar element.
 */
export function createRightBar(actions) {
  const status = h('div.validation-card');
  const vocabularies = h('div.vocab-card', { role: 'list', 'aria-label': 'Linked vocabularies' });
  const problems = h('div.problem-list', { role: 'list', 'aria-label': 'Problems' });
  const outline = h('div.outline', { role: 'tree', 'aria-label': 'Outline' });
  const problemsTab = h('button.side-tab.active', { type: 'button', role: 'tab' }, 'Problems');
  const outlineTab = h('button.side-tab', { type: 'button', role: 'tab' }, 'Outline');
  const problemsPane = h('div.side-pane', {}, status, vocabularies, problems);
  const outlinePane = h('div.side-pane.hidden', {}, outline);
  const select = (showOutline) => {
    problemsTab.classList.toggle('active', !showOutline);
    outlineTab.classList.toggle('active', showOutline);
    problemsPane.classList.toggle('hidden', showOutline);
    outlinePane.classList.toggle('hidden', !showOutline);
    if (showOutline) renderOutline(outline);
  };
  problemsTab.addEventListener('click', () => select(false));
  outlineTab.addEventListener('click', () => select(true));
  const renderAll = () => {
    renderStatus(status, actions);
    renderVocabularies(vocabularies);
    renderProblems(problems, problemsTab);
    if (!outlinePane.classList.contains('hidden')) renderOutline(outline);
  };
  const renderOutlineSoon = debounce(() => !outlinePane.classList.contains('hidden') && renderOutline(outline), 200);
  bus.on('active', renderAll);
  bus.on('analysis', (doc) => doc === state.active && renderAll());
  bus.on('text', (doc) => doc === state.active && renderOutlineSoon());
  bus.on('show-problems', () => select(false));
  bus.on('remote', () => renderVocabularies(vocabularies));
  bus.on('settings', (changes) => 'checkVocabularies' in changes && renderVocabularies(vocabularies));
  renderAll();
  return h(
    'aside.sidebar.right',
    { 'aria-label': 'Validation and outline' },
    h('div.side-tabs', { role: 'tablist' }, problemsTab, outlineTab),
    problemsPane,
    outlinePane,
  );
}

/**
 * @typedef {object} RightBarActions Callbacks for the validation card's buttons.
 * @property {() => void} chooseSchema Opens the schema picker for the active document.
 * @property {() => void} removeSchema Removes the active document's schema association.
 * @property {(url: string) => void} chooseLocalCopy Maps a remote URL to a vault file.
 * @property {(options?: {addContextUrl?: string}) => void} openVaultSettings Opens the vault settings.
 */

/**
 * Builds one line of the validation card.
 *
 * @param {'ok'|'error'|'warning'|'off'|'pending'} tone The line's state.
 * @param {string} label What was checked.
 * @param {string|Node} detail The result in words.
 * @param {...Node} extra Buttons for the line.
 * @returns {HTMLElement} The line.
 */
function statusLine(tone, label, detail, ...extra) {
  return line('status-line', tone, label, detail, extra);
}

/**
 * Builds a line with an icon for its tone, a label, a detail and optional buttons.
 *
 * @param {string} kind The line's class: `status-line` or `vocab-line`.
 * @param {'ok'|'error'|'warning'|'off'|'pending'} tone The line's state.
 * @param {string} label What the line is about.
 * @param {string|Node} detail The result in words.
 * @param {Node[]} extra Buttons for the line.
 * @returns {HTMLElement} The line.
 */
function line(kind, tone, label, detail, extra) {
  const iconName = { ok: 'check', error: 'error', warning: 'warning', off: 'info', pending: 'refresh' }[tone];
  const actions = extra.length ? h('div.status-actions', {}, ...extra) : null;
  return h(`div.${kind}.${tone}`, {}, icon(iconName, 15), h('div.status-text', {}, h('strong', {}, label), h('span', {}, detail), actions));
}

/**
 * Draws the "Linked vocabularies" list: one line per remote context or schema the active
 * document links, with its freshness and the action to take.
 *
 * @param {HTMLElement} card The list element.
 * @returns {void}
 */
function renderVocabularies(card) {
  const uses = state.active?.analysis?.remote ?? [];
  if (uses.length === 0) return card.replaceChildren();
  card.replaceChildren(h('div.vocab-title', {}, 'Linked vocabularies'), ...uses.map(vocabularyLine));
}

/**
 * Builds the line for one linked vocabulary.
 *
 * @param {import('../remotestatus.js').RemoteUse} use The linked vocabulary.
 * @returns {HTMLElement} The line.
 */
function vocabularyLine(use) {
  const row = describeRemote(use, remoteCheck(use.url), settings.checkVocabularies);
  const run = row.action === 'check' ? () => checkUrl(use.url) : () => downloadRemote(use.url);
  const button = row.action ? [h('button.link-button', { type: 'button', onclick: run }, ACTION_LABELS[row.action])] : [];
  const detail = h('span', {}, h('code.status-url', { title: use.url }, use.url), row.detail);
  const element = line('vocab-line', row.tone, row.text, detail, button);
  element.setAttribute('role', 'listitem');
  element.dataset.url = use.url;
  return element;
}

/**
 * Counts a document's problems by check and severity.
 *
 * @param {object} analysis The host's analysis.
 * @param {string} source `syntax`, `schema` or `json-ld`.
 * @returns {{errors: number, warnings: number}} The counts for that check.
 */
function countBySource(analysis, source) {
  const own = analysis.problems.filter((p) => p.source === source);
  return { errors: own.filter((p) => p.severity === 'error').length, warnings: own.filter((p) => p.severity === 'warning').length };
}

/**
 * Describes counts in words.
 *
 * @param {{errors: number, warnings: number}} counts Problem counts.
 * @param {string} okText Text when there are none.
 * @returns {{tone: 'ok'|'error'|'warning', text: string}} Tone and description.
 */
function describeCounts({ errors, warnings }, okText) {
  if (errors) return { tone: 'error', text: `${errors} error${errors === 1 ? '' : 's'}${warnings ? `, ${warnings} warning${warnings === 1 ? '' : 's'}` : ''}` };
  if (warnings) return { tone: 'warning', text: `${warnings} warning${warnings === 1 ? '' : 's'}` };
  return { tone: 'ok', text: okText };
}

/**
 * Draws the validation card: one line each for syntax, JSON Schema and JSON-LD.
 *
 * @param {HTMLElement} card The card element.
 * @param {RightBarActions} actions Button callbacks.
 * @returns {void}
 */
function renderStatus(card, actions) {
  const doc = state.active;
  if (!doc) return card.replaceChildren();
  const analysis = doc.analysis;
  if (!analysis) return card.replaceChildren(statusLine('pending', 'Checking…', ''));
  const syntax = analysis.validJson ? describeCounts(countBySource(analysis, 'syntax'), 'Well-formed') : { tone: 'error', text: 'Not well-formed' };
  card.replaceChildren(statusLine(syntax.tone, 'JSON', syntax.text), schemaLine(analysis, actions), jsonLdLine(analysis, actions));
}

/**
 * Builds the JSON Schema line of the validation card.
 *
 * @param {object} analysis The host's analysis.
 * @param {RightBarActions} actions Button callbacks.
 * @returns {HTMLElement} The line.
 */
function schemaLine(analysis, actions) {
  const choose = h('button.link-button', { type: 'button', onclick: actions.chooseSchema }, analysis.schema ? 'Change' : 'Choose schema…');
  if (!analysis.schema) {
    const unavailable = analysis.problems.find((p) => p.code === 'schema/not-available');
    if (unavailable) return unavailableLine('off', 'JSON Schema', 'Declared schema is not in the vault', unavailable.resource, actions, choose);
    return statusLine('off', 'JSON Schema', 'No schema', choose);
  }
  const { origin, label, path } = analysis.schema;
  const counts = describeCounts(countBySource(analysis, 'schema'), 'Valid');
  const name = path
    ? h('button.link-button', { type: 'button', title: `Open ${path}`, onclick: () => openFile(path) }, baseName(path))
    : h('span', { title: label }, 'meta-schema');
  const how = { 'meta-schema': 'This file is a schema · ', declared: 'From $schema · ', associated: '' }[origin];
  const detail = h('span', {}, `${counts.text} · ${how}`, name);
  const buttons =
    origin === 'associated'
      ? [choose, h('button.link-button', { type: 'button', onclick: actions.removeSchema }, 'Remove')]
      : origin === 'meta-schema'
        ? []
        : [choose];
  return statusLine(counts.tone, 'JSON Schema', detail, ...buttons);
}

/**
 * Builds the JSON-LD line of the validation card.
 *
 * @param {object} analysis The host's analysis.
 * @param {RightBarActions} actions Button callbacks.
 * @returns {HTMLElement} The line.
 */
function jsonLdLine(analysis, actions) {
  if (!analysis.jsonLd) return statusLine('off', 'JSON-LD', analysis.validJson ? 'Not a JSON-LD document (no @context)' : 'Not checked');
  const unavailable = analysis.problems.find((p) => p.code === 'json-ld/context-unavailable');
  if (unavailable) {
    const mapped = mappedPath(state.config, unavailable.resource ?? '');
    const summary = mapped ? `Skipped: the local copy ${mapped} could not be loaded` : 'Skipped: the context is not available offline';
    return unavailableLine('warning', 'JSON-LD', summary, unavailable.resource, actions);
  }
  const counts = describeCounts(countBySource(analysis, 'json-ld'), 'Valid JSON-LD 1.1');
  return statusLine(counts.tone, 'JSON-LD', counts.text);
}

/**
 * Builds a line for a check that could not use a remote document, naming its URL and
 * offering to map the URL to a local copy in the vault.
 *
 * @param {'warning'|'off'} tone The line's state.
 * @param {string} label What was checked.
 * @param {string} summary What happened, in words.
 * @param {string|null|undefined} url The document that could not be loaded.
 * @param {RightBarActions} actions Button callbacks.
 * @param {...HTMLElement} extra Further buttons, after the mapping buttons.
 * @returns {HTMLElement} The line.
 */
function unavailableLine(tone, label, summary, url, actions, ...extra) {
  // Only remote URLs can be mapped; a relative reference names a vault file directly.
  const mappable = Boolean(url) && isAbsoluteUrl(url) && !url.startsWith('vault:');
  const detail = h('span', {}, summary, url ? h('code.status-url', { title: url }, url) : null);
  const link = (text, run) => h('button.link-button', { type: 'button', onclick: run }, text);
  const mapped = mappable && mappedPath(state.config, url);
  const buttons = mappable ? [link(mapped ? 'Change local copy…' : 'Map to a vault file…', () => actions.chooseLocalCopy(url))] : [];
  const settingsButton = link('Vault settings…', () => actions.openVaultSettings(mappable && !mapped ? { addContextUrl: withoutFragment(url) } : {}));
  return statusLine(tone, label, detail, ...buttons, ...extra, settingsButton);
}

/**
 * Draws the problem list and the count on its tab.
 *
 * @param {HTMLElement} list The list element.
 * @param {HTMLElement} tab The Problems tab, whose label shows the count.
 * @returns {void}
 */
function renderProblems(list, tab) {
  const doc = state.active;
  const problems = doc?.analysis?.problems ?? [];
  tab.textContent = problems.length ? `Problems (${problems.length})` : 'Problems';
  if (!doc) return list.replaceChildren(h('p.panel-empty', {}, 'Open a file to validate it.'));
  if (problems.length === 0 && doc.analysis) return list.replaceChildren(h('p.panel-empty.good', {}, 'No problems found.'));
  list.replaceChildren(...problems.map((problem) => problemRow(doc, problem)));
}

/**
 * Builds one problem row; activating it shows the problem in the source.
 *
 * @param {import('../state.js').Doc} doc The document the problem belongs to.
 * @param {object} problem The diagnostic.
 * @returns {HTMLElement} The row.
 */
function problemRow(doc, problem) {
  const where = problem.start ? `Ln ${problem.start.line}, Col ${problem.start.column}` : 'Whole document';
  const go = () => goToProblem(doc, problem);
  return h(
    `div.problem.${problem.severity}`,
    { role: 'listitem', tabIndex: 0, onclick: go, onkeydown: (event) => event.key === 'Enter' && go() },
    icon(problem.severity === 'info' ? 'info' : problem.severity, 15),
    h(
      'div.problem-text',
      {},
      h('div.problem-message', {}, problem.message),
      h('div.problem-meta', {}, `${where} · ${problem.code}${problem.pointer ? ` · ${problem.pointer}` : ''}`),
    ),
  );
}

/**
 * Shows a problem's location in the source editor.
 *
 * @param {import('../state.js').Doc} doc The document.
 * @param {object} problem The diagnostic.
 * @returns {void}
 */
function goToProblem(doc, problem) {
  if (problem.start) return revealRange(doc, problem.start.offset, problem.end?.offset ?? problem.start.offset);
  const node = problem.pointer ? nodeAtPointer(treeOf(doc), problem.pointer) : null;
  if (node) revealRange(doc, node.keyStart ?? node.start, node.end);
}

/**
 * Draws the outline of the active document.
 *
 * @param {HTMLElement} outline The outline container.
 * @returns {void}
 */
function renderOutline(outline) {
  const doc = state.active;
  if (!doc) return outline.replaceChildren(h('p.panel-empty', {}, 'Open a file to see its outline.'));
  if (!outlineExpanded.has(doc)) outlineExpanded.set(doc, new Set());
  renderTree(outline, treeOf(doc), {
    expanded: outlineExpanded.get(doc),
    onReveal: (node) => revealRange(doc, node.keyStart ?? node.start, node.end),
  });
}
