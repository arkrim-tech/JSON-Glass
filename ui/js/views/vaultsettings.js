/**
 * @file The vault settings dialog: schema associations and URL mappings for remote JSON-LD
 * contexts and schemas, stored in the vault's `.json-glass/config.json`.
 */

import { h } from '../dom.js';
import { icon } from '../icons.js';
import { state } from '../state.js';
import { CONFIG_PATH, saveConfig } from '../vault.js';
import { draftErrors, fromDraft, missingFiles, moveItem, toDraft } from '../vaultconfig.js';
import { confirmDialog, openModal } from '../widgets/modal.js';
import { openFile } from '../workspace.js';

/** Dialog results besides `null` (dismissed). */
const SAVE = 'save';
const EDIT_RAW = 'edit-raw';

/**
 * Opens the vault settings dialog. Changes are saved only when the person presses Save.
 *
 * @param {object} [options] Where to start.
 * @param {string} [options.addContextUrl] Starts with a new mapping row for this URL.
 * @returns {Promise<void>} Resolves when the dialog closes.
 */
export async function openVaultSettings({ addContextUrl } = {}) {
  if (!state.vault) return;
  const original = JSON.stringify(fromDraft(toDraft(state.config)));
  const draft = toDraft(state.config);
  if (addContextUrl && !draft.contexts.some((row) => row.url === addContextUrl)) draft.contexts.push({ url: addContextUrl, path: '' });
  const view = { draft, errors: [], body: h('div.vault-settings') };
  render(view);
  // Loops only while the rows cannot be saved; each pass waits for the person.
  for (;;) {
    const result = await openModal({
      title: 'Vault settings',
      body: view.body,
      className: 'modal-wide.modal-vault',
      buttons: [
        { label: 'Edit config.json', value: EDIT_RAW },
        { label: 'Cancel', value: null },
        { label: 'Save', value: SAVE, primary: true },
      ],
    });
    const changed = JSON.stringify(fromDraft(view.draft)) !== original;
    if (result === EDIT_RAW) return editRaw(changed);
    if (result !== SAVE) return;
    view.errors = draftErrors(view.draft);
    if (view.errors.length === 0 && (!changed || (await saveConfig(fromDraft(view.draft), 'Vault settings saved.')))) return;
    render(view);
  }
}

/**
 * Opens the settings file in the editor, after confirming that unsaved rows are dropped.
 *
 * @param {boolean} changed `true` when the dialog held changes that were not saved.
 * @returns {Promise<void>} Resolves when the file is open or the person declined.
 */
async function editRaw(changed) {
  if (changed && !(await confirmDialog('Discard changes?', 'The changes made in the dialog are not saved yet.', { confirmLabel: 'Discard', danger: true })))
    return;
  await openFile(CONFIG_PATH);
}

/**
 * Draws the dialog's content from the rows, the errors of the last Save, and the vault listing.
 *
 * @param {{draft: import('../vaultconfig.js').Draft, errors: import('../vaultconfig.js').RowError[], body: HTMLElement}} view The dialog's state.
 * @returns {void}
 */
function render(view) {
  const files = state.entries.filter((entry) => !entry.isDir).map((entry) => entry.path);
  const missing = missingFiles(view.draft, new Set(files));
  const ctx = { view, files, missing, redraw: () => render(view) };
  view.body.replaceChildren(
    h('p', {}, 'Stored in ', h('code', {}, CONFIG_PATH), '. JSON Glass works offline: these settings tell it which local files to use.'),
    h('h3', {}, 'Schema associations'),
    h(
      'p.section-help',
      {},
      'Files matching a pattern are validated against the schema. Patterns are vault paths with * and ** wildcards; a pattern without / matches file names. The first matching rule wins. A $schema inside a file takes precedence.',
    ),
    rowsOrEmpty(
      view.draft.schemas.map((row, index) => schemaRow(ctx, row, index)),
      'No schema associations.',
    ),
    addButton('Add schema association', () => {
      view.draft.schemas.push({ patterns: state.active?.path ?? '', schema: '' });
      ctx.redraw();
    }),
    h('h3', {}, 'Remote contexts and schemas'),
    h('p.section-help', {}, 'A document that names one of these URLs in @context or $schema is checked against the local copy instead. Nothing is downloaded.'),
    rowsOrEmpty(
      view.draft.contexts.map((row, index) => contextRow(ctx, row, index)),
      'No URL mappings.',
    ),
    addButton('Add URL mapping', () => {
      view.draft.contexts.push({ url: '', path: '' });
      ctx.redraw();
    }),
  );
}

/**
 * Returns the rows, or a short note when there are none.
 *
 * @param {HTMLElement[]} rows The rows.
 * @param {string} emptyText What to say when there are none.
 * @returns {HTMLElement} The list.
 */
function rowsOrEmpty(rows, emptyText) {
  return rows.length ? h('div.config-rows', {}, ...rows) : h('p.config-empty', {}, emptyText);
}

/**
 * Builds an "add" link button.
 *
 * @param {string} label The button's text.
 * @param {() => void} onclick What it does.
 * @returns {HTMLElement} The button.
 */
function addButton(label, onclick) {
  return h('button.link-button.config-add', { type: 'button', onclick }, icon('plus', 14), ` ${label}`);
}

