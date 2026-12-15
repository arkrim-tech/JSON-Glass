/**
 * @file The command registry: every action the palette, menus and shortcuts can run.
 */

import { nodeAtOffset } from './json/tree.js';
import { checkLinked } from './remote.js';
import { settings, updateSettings } from './settings.js';
import { bus, state } from './state.js';
import { associateSchema, createFileIn, createFolderIn, mapContext, pickVault, refreshConfig, refreshEntries } from './vault.js';
import { mappedPath } from './vaultconfig.js';
import { copyText } from './views/explorer.js';
import { openVaultSettings } from './views/vaultsettings.js';
import { confirmDialog } from './widgets/modal.js';
import { openPalette } from './widgets/palette.js';
import { notify } from './widgets/toast.js';
import { closeDoc, formatDoc, openFile, reanalyseAll, reloadDocFromDisk, saveAll, saveDoc, setMode, treeOf } from './workspace.js';

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);

/**
 * @typedef {object} Command
 * @property {string} id Stable identifier.
 * @property {string} title Name shown in the palette.
 * @property {string} [keys] Shortcut, written as `Mod+Shift+P` (`Mod` is Ctrl, or ⌘ on macOS).
 * @property {boolean} [needsDoc] Only available while a document is open.
 * @property {boolean} [needsVault] Only available while a vault is open.
 * @property {() => unknown} run What the command does.
 */

/** Extra commands registered by main.js, which owns the layout and the dialogs. */
const extra = [];

/**
 * Adds commands to the registry.
 *
 * @param {Command[]} commands The commands to add.
 * @returns {void}
 */
export function registerCommands(commands) {
  extra.push(...commands);
}

/**
 * Runs `action` on the active document, when there is one.
 *
 * @param {(doc: import('./state.js').Doc) => unknown} action What to do with the document.
 * @returns {() => unknown} A command body.
 */
function withDoc(action) {
  return () => (state.active ? action(state.active) : undefined);
}

/**
 * Lists the vault's files as picker items.
 *
 * @returns {Array<{label: string, value: string}>} One item per file.
 */
function fileItems() {
  return state.entries.filter((entry) => !entry.isDir).map((entry) => ({ label: entry.path, value: entry.path }));
}

/**
 * Opens the quick switcher: pick a file to open, or create one from the typed name.
 *
 * @returns {Promise<void>} Resolves when the picker closes.
 */
export async function quickSwitch() {
  if (!state.vault) return;
  const open = new Set(state.docs.map((doc) => doc.path));
  const items = fileItems().map((item) => ({ ...item, detail: open.has(item.value) ? 'open' : '' }));
  const picked = await openPalette({ placeholder: 'Find or create a file…', items, emptyText: 'No files match. Type a name to create one.' });
  if (picked) await openFile(picked.value);
}

/**
 * Opens the schema picker for a document and saves the choice in the vault settings.
 *
 * @param {import('./state.js').Doc} doc The document to validate.
 * @returns {Promise<void>} Resolves when the association is saved or the picker dismissed.
 */
export async function chooseSchemaFor(doc) {
  const items = fileItems().filter((item) => item.value !== doc.path);
  const picked = await openPalette({
    placeholder: `Choose a schema for ${doc.path}…`,
    items,
    emptyText: 'No other JSON files in the vault. Add a schema file first.',
  });
  if (picked) await associateSchema(doc.path, picked.value);
}

/**
 * Asks which file should be validated with a schema file, then saves the association.
 *
 * @param {string} schemaPath The schema's vault path.
 * @returns {Promise<void>} Resolves when the association is saved or the picker dismissed.
 */
export async function chooseTargetForSchema(schemaPath) {
  const items = fileItems().filter((item) => item.value !== schemaPath);
  const picked = await openPalette({ placeholder: `Validate which file with ${schemaPath}?`, items });
  if (picked) await associateSchema(picked.value, schemaPath);
}

/**
 * Asks which vault file holds the local copy of a remote context or schema, then saves the
 * mapping in the vault settings.
 *
 * @param {string} url The remote URL a document refers to.
 * @returns {Promise<void>} Resolves when the mapping is saved or the picker dismissed.
 */
export async function chooseLocalCopyFor(url) {
  const current = mappedPath(state.config, url);
  const items = fileItems().map((item) => ({ ...item, detail: item.value === current ? 'current' : '' }));
  const picked = await openPalette({
    placeholder: `Local copy of ${url}…`,
    items,
    emptyText: 'No JSON files in the vault. Save a copy of the document in the vault first.',
  });
  if (picked) await mapContext(url, picked.value);
}

/**
 * Copies the JSON Pointer of the value under the caret.
 *
 * @param {import('./state.js').Doc} doc The document.
 * @returns {Promise<void>} Resolves when the pointer was copied or there is no value.
 */
async function copyPointerAtCursor(doc) {
  const node = nodeAtOffset(treeOf(doc), doc.editor.cursor().offset);
  if (!node) return notify('The caret is not inside a JSON value.', 'info');
  await copyText(node.pointer);
}

/**
 * Cycles the view mode of a document: source, split, tree.
 *
 * @param {import('./state.js').Doc} doc The document.
 * @returns {void}
 */
function cycleMode(doc) {
  const order = ['source', 'split', 'tree'];
  setMode(doc, order[(order.indexOf(doc.mode) + 1) % order.length]);
}

/**
 * Reloads the active document from disk after confirmation when it has unsaved changes.
 *
 * @param {import('./state.js').Doc} doc The document.
 * @returns {Promise<void>} Resolves when the reload finished or was declined.
 */
async function reloadWithConfirmation(doc) {
  if (
    doc.dirty &&
    !(await confirmDialog('Reload from disk', 'Discard your unsaved changes and load the file from disk?', {
      confirmLabel: 'Discard and reload',
      danger: true,
    }))
  )
    return;
  await reloadDocFromDisk(doc);
}

