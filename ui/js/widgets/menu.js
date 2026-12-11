/**
 * @file Context menus.
 */

import { h } from '../dom.js';
import { icon } from '../icons.js';

/**
 * @typedef {object} MenuItem
 * @property {string} label The item's text.
 * @property {() => void} run What the item does.
 * @property {string} [icon] An icon name from icons.js.
 * @property {boolean} [danger] Style as a destructive action.
 * @property {string} [hint] Secondary text, such as a shortcut.
 */

/**
 * Closes the open context menu, if any.
 *
 * @returns {void}
 */
export function closeMenu() {
  document.querySelector('.menu')?.remove();
}

/**
 * Opens a context menu at a screen position.
 *
 * @param {number} x Left position in CSS pixels.
 * @param {number} y Top position in CSS pixels.
 * @param {Array<MenuItem|'separator'>} items The menu's items.
 * @returns {void}
 */
export function openMenu(x, y, items) {
  closeMenu();
  const menu = h('div.menu', { role: 'menu' }, ...items.map((item) => menuRow(item)));
  document.body.append(menu);
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - height - 4))}px`;
  menu.querySelector('button')?.focus();
  const dismiss = (event) => {
    if (event.type === 'keydown' && event.key !== 'Escape') return;
    if (event.type === 'mousedown' && menu.contains(event.target)) return;
    closeMenu();
    document.removeEventListener('mousedown', dismiss, true);
    document.removeEventListener('keydown', dismiss, true);
    window.removeEventListener('blur', dismiss);
  };
  document.addEventListener('mousedown', dismiss, true);
  document.addEventListener('keydown', dismiss, true);
  window.addEventListener('blur', dismiss);
  menu.addEventListener('keydown', moveFocus);
}

/**
 * Builds one row of a menu.
 *
 * @param {MenuItem|'separator'} item The item to render.
 * @returns {HTMLElement} A button, or a separator line.
 */
function menuRow(item) {
  if (item === 'separator') return h('div.menu-separator', { role: 'separator' });
  const run = () => {
    closeMenu();
    item.run();
  };
  return h(
    `button.menu-item${item.danger ? '.danger' : ''}`,
    { type: 'button', role: 'menuitem', onclick: run },
    item.icon ? icon(item.icon, 15) : h('span.menu-icon-gap'),
    h('span.menu-label', {}, item.label),
    item.hint ? h('span.menu-hint', {}, item.hint) : null,
  );
}

/**
 * Moves focus between menu items with the arrow keys.
 *
 * @param {KeyboardEvent} event A key press inside the menu.
 * @returns {void}
 */
function moveFocus(event) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  const buttons = [...event.currentTarget.querySelectorAll('button')];
  const index = buttons.indexOf(document.activeElement);
  const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
  buttons[next]?.focus();
}
