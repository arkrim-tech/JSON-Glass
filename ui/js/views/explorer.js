/**
 * @file The file explorer in the left sidebar.
 */

import { baseName, h } from '../dom.js';
import { icon } from '../icons.js';
import { bus, state } from '../state.js';
import { createFileIn, createFolderIn, deleteEntry, refreshEntries, renameEntry } from '../vault.js';
import { openMenu } from '../widgets/menu.js';
import { notify } from '../widgets/toast.js';
import { openFile } from '../workspace.js';

/** Folders the person expanded, by vault-relative path. Reset when the vault changes. */
const expanded = new Set();

/**
 * Builds the explorer panel and keeps it in sync with the vault listing.
 *
 * @returns {HTMLElement} The panel element.
 */
export function createExplorer() {
  const list = h('div.explorer-list', { role: 'tree', 'aria-label': 'Files' });
  const title = h('div.panel-title');
  const actions = h(
    'div.panel-actions',
    {},
    toolButton('newFile', 'New file', () => createFileIn()),
    toolButton('newFolder', 'New folder', () => createFolderIn()),
    toolButton('refresh', 'Refresh', () => refreshEntries()),
    toolButton('collapse', 'Collapse all', () => {
      expanded.clear();
      render(list);
    }),
  );
  const panel = h('section.panel.explorer', { 'aria-label': 'File explorer' }, h('header.panel-header', {}, title, actions), list);
  list.addEventListener('contextmenu', (event) => {
    if (event.target !== list) return;
    event.preventDefault();
    openMenu(event.clientX, event.clientY, folderMenu(''));
  });
  bus.on('vault', () => {
    expanded.clear();
    title.textContent = state.vault?.name ?? '';
    title.title = state.vault?.root ?? '';
  });
  bus.on('reveal-folder', (path) => expandTo(`${path}/x`));
  for (const event of ['entries', 'active', 'docs']) bus.on(event, () => render(list));
  bus.on('active', () => state.active && expandTo(state.active.path) && render(list));
  return panel;
}

/**
 * Builds a small icon button for a panel header.
 *
 * @param {string} iconName Icon to show.
 * @param {string} label Accessible name and tooltip.
 * @param {() => void} run What the button does.
 * @returns {HTMLElement} The button.
 */
export function toolButton(iconName, label, run) {
  return h('button.icon-button', { type: 'button', title: label, 'aria-label': label, onclick: run }, icon(iconName, 16));
}

/**
 * Expands every ancestor folder of `path`.
 *
 * @param {string} path A vault-relative path.
 * @returns {boolean} `true` when a folder was newly expanded.
 */
function expandTo(path) {
  const parts = path.split('/').slice(0, -1);
  let changed = false;
  parts.forEach((_, i) => {
    const folder = parts.slice(0, i + 1).join('/');
    changed = !expanded.has(folder) || changed;
    expanded.add(folder);
  });
  return changed;
}

/**
 * Redraws the visible rows of the explorer.
 *
 * @param {HTMLElement} list The list element.
 * @returns {void}
 */
function render(list) {
  const visible = state.entries.filter((entry) => ancestorsExpanded(entry.path));
  const rows = sortForDisplay(visible).map((entry) => entryRow(entry, list));
  if (rows.length === 0 && state.vault) {
    rows.push(h('p.panel-empty', {}, 'No JSON files here yet. Create one with the button above.'));
  }
  if (state.entriesTruncated) rows.push(h('p.panel-empty', {}, 'This vault is very large; some entries are not listed.'));
  list.replaceChildren(...rows);
}

/**
 * Tells whether every ancestor folder of `path` is expanded.
 *
 * @param {string} path A vault-relative path.
 * @returns {boolean} `true` when the entry should be visible.
 */
function ancestorsExpanded(path) {
  const parts = path.split('/').slice(0, -1);
  return parts.every((_, i) => expanded.has(parts.slice(0, i + 1).join('/')));
}

/**
 * Orders entries as a tree: folders before files within each folder, each sorted by name.
 *
 * @param {Array<{path: string, isDir: boolean}>} entries The visible entries.
 * @returns {Array<{path: string, isDir: boolean}>} The entries in display order.
 */
