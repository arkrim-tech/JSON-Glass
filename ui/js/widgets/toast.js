/**
 * @file Short notices shown in the corner of the window.
 */

import { h } from '../dom.js';

/** How long a notice stays, in milliseconds, by kind. */
const DURATION = { info: 3500, success: 2500, error: 8000 };

/**
 * Returns the container that holds notices, creating it on first use.
 *
 * @returns {HTMLElement} The live region for notices.
 */
function container() {
  let element = document.getElementById('toasts');
  if (!element) {
    element = h('div.toasts', { id: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.append(element);
  }
  return element;
}

/**
 * Shows a notice that disappears on its own or when clicked.
 *
 * @param {string} message What to tell the person.
 * @param {'info'|'success'|'error'} [kind] The notice's tone.
 * @returns {void}
 */
export function notify(message, kind = 'info') {
  const toast = h(`div.toast.${kind}`, { title: 'Click to dismiss' }, message);
  const remove = () => toast.remove();
  toast.addEventListener('click', remove);
  container().append(toast);
  setTimeout(remove, DURATION[kind] ?? DURATION.info);
}

/**
 * Shows an error notice for a failed operation and logs it.
 *
 * @param {string} action What was being attempted, such as `Saving the file`.
 * @param {unknown} error The error; host errors are message strings.
 * @returns {void}
 */
export function notifyError(action, error) {
  const detail = typeof error === 'string' ? error : (error?.message ?? String(error));
  console.error(`${action} failed:`, error);
  notify(`${action} failed. ${detail}`, 'error');
}
