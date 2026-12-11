/**
 * @file Modal dialogs: confirmation, text prompt and custom content.
 */

import { h } from '../dom.js';
import { icon } from '../icons.js';

/**
 * @typedef {object} ModalButton
 * @property {string} label The button's text.
 * @property {unknown} value What the dialog resolves to when this button is pressed.
 * @property {boolean} [primary] Style as the main action; Enter presses it.
 * @property {boolean} [danger] Style as a destructive action.
 */

/**
 * Opens a modal dialog and resolves when it closes.
 *
 * @param {object} options Dialog options.
 * @param {string} options.title The dialog's heading.
 * @param {Node|string} options.body The dialog's content.
 * @param {ModalButton[]} [options.buttons] Footer buttons, in order.
 * @param {string} [options.className] Extra class for the dialog box, such as `modal-wide`.
 * @param {() => unknown} [options.submitValue] When given, Enter in a text field resolves to its result.
 * @returns {Promise<unknown>} The pressed button's value, or `null` when dismissed with
 *   Escape, the close button or a click outside.
 */
export function openModal({ title, body, buttons = [], className = '', submitValue }) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const close = (value) => {
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
      if (previousFocus instanceof HTMLElement) previousFocus.focus();
      resolve(value);
    };
    const footer = h(
      'div.modal-footer',
      {},
      ...buttons.map((button) => {
        const classes = `button${button.primary ? '.primary' : ''}${button.danger ? '.danger' : ''}`;
        return h(`button.${classes}`, { type: 'button', onclick: () => close(button.value) }, button.label);
      }),
    );
    const closeButton = h('button.icon-button.modal-close', { type: 'button', 'aria-label': 'Close', onclick: () => close(null) }, icon('close', 16));
    const box = h(
      `div.modal ${className}`.trim().replaceAll(' ', '.'),
      { role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('div.modal-header', {}, h('h2', {}, title), closeButton),
      h('div.modal-body', {}, body),
      buttons.length ? footer : null,
    );
    const overlay = h('div.modal-overlay', { onmousedown: (event) => event.target === overlay && close(null) }, box);
    const onKey = (event) => handleModalKey(event, box, close, buttons, submitValue);
    document.addEventListener('keydown', onKey, true);
    document.body.append(overlay);
    focusFirst(box, footer);
  });
}

/**
 * Moves focus into a freshly opened dialog: the first field, else the primary button.
 *
 * @param {HTMLElement} box The dialog box.
 * @param {HTMLElement} footer The dialog's button row.
 * @returns {void}
 */
function focusFirst(box, footer) {
  const target =
    box.querySelector('.modal-body input, .modal-body select, .modal-body textarea') ??
    footer.querySelector('.primary') ??
    footer.querySelector('button') ??
    box.querySelector('button');
  target?.focus();
  if (target instanceof HTMLInputElement) target.select();
}

/**
 * Handles keys while a dialog is open: Escape dismisses, Enter confirms, Tab stays inside.
 *
 * @param {KeyboardEvent} event The key press.
 * @param {HTMLElement} box The dialog box.
 * @param {(value: unknown) => void} close Closes the dialog with a value.
 * @param {ModalButton[]} buttons The dialog's buttons.
 * @param {(() => unknown)|undefined} submitValue Produces the value for Enter in a field.
 * @returns {void}
 */
function handleModalKey(event, box, close, buttons, submitValue) {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    close(null);
  } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement && submitValue) {
    event.preventDefault();
    const value = submitValue();
    if (value !== undefined) close(value);
  } else if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement) && !submitValue) {
    const primary = buttons.find((button) => button.primary);
    if (primary) {
      event.preventDefault();
      close(primary.value);
    }
  } else if (event.key === 'Tab') {
    trapTab(event, box);
  }
}

/**
 * Keeps Tab focus cycling inside the dialog.
 *
 * @param {KeyboardEvent} event The Tab key press.
 * @param {HTMLElement} box The dialog box.
 * @returns {void}
 */
function trapTab(event, box) {
  const focusable = [...box.querySelectorAll('button, input, select, textarea, [tabindex="0"]')].filter((el) => !el.disabled);
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable.at(-1);
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * Asks a yes/no question.
 *
 * @param {string} title The question's heading.
 * @param {string} message The explanation.
 * @param {{confirmLabel?: string, danger?: boolean}} [options] The confirm button's label and tone.
 * @returns {Promise<boolean>} `true` when confirmed.
 */
export async function confirmDialog(title, message, { confirmLabel = 'OK', danger = false } = {}) {
  const value = await openModal({
    title,
    body: h('p', {}, message),
    buttons: [
      { label: 'Cancel', value: false },
      { label: confirmLabel, value: true, primary: !danger, danger },
    ],
  });
  return value === true;
}

/**
 * Asks for one line of text.
 *
 * @param {string} title The dialog's heading.
 * @param {object} [options] Prompt options.
 * @param {string} [options.label] Label above the field.
 * @param {string} [options.value] Initial text.
 * @param {string} [options.placeholder] Placeholder text.
 * @param {string} [options.confirmLabel] The confirm button's label.
 * @param {(text: string) => string|null} [options.validate] Returns an error message, or `null` when valid.
 * @returns {Promise<string|null>} The trimmed text, or `null` when cancelled.
 */
export async function promptDialog(title, { label = '', value = '', placeholder = '', confirmLabel = 'OK', validate = () => null } = {}) {
  const input = h('input.text-input', { type: 'text', value, placeholder, 'aria-label': label || title });
  const error = h('p.field-error', { role: 'alert' });
  const submitValue = () => {
    const text = input.value.trim();
    const problem = text ? validate(text) : 'Enter a name.';
    error.textContent = problem ?? '';
    return problem ? undefined : text;
  };
  const body = h('div.field', {}, label ? h('label', {}, label) : null, input, error);
  const SUBMIT = Symbol('submit');
  // Loops only while the entered text is invalid; each pass waits for the person.
  for (;;) {
    const result = await openModal({
      title,
      body,
      submitValue,
      buttons: [
        { label: 'Cancel', value: null },
        { label: confirmLabel, value: SUBMIT, primary: true },
      ],
    });
    if (result === null) return null;
    const text = result === SUBMIT ? submitValue() : result;
    if (text !== undefined) return text;
  }
}