export function sortForDisplay(entries) {
  const isDir = new Map(entries.map((entry) => [entry.path, entry.isDir]));
  const sortKey = (entry) => {
    const parts = entry.path.split('/');
    return parts
      .map((part, i) => {
        const prefix = parts.slice(0, i + 1).join('/');
        return `${isDir.get(prefix) ? '0' : '1'}${part.toLowerCase()}`;
      })
      .join('/');
  };
  return [...entries].sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0));
}

/**
 * Builds one explorer row.
 *
 * @param {{path: string, isDir: boolean}} entry The file or folder.
 * @param {HTMLElement} list The list element, for redrawing after a toggle.
 * @returns {HTMLElement} The row.
 */
function entryRow(entry, list) {
  const depth = entry.path.split('/').length - 1;
  const open = expanded.has(entry.path);
  const doc = state.docs.find((d) => d.path === entry.path);
  const classes = ['explorer-row', entry.isDir ? 'folder' : 'file', open ? 'open' : '', state.active?.path === entry.path ? 'active' : '']
    .filter(Boolean)
    .join('.');
  const activateRow = () => {
    if (!entry.isDir) return void openFile(entry.path);
    if (open) expanded.delete(entry.path);
    else expanded.add(entry.path);
    render(list);
  };
  return h(
    `div.${classes}`,
    {
      role: 'treeitem',
      tabIndex: 0,
      title: entry.path,
      'aria-expanded': entry.isDir ? String(open) : null,
      'data-path': entry.path,
      style: { paddingLeft: `${8 + depth * 14}px` },
      onclick: activateRow,
      onkeydown: (event) => (event.key === 'Enter' || event.key === ' ') && (event.preventDefault(), activateRow()),
      oncontextmenu: (event) => {
        event.preventDefault();
        event.stopPropagation();
        openMenu(event.clientX, event.clientY, entry.isDir ? folderMenu(entry.path) : fileMenu(entry.path));
      },
    },
    entry.isDir ? icon('chevron', 14) : h('span.explorer-gap'),
    h('span.explorer-name', {}, baseName(entry.path)),
    doc?.dirty ? h('span.dirty-dot', { title: 'Unsaved changes' }) : null,
  );
}

/**
 * Builds the context menu for a folder (or the vault root).
 *
 * @param {string} path The folder's vault-relative path; `''` for the root.
 * @returns {Array<import('../widgets/menu.js').MenuItem|'separator'>} The menu items.
 */
function folderMenu(path) {
  const items = [
    { label: 'New file', icon: 'newFile', run: () => (expanded.add(path), createFileIn(path)) },
    { label: 'New folder', icon: 'newFolder', run: () => (expanded.add(path), createFolderIn(path)) },
  ];
  if (!path) return items;
  return [
    ...items,
    'separator',
    { label: 'Rename…', run: () => renameEntry(path) },
    { label: 'Copy path', run: () => copyText(path) },
    'separator',
    { label: 'Delete', danger: true, run: () => deleteEntry(path, true) },
  ];
}

/**
 * Builds the context menu for a file.
 *
 * @param {string} path The file's vault-relative path.
 * @returns {Array<import('../widgets/menu.js').MenuItem|'separator'>} The menu items.
 */
function fileMenu(path) {
  return [
    { label: 'Open', icon: 'file', run: () => openFile(path) },
    { label: 'Validate other files with this schema…', icon: 'schema', run: () => bus.emit('use-as-schema', path) },
    'separator',
    { label: 'Rename…', run: () => renameEntry(path) },
    { label: 'Copy path', run: () => copyText(path) },
    'separator',
    { label: 'Delete', danger: true, run: () => deleteEntry(path, false) },
  ];
}

/**
 * Copies text to the clipboard and confirms with a notice.
 *
 * @param {string} text The text to copy.
 * @returns {Promise<void>} Resolves when the copy succeeded or the failure was reported.
 */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    notify('Copied to the clipboard.', 'success');
  } catch (error) {
    console.error('Clipboard write failed', error);
    notify('Copying to the clipboard was not allowed.', 'error');
  }
}
