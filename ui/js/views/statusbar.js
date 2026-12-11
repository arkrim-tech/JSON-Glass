/**
 * @file The status bar along the bottom of the window.
 */

import { formatBytes, h } from '../dom.js';
import { settings } from '../settings.js';
import { bus, state } from '../state.js';

/**
 * Builds the status bar and keeps it in sync.
 *
 * @param {() => void} onProblems Called when the problem count is clicked.
 * @returns {HTMLElement} The status bar.
 */
export function createStatusBar(onProblems) {
  const vault = h('span.status-item');
  const problems = h('button.status-item.status-button', { type: 'button', title: 'Show problems', onclick: onProblems });
  const kind = h('span.status-item');
  const cursor = h('span.status-item');
  const indent = h('span.status-item');
  const size = h('span.status-item');
  const bar = h('footer.status-bar', {}, vault, h('span.status-spacer'), problems, kind, cursor, indent, size);
  const render = () => {
    const doc = state.active;
    vault.textContent = state.vault ? state.vault.name : '';
    indent.textContent = settings.indentKind === 'tab' ? 'Tabs' : `Spaces: ${settings.indentWidth}`;
    for (const item of [problems, kind, cursor, size, indent]) item.hidden = !doc;
    if (!doc) return;
    renderProblemCount(problems, doc);
    kind.textContent = documentKind(doc);
    const position = doc.editor.cursor();
    cursor.textContent = `Ln ${position.line}, Col ${position.column}`;
    size.textContent = formatBytes(new Blob([doc.editor.value]).size);
  };
  for (const event of ['active', 'analysis', 'cursor', 'vault', 'settings', 'text']) bus.on(event, render);
  render();
  return bar;
}

/**
 * Names what kind of document the analysis found.
 *
 * @param {import('../state.js').Doc} doc The document.
 * @returns {string} `JSON-LD`, `JSON Schema` or `JSON`.
 */
function documentKind(doc) {
  if (doc.analysis?.schema?.origin === 'meta-schema') return 'JSON Schema';
  return doc.analysis?.jsonLd ? 'JSON-LD' : 'JSON';
}

/**
 * Shows the active document's error and warning counts.
 *
 * @param {HTMLElement} element The status item.
 * @param {import('../state.js').Doc} doc The document.
 * @returns {void}
 */
function renderProblemCount(element, doc) {
  const list = doc.analysis?.problems ?? [];
  const errors = list.filter((p) => p.severity === 'error').length;
  const warnings = list.filter((p) => p.severity === 'warning').length;
  element.className = `status-item status-button ${errors ? 'error' : warnings ? 'warning' : 'ok'}`;
  element.textContent = !doc.analysis ? 'Checking…' : errors + warnings === 0 ? '✓ Valid' : `✕ ${errors}  ⚠ ${warnings}`;
  element.setAttribute('aria-label', `${errors} errors, ${warnings} warnings`);
}
