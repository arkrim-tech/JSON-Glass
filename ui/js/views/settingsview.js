/**
 * @file The settings dialog and the About dialog.
 */

import { host } from '../backend.js';
import { h } from '../dom.js';
import { settings, updateSettings } from '../settings.js';
import { state } from '../state.js';
import { openModal } from '../widgets/modal.js';
import { notifyError } from '../widgets/toast.js';
import { openVaultSettings } from './vaultsettings.js';

/**
 * Builds one labelled row of the settings dialog.
 *
 * @param {string} label The setting's name.
 * @param {string} help One sentence about what it does.
 * @param {HTMLElement} control The input for the setting.
 * @returns {HTMLElement} The row.
 */
function settingRow(label, help, control) {
  const id = `setting-${label.toLowerCase().replaceAll(/[^a-z]+/g, '-')}`;
  control.id = id;
  return h('div.setting', {}, h('div.setting-text', {}, h('label', { for: id }, label), h('p', {}, help)), control);
}

/**
 * Builds a drop-down bound to one preference.
 *
 * @param {string} key The preference to bind.
 * @param {Array<[string|number, string]>} options Value and label pairs.
 * @returns {HTMLSelectElement} The drop-down.
 */
function selectFor(key, options) {
  const select = h(
    'select.select',
    {},
    ...options.map(([value, label]) => h('option', { value: String(value), selected: String(settings[key]) === String(value) }, label)),
  );
  select.addEventListener('change', () => {
    const chosen = options.find(([value]) => String(value) === select.value)[0];
    updateSettings({ [key]: chosen });
  });
  return select;
}

/**
 * Builds a checkbox bound to one preference.
 *
 * @param {string} key The preference to bind.
 * @returns {HTMLInputElement} The checkbox.
 */
function toggleFor(key) {
  const input = h('input.toggle', { type: 'checkbox', checked: Boolean(settings[key]) });
  input.addEventListener('change', () => updateSettings({ [key]: input.checked }));
  return input;
}

/**
 * Opens the settings dialog. Changes apply immediately.
 *
 * With a vault open, a button leads on to the vault settings (schemas and contexts), which
 * are stored in the vault rather than with the app.
 *
 * @returns {Promise<void>} Resolves when the dialog closes.
 */
export async function openSettings() {
  const body = h(
    'div.settings',
    {},
    h('h3', {}, 'Appearance'),
    settingRow(
      'Theme',
      'Colours of the whole application.',
      selectFor('theme', [
        ['dark', 'Dark'],
        ['light', 'Light'],
      ]),
    ),
    settingRow(
      'Font size',
      'Size of the text in the source editor.',
      selectFor(
        'fontSize',
        [12, 13, 14, 15, 16, 18, 20].map((n) => [n, `${n} px`]),
      ),
    ),
    h('h3', {}, 'Editor'),
    settingRow(
      'Indent with',
      'Used by Tab and by Format document.',
      selectFor('indentKind', [
        ['spaces', 'Spaces'],
        ['tab', 'Tabs'],
      ]),
    ),
    settingRow(
      'Indent width',
      'Spaces per level when indenting with spaces.',
      selectFor(
        'indentWidth',
        [1, 2, 3, 4, 8].map((n) => [n, String(n)]),
      ),
    ),
    settingRow('Auto-close brackets and quotes', 'Typing { [ or " also inserts its partner.', toggleFor('autoClose')),
    settingRow('Format on save', 'Pretty print a valid document each time it is saved.', toggleFor('formatOnSave')),
    settingRow(
      'Open files in',
      'The view a newly opened file starts in.',
      selectFor('defaultMode', [
        ['source', 'Source'],
        ['split', 'Split'],
        ['tree', 'Tree'],
      ]),
    ),
    h('h3', {}, 'Linked vocabularies'),
    settingRow(
      'Check online for updates',
      'Once per session, ask the servers of the JSON-LD contexts and schemas your documents link whether the local copy is current. Turn off to work fully offline. Downloads always wait for you.',
      toggleFor('checkVocabularies'),
    ),
  );
  const vaultButton = state.vault ? [{ label: 'Vault settings…', value: 'vault' }] : [];
  const result = await openModal({
    title: 'Settings',
    body,
    className: 'modal-wide',
    buttons: [...vaultButton, { label: 'Done', value: true, primary: true }],
  });
  if (result === 'vault') await openVaultSettings();
}

/**
 * Opens the About dialog with the version reported by the host.
 *
 * @returns {Promise<void>} Resolves when the dialog closes.
 */
export async function openAbout() {
  let version = '';
  try {
    version = await host.appVersion();
  } catch (error) {
    console.error('Reading the version failed', error);
  }
  const body = h(
    'div.about',
    {},
    h('img', { src: 'assets/logo.svg', alt: '', width: 64, height: 64 }),
    h('p', {}, h('strong', {}, `JSON Glass ${version}`)),
    h('p', {}, 'A stand-alone JSON editor, pretty printer, and JSON Schema and JSON-LD validator.'),
    h(
      'p',
      {},
      'Works fully offline: no account, no telemetry. The only network requests check linked vocabularies for updates (turn off above); downloads happen only when you click.',
    ),
    h('p.about-small', {}, 'JSON Schema drafts 4, 6, 7, 2019-09 and 2020-12 · JSON-LD 1.1 · MIT licence'),
  );
  const result = await openModal({
    title: 'About JSON Glass',
    body,
    buttons: [
      { label: 'Licences', value: 'licences' },
      { label: 'Close', value: true, primary: true },
    ],
  });
  if (result === 'licences') await openLicences();
}

/**
 * Opens the Licences dialog: JSON Glass's own licence, third-party notices and licence texts.
 *
 * @returns {Promise<void>} Resolves when the dialog closes.
 */
export async function openLicences() {
  let licences;
  try {
    licences = await host.licences();
  } catch (error) {
    notifyError('Reading the licences', error);
    return;
  }
  const text = h('pre.licence-text', { tabindex: '0', 'aria-label': 'Licence text' }, licences[0].text);
  const show = (event) => {
    text.textContent = licences[event.target.value].text;
    text.scrollTop = 0;
  };
  const picker = h(
    'select.select.licence-picker',
    { 'aria-label': 'Licence', onchange: show },
    ...licences.map((licence, index) => h('option', { value: String(index) }, licence.title)),
  );
  await openModal({
    title: 'Licences',
    body: h('div', {}, picker, text),
    className: 'modal-wide',
    buttons: [{ label: 'Close', value: true, primary: true }],
  });
}