/**
 * Builds one editable schema rule.
 *
 * @param {object} ctx Shared render state (`view`, `files`, `missing`, `redraw`).
 * @param {import('../vaultconfig.js').SchemaRow} row The rule.
 * @param {number} index Its position.
 * @returns {HTMLElement} The row.
 */
function schemaRow(ctx, row, index) {
  const list = ctx.view.draft.schemas;
  const patterns = h('input.text-input', {
    type: 'text',
    value: row.patterns,
    placeholder: 'data/*.json, example.json',
    'aria-label': `Rule ${index + 1} file patterns`,
    oninput: (event) => (row.patterns = event.target.value),
  });
  const move = (step) => {
    if (!moveItem(list, index, step)) return;
    ctx.view.errors = [];
    ctx.redraw();
  };
  return configRow(
    ctx,
    'schemas',
    index,
    [
      field(ctx, 'schemas', index, 'patterns', 'Files', patterns),
      field(ctx, 'schemas', index, 'schema', 'Schema', filePicker(ctx, row, 'schema', `Rule ${index + 1} schema`)),
    ],
    [iconButton('chevron', 'Move up', () => move(-1), index === 0, 'up'), iconButton('chevron', 'Move down', () => move(1), index === list.length - 1, 'down')],
  );
}

/**
 * Builds one editable URL mapping.
 *
 * @param {object} ctx Shared render state (`view`, `files`, `missing`, `redraw`).
 * @param {import('../vaultconfig.js').ContextRow} row The mapping.
 * @param {number} index Its position.
 * @returns {HTMLElement} The row.
 */
function contextRow(ctx, row, index) {
  const url = h('input.text-input', {
    type: 'url',
    value: row.url,
    placeholder: 'https://example.org/context.jsonld',
    spellcheck: false,
    'aria-label': `Mapping ${index + 1} URL`,
    oninput: (event) => (row.url = event.target.value),
  });
  return configRow(
    ctx,
    'contexts',
    index,
    [
      field(ctx, 'contexts', index, 'url', 'URL', url),
      field(ctx, 'contexts', index, 'path', 'Local copy', filePicker(ctx, row, 'path', `Mapping ${index + 1} local file`)),
    ],
    [],
  );
}

/**
 * Lays out a row's fields with its buttons and a Remove button.
 *
 * @param {object} ctx Shared render state.
 * @param {'schemas'|'contexts'} section The row's table.
 * @param {number} index The row's position.
 * @param {HTMLElement[]} fields The row's fields.
 * @param {HTMLElement[]} buttons Extra buttons before Remove.
 * @returns {HTMLElement} The row.
 */
function configRow(ctx, section, index, fields, buttons) {
  const remove = iconButton('close', 'Remove', () => {
    ctx.view.draft[section].splice(index, 1);
    ctx.view.errors = [];
    ctx.redraw();
  });
  return h(
    'div.config-row',
    { dataset: { section, index: String(index) } },
    h('div.config-fields', {}, ...fields),
    h('div.config-buttons', {}, ...buttons, remove),
  );
}

/**
 * Wraps a control with its label and the error from the last Save, if any.
 *
 * @param {object} ctx Shared render state.
 * @param {'schemas'|'contexts'} section The row's table.
 * @param {number} index The row's position.
 * @param {string} name The field (`patterns`, `schema`, `url` or `path`).
 * @param {string} label The visible label.
 * @param {HTMLElement} control The input or picker.
 * @returns {HTMLElement} The field.
 */
function field(ctx, section, index, name, label, control) {
  const error = ctx.view.errors.find((e) => e.section === section && e.index === index && e.field === name);
  if (error) control.setAttribute('aria-invalid', 'true');
  return h('label.config-field', {}, h('span.config-label', {}, label), control, error ? h('span.field-error', { role: 'alert' }, error.message) : null);
}

/**
 * Builds a drop-down that picks a vault file for one field of a row.
 *
 * A path the vault does not contain stays selectable, marked as missing, so opening and
 * saving the dialog never drops a rule on its own.
 *
 * @param {object} ctx Shared render state.
 * @param {Record<string, string>} row The row to change.
 * @param {string} key The field holding the vault path.
 * @param {string} label Accessible name.
 * @returns {HTMLSelectElement} The drop-down.
 */
function filePicker(ctx, row, key, label) {
  const value = row[key].trim();
  const option = (path, text) => h('option', { value: path, selected: path === value }, text);
  const select = h(
    'select.select.file-picker',
    {
      'aria-label': label,
      onchange: (event) => {
        row[key] = event.target.value;
        event.target.classList.toggle('missing', !ctx.files.includes(row[key]));
      },
    },
    option('', 'Choose a file…'),
    ctx.missing.has(value) ? option(value, `${value} (missing)`) : null,
    ...ctx.files.map((path) => option(path, path)),
  );
  select.classList.toggle('missing', ctx.missing.has(value));
  return select;
}

/**
 * Builds a small icon-only button.
 *
 * @param {string} name The icon.
 * @param {string} label Accessible name and tooltip.
 * @param {() => void} onclick What it does.
 * @param {boolean} [disabled] `true` to disable it.
 * @param {string} [variant] Extra class, such as `up` or `down` to rotate a chevron.
 * @returns {HTMLElement} The button.
 */
function iconButton(name, label, onclick, disabled = false, variant = '') {
  return h(`button.icon-button${variant ? `.${variant}` : ''}`, { type: 'button', 'aria-label': label, title: label, onclick, disabled }, icon(name, 14));
}
