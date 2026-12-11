/**
 * @file The tab bar above the document view.
 */

import { baseName, h } from '../dom.js';
import { icon } from '../icons.js';
import { bus, state } from '../state.js';
import { openMenu } from '../widgets/menu.js';
import { activate, closeDoc } from '../workspace.js';

/**
 * Builds the tab bar and keeps it in sync with the open documents.
 *
 * @param {() => void} onNewTab Called by the "+" button.
 * @returns {HTMLElement} The tab bar.
 */
export function createTabBar(onNewTab) {
  const tabs = h('div.tabs', { role: 'tablist', 'aria-label': 'Open files' });
  const add = h(
    'button.icon-button.tab-add',
    { type: 'button', title: 'Open a file (Ctrl+O)', 'aria-label': 'Open a file', onclick: onNewTab },
    icon('plus', 16),
  );
  const bar = h('div.tab-bar', {}, tabs, add);
  const render = () => {
    tabs.replaceChildren(...state.docs.map(tabElement));
    tabs.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  bus.on('docs', render);
  bus.on('active', render);
  bus.on('analysis', render);
  return bar;
}

/**
 * Builds one tab.
 *
 * @param {import('../state.js').Doc} doc The tab's document.
 * @returns {HTMLElement} The tab element.
 */
function tabElement(doc) {
  const active = doc === state.active;
  const errors = doc.analysis?.problems.filter((p) => p.severity === 'error').length ?? 0;
  const close = h(
    'button.tab-close',
    {
      type: 'button',
      'aria-label': `Close ${baseName(doc.path)}`,
      title: 'Close (Ctrl+W)',
      onclick: (event) => {
        event.stopPropagation();
        closeDoc(doc);
      },
    },
    doc.dirty ? h('span.dirty-dot') : null,
    icon('close', 13),
  );
  return h(
    `div.tab${active ? '.active' : ''}${doc.dirty ? '.dirty' : ''}${errors ? '.has-errors' : ''}`,
    {
      role: 'tab',
      tabIndex: 0,
      title: doc.path,
      'aria-selected': String(active),
      'data-path': doc.path,
      onclick: () => activate(doc),
      onkeydown: (event) => event.key === 'Enter' && activate(doc),
      onauxclick: (event) => event.button === 1 && closeDoc(doc),
      oncontextmenu: (event) => {
        event.preventDefault();
        openMenu(event.clientX, event.clientY, tabMenu(doc));
      },
    },
    h('span.tab-name', {}, baseName(doc.path)),
    close,
  );
}

/**
 * Builds a tab's context menu.
 *
 * @param {import('../state.js').Doc} doc The tab's document.
 * @returns {Array<import('../widgets/menu.js').MenuItem>} The menu items.
 */
function tabMenu(doc) {
  const closeMany = async (docs) => {
    // Bounded by the number of open tabs; stops at the first tab the person keeps open.
    for (const other of docs) if (!(await closeDoc(other))) return;
  };
  return [
    { label: 'Close', run: () => closeDoc(doc) },
    { label: 'Close others', run: () => closeMany(state.docs.filter((d) => d !== doc)) },
    { label: 'Close all', run: () => closeMany([...state.docs]) },
  ];
}
