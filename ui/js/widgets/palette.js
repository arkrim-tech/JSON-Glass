/**
 * @file The picker behind the command palette, the quick switcher and schema selection.
 */

import { h } from '../dom.js';
import { fuzzyFilter } from '../fuzzy.js';

/**
 * @typedef {object} PaletteItem
 * @property {string} label The text that is shown and matched.
 * @property {string} [detail] Secondary text shown after the label.
 * @property {string} [hint] Right-aligned text, such as a keyboard shortcut.
 * @property {unknown} [value] Anything the caller wants back.
 */

/**
 * Opens a filterable list and resolves with the chosen item.
 *
 * @param {object} options Picker options.
 * @param {string} options.placeholder Placeholder for the filter field.
 * @param {PaletteItem[]} options.items The candidates.
 * @param {string} [options.emptyText] Shown when nothing matches.
 * @param {(query: string) => PaletteItem|null} [options.createItem] Returns an extra item for
 *   the typed text (for example "Create file …"), shown when nothing matches exactly.
 * @returns {Promise<PaletteItem|null>} The chosen item, or `null` when dismissed.
 */
export function openPalette({ placeholder, items, emptyText = 'No matches', createItem }) {
  return new Promise((resolve) => {
    document.querySelector('.palette-overlay')?.remove();
    const input = h('input.palette-input', { type: 'text', placeholder, 'aria-label': placeholder, spellcheck: false });
    const list = h('div.palette-list', { role: 'listbox' });
    const overlay = h('div.palette-overlay', {}, h('div.palette', { role: 'dialog', 'aria-label': placeholder }, input, list));
    let shown = [];
    let selected = 0;
    const close = (item) => {
      overlay.remove();
      resolve(item);
    };
    const render = () => {
      shown = matchingItems(input.value, items, createItem);
      selected = Math.min(selected, Math.max(shown.length - 1, 0));
      const rows = shown.map((match, index) => paletteRow(match, index === selected, () => close(match.item)));
      list.replaceChildren(...(rows.length ? rows : [h('div.palette-empty', {}, emptyText)]));
      list.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
    };
    input.addEventListener('input', () => {
      selected = 0;
      render();
    });
    overlay.addEventListener('mousedown', (event) => event.target === overlay && close(null));
    overlay.addEventListener('keydown', (event) => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (step && shown.length) {
        event.preventDefault();
        selected = (selected + step + shown.length) % shown.length;
        render();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (shown[selected]) close(shown[selected].item);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close(null);
      }
    });
    document.body.append(overlay);
    render();
    input.focus();
  });
}

/**
 * Filters the candidates and appends the "create" item when there is one.
 *
 * @param {string} query The typed text.
 * @param {PaletteItem[]} items The candidates.
 * @param {((query: string) => PaletteItem|null)|undefined} createItem The extra-item factory.
 * @returns {Array<{item: PaletteItem, positions: number[]}>} The rows to show.
 */
function matchingItems(query, items, createItem) {
  const matches = fuzzyFilter(query, items, (item) => item.label, 60);
  const extra = query.trim() && createItem ? createItem(query.trim()) : null;
  return extra ? [...matches, { item: extra, positions: [] }] : matches;
}

/**
 * Builds one row of the picker, with the matched characters emphasised.
 *
 * @param {{item: PaletteItem, positions: number[]}} match The item and where the query matched.
 * @param {boolean} isSelected Whether the row is the current selection.
 * @param {() => void} pick Called when the row is clicked.
 * @returns {HTMLElement} The row.
 */
function paletteRow({ item, positions }, isSelected, pick) {
  const marked = new Set(positions);
  const label = h('span.palette-label', {}, ...[...item.label].map((ch, i) => (marked.has(i) ? h('b', {}, ch) : ch)));
  return h(
    `div.palette-item${isSelected ? '.selected' : ''}`,
    { role: 'option', 'aria-selected': String(isSelected), onmousedown: (event) => event.preventDefault(), onclick: pick },
    label,
    item.detail ? h('span.palette-detail', {}, item.detail) : null,
    item.hint ? h('kbd.palette-hint', {}, item.hint) : null,
  );
}
