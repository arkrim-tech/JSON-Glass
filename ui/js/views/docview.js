/**
 * @file The document area: a header with the path and view switch, the source editor and
 * the tree view of the active document.
 */

import { baseName, debounce, h } from '../dom.js';
import { icon } from '../icons.js';
import { nodeAtOffset } from '../json/tree.js';
import { bus, state } from '../state.js';
import { revealRange, setMode, treeOf } from '../workspace.js';
import { renderTree } from './treeview.js';

const MODES = [
  { mode: 'source', label: 'Source', iconName: 'code' },
  { mode: 'split', label: 'Split', iconName: 'split' },
  { mode: 'tree', label: 'Tree', iconName: 'tree' },
];

/** Expanded tree nodes per document, so switching tabs keeps each tree's shape. */
const expandedByDoc = new WeakMap();

/**
 * Returns the set of expanded pointers for a document's tree view.
 *
 * @param {import('../state.js').Doc} doc The document.
 * @returns {Set<string>} The document's expanded pointers.
 */
function expandedFor(doc) {
  if (!expandedByDoc.has(doc)) expandedByDoc.set(doc, new Set());
  return expandedByDoc.get(doc);
}

/**
 * Builds the document area and keeps it in sync with the active document.
 *
 * @param {(event: MouseEvent) => void} onMore Opens the document's "more" menu.
 * @param {HTMLElement} emptyState Shown when no document is open.
 * @returns {HTMLElement} The document area.
 */
export function createDocView(onMore, emptyState) {
  const crumbs = h('div.doc-crumbs');
  const modeSwitch = h('div.mode-switch', { role: 'group', 'aria-label': 'View' });
  const more = h('button.icon-button', { type: 'button', title: 'More actions', 'aria-label': 'More actions', onclick: onMore }, icon('more', 16));
  const header = h('header.doc-header', {}, crumbs, modeSwitch, more);
  const sourcePane = h('div.doc-source');
  const treePane = h('div.doc-tree', { role: 'tree', 'aria-label': 'Document tree' });
  const body = h('div.doc-body', {}, sourcePane, treePane);
  const view = h('main.doc-view', {}, header, body, emptyState);
  const parts = { view, crumbs, modeSwitch, sourcePane, treePane, body };
  const drawTree = () => renderActiveTree(treePane);
  const drawTreeSoon = debounce(drawTree, 150);
  bus.on('active', () => showActive(parts));
  bus.on('docs', () => state.active && renderCrumbs(crumbs, state.active));
  bus.on('mode', (doc) => doc === state.active && showActive(parts));
  bus.on('text', (doc) => doc === state.active && doc.mode !== 'source' && drawTreeSoon());
  bus.on('cursor', ({ doc }) => doc === state.active && doc.mode === 'split' && drawTreeSoon());
  showActive(parts);
  return view;
}

/**
 * Shows the active document in the configured mode, or the empty state.
 *
 * @param {object} parts The document area's elements.
 * @returns {void}
 */
function showActive({ view, crumbs, modeSwitch, sourcePane, treePane, body }) {
  const doc = state.active;
  view.classList.toggle('empty', !doc);
  if (!doc) {
    sourcePane.replaceChildren();
    treePane.replaceChildren();
    return;
  }
  body.dataset.mode = doc.mode;
  renderCrumbs(crumbs, doc);
  modeSwitch.replaceChildren(
    ...MODES.map(({ mode, label, iconName }) =>
      h(
        `button.mode-button${doc.mode === mode ? '.active' : ''}`,
        { type: 'button', title: `${label} view`, 'aria-pressed': String(doc.mode === mode), onclick: () => setMode(doc, mode) },
        icon(iconName, 15),
        h('span', {}, label),
      ),
    ),
  );
  if (sourcePane.firstChild !== doc.editor.element) sourcePane.replaceChildren(doc.editor.element);
  doc.editor.syncScroll();
  if (doc.mode !== 'source') renderActiveTree(treePane);
  if (doc.mode !== 'tree') doc.editor.focus();
}

/**
 * Draws the active document's tree, marking the node under the caret.
 *
 * @param {HTMLElement} treePane The tree container.
 * @returns {void}
 */
function renderActiveTree(treePane) {
  const doc = state.active;
  if (!doc || doc.mode === 'source') return;
  const root = treeOf(doc);
  const selected = doc.mode === 'split' ? nodeAtOffset(root, doc.editor.cursor().offset)?.pointer : undefined;
  renderTree(treePane, root, {
    expanded: expandedFor(doc),
    selected,
    onReveal: (node) => revealRange(doc, node.keyStart ?? node.start, node.end),
  });
}

/**
 * Draws the breadcrumb for a document's path.
 *
 * @param {HTMLElement} crumbs The breadcrumb container.
 * @param {import('../state.js').Doc} doc The document.
 * @returns {void}
 */
function renderCrumbs(crumbs, doc) {
  const folders = doc.path.split('/').slice(0, -1);
  const parts = folders.flatMap((folder) => [h('span.crumb', {}, folder), h('span.crumb-sep', {}, '/')]);
  parts.push(h('span.crumb.current', {}, baseName(doc.path)));
  if (doc.dirty) parts.push(h('span.crumb-dirty', { title: 'Unsaved changes' }, '●'));
  crumbs.replaceChildren(...parts);
}