/**
 * Returns every command that can run right now.
 *
 * @returns {Command[]} The available commands.
 */
export function availableCommands() {
  const all = [
    { id: 'file.new', title: 'New file', keys: 'Mod+N', needsVault: true, run: () => createFileIn() },
    { id: 'file.newFolder', title: 'New folder', needsVault: true, run: () => createFolderIn() },
    { id: 'file.open', title: 'Go to file…', keys: 'Mod+O', needsVault: true, run: quickSwitch },
    { id: 'file.save', title: 'Save', keys: 'Mod+S', needsDoc: true, run: withDoc(saveDoc) },
    { id: 'file.saveAll', title: 'Save all', keys: 'Mod+Shift+S', needsDoc: true, run: saveAll },
    { id: 'file.close', title: 'Close tab', keys: 'Mod+W', needsDoc: true, run: withDoc(closeDoc) },
    { id: 'file.reload', title: 'Reload file from disk', needsDoc: true, run: withDoc(reloadWithConfirmation) },
    { id: 'vault.open', title: 'Open folder as vault…', run: pickVault },
    { id: 'vault.refresh', title: 'Refresh file list', needsVault: true, run: async () => (await refreshEntries(), await refreshConfig(), reanalyseAll()) },
    { id: 'format.pretty', title: 'Format document (pretty print)', keys: 'Shift+Alt+F', needsDoc: true, run: withDoc((doc) => formatDoc(doc)) },
    { id: 'format.minify', title: 'Minify document', needsDoc: true, run: withDoc((doc) => formatDoc(doc, { minify: true })) },
    { id: 'format.sort', title: 'Sort keys and format', needsDoc: true, run: withDoc((doc) => formatDoc(doc, { sortKeys: true })) },
    { id: 'view.cycle', title: 'Toggle source / split / tree view', keys: 'Mod+E', needsDoc: true, run: withDoc(cycleMode) },
    { id: 'view.source', title: 'Show source view', needsDoc: true, run: withDoc((doc) => setMode(doc, 'source')) },
    { id: 'view.split', title: 'Show split view', needsDoc: true, run: withDoc((doc) => setMode(doc, 'split')) },
    { id: 'view.tree', title: 'Show tree view', needsDoc: true, run: withDoc((doc) => setMode(doc, 'tree')) },
    { id: 'validate.now', title: 'Validate now', needsDoc: true, run: reanalyseAll },
    { id: 'schema.choose', title: 'Choose a schema for this file…', needsDoc: true, run: withDoc(chooseSchemaFor) },
    { id: 'schema.remove', title: 'Remove schema association from this file', needsDoc: true, run: withDoc((doc) => associateSchema(doc.path, null)) },
    {
      id: 'vocab.check',
      title: 'Check linked vocabularies online now',
      needsDoc: true,
      run: withDoc((doc) => checkLinked(doc, { force: true })),
    },
    { id: 'vault.settings', title: 'Vault settings: schemas and JSON-LD contexts…', needsVault: true, run: () => openVaultSettings() },
    { id: 'edit.copyPointer', title: 'Copy JSON Pointer at cursor', needsDoc: true, run: withDoc(copyPointerAtCursor) },
    { id: 'theme.toggle', title: 'Switch between dark and light theme', run: () => updateSettings({ theme: settings.theme === 'dark' ? 'light' : 'dark' }) },
    ...extra,
  ];
  return all.filter((command) => (!command.needsDoc || state.active) && (!command.needsVault || state.vault));
}

/**
 * Formats a shortcut for display on this platform.
 *
 * @param {string|undefined} keys The shortcut in `Mod+Shift+P` form.
 * @returns {string} For example `Ctrl+Shift+P` or `⌘⇧P`; `''` when there is none.
 */
export function displayKeys(keys) {
  if (!keys) return '';
  if (!IS_MAC) return keys.replace('Mod', 'Ctrl');
  return keys.replace('Mod', '⌘').replace('Shift', '⇧').replace('Alt', '⌥').replaceAll('+', '');
}

/**
 * Opens the command palette and runs the chosen command.
 *
 * @returns {Promise<void>} Resolves when the picker closes and the command finished.
 */
export async function openCommandPalette() {
  const items = availableCommands().map((command) => ({ label: command.title, hint: displayKeys(command.keys), value: command }));
  const picked = await openPalette({ placeholder: 'Type a command…', items, emptyText: 'No commands match.' });
  if (picked) await picked.value.run();
}

/**
 * Tells whether a key press matches a shortcut.
 *
 * @param {KeyboardEvent} event The key press.
 * @param {string} keys The shortcut in `Mod+Shift+P` form.
 * @returns {boolean} `true` on a match.
 */
export function matchesKeys(event, keys) {
  const parts = keys.split('+');
  const key = parts.at(-1).toLowerCase();
  const mod = IS_MAC ? event.metaKey : event.ctrlKey;
  return (
    event.key.toLowerCase() === key && mod === parts.includes('Mod') && event.shiftKey === parts.includes('Shift') && event.altKey === parts.includes('Alt')
  );
}

/**
 * Installs the global shortcut handler.
 *
 * @returns {void}
 */
export function installShortcuts() {
  document.addEventListener('keydown', (event) => {
    if (document.querySelector('.modal-overlay')) return;
    const command = availableCommands().find((candidate) => candidate.keys && matchesKeys(event, candidate.keys));
    if (!command) return;
    event.preventDefault();
    document.querySelector('.palette-overlay')?.remove();
    Promise.resolve(command.run()).catch((error) => console.error(`Command ${command.id} failed`, error));
  });
  bus.on('use-as-schema', chooseTargetForSchema);
}
