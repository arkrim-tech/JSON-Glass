/**
 * @file Vault operations from the UI's side: opening a vault and managing its files.
 *
 * Events emitted on the bus:
 * - `vault`   a vault was opened or closed
 * - `entries` the vault listing changed
 * - `config`  the vault settings changed
 */

import { host } from './backend.js';
import { baseName, dirName } from './dom.js';
import { bus, state } from './state.js';
import { confirmDialog, promptDialog } from './widgets/modal.js';
import { notify, notifyError } from './widgets/toast.js';
import { findDoc, openFile, reanalyseAll, removeAllDocs, removeDoc, renameOpenPaths, saveAll } from './workspace.js';

/**
 * Makes a vault the current one in the UI and loads its listing and settings from the host.
 *
 * @param {{name: string, root: string, openFile?: string|null, configWarning?: string|null}} info What the host reported.
 * @returns {Promise<void>} Resolves when the explorer is populated.
 */
export async function showVault(info) {
  removeAllDocs();
  state.vault = { name: info.name, root: info.root };
  document.title = `${info.name} - JSON Glass`;
  bus.emit('vault');
  if (info.configWarning) notify(info.configWarning, 'error');
  await Promise.all([refreshEntries(), refreshConfig()]);
  if (info.openFile) await openFile(info.openFile);
}

/**
 * Asks what to do with unsaved changes before the open documents are discarded.
 *
 * @returns {Promise<boolean>} `true` when it is safe to continue.
 */
export async function confirmDiscardAll() {
  if (!state.docs.some((doc) => doc.dirty)) return true;
  const save = await confirmDialog('Unsaved changes', 'Save all changes before continuing? Choosing Cancel keeps everything open.', {
    confirmLabel: 'Save all',
  });
  return save ? saveAll() : false;
}

/**
 * Lets the person choose a folder with the native dialog and opens it as the vault.
 *
 * @returns {Promise<void>} Resolves when the vault is shown or the dialog was cancelled.
 */
export async function pickVault() {
  if (!(await confirmDiscardAll())) return;
  try {
    const info = await host.pickVault();
    if (info) await showVault(info);
  } catch (error) {
    notifyError('Opening the folder', error);
  }
}

/**
 * Opens a vault from the recents list.
 *
 * @param {string} path The folder path as the host listed it.
 * @returns {Promise<void>} Resolves when the vault is shown or opening failed.
 */
export async function openRecentVault(path) {
  if (!(await confirmDiscardAll())) return;
  try {
    await showVault(await host.openRecent(path));
  } catch (error) {
    notifyError('Opening the vault', error);
  }
}

/**
 * Reloads the vault listing from the host.
 *
 * @returns {Promise<void>} Resolves when the listing is updated.
 */
export async function refreshEntries() {
  try {
    const listing = await host.listVault();
    state.entries = listing.entries;
    state.entriesTruncated = listing.truncated;
    bus.emit('entries');
  } catch (error) {
    notifyError('Listing the vault', error);
  }
}

/**
 * Reloads the vault settings from the host.
 *
 * @returns {Promise<void>} Resolves when the settings are updated.
 */
export async function refreshConfig() {
  try {
    state.config = await host.vaultConfig();
    bus.emit('config');
  } catch (error) {
    notifyError('Reading the vault settings', error);
  }
}

/**
 * Checks a new entry name the person typed.
 *
 * @param {string} name The proposed file or folder name (may contain `/` for subfolders).
 * @returns {string|null} An error message, or `null` when the name is acceptable.
 */
export function validateEntryName(name) {
  if (/[<>:"|?*\\]/.test(name)) return 'Names cannot contain < > : " | ? * or \\.';
  if (name.split('/').some((part) => part === '' || part === '.' || part === '..' || /[ .]$/.test(part))) {
    return 'Each part of the path needs a name that does not end in a space or dot.';
  }
  return null;
}

/**
 * Joins a folder and a name into a vault-relative path.
 *
 * @param {string} folder The parent folder, `''` for the vault root.
 * @param {string} name The entry name.
 * @returns {string} The joined path.
 */
function joinPath(folder, name) {
  return folder ? `${folder}/${name}` : name;
}

/**
 * Asks for a name and creates a new JSON file on disk, then opens it.
 *
 * @param {string} [folder] The folder to create it in; the vault root by default.
 * @returns {Promise<void>} Resolves when the file is open or the prompt was cancelled.
 */
export async function createFileIn(folder = '') {
  const name = await promptDialog('New file', {
    label: folder ? `File name in ${folder}/` : 'File name',
    value: 'untitled.json',
    confirmLabel: 'Create',
    validate: validateEntryName,
  });
  if (!name) return;
  const path = joinPath(folder, /\.[a-z0-9]+$/i.test(name) ? name : `${name}.json`);
  try {
    await host.createFile(path, '{\n  \n}\n');
    await refreshEntries();
    const doc = await openFile(path);
    doc?.editor.reveal(4);
  } catch (error) {
    notifyError('Creating the file', error);
  }
}

/**
 * Asks for a name and creates a new folder on disk.
 *
 * @param {string} [folder] The parent folder; the vault root by default.
 * @returns {Promise<void>} Resolves when the folder exists or the prompt was cancelled.
 */
export async function createFolderIn(folder = '') {
  const name = await promptDialog('New folder', {
    label: folder ? `Folder name in ${folder}/` : 'Folder name',
    confirmLabel: 'Create',
    validate: validateEntryName,
  });
  if (!name) return;
  try {
    await host.createDir(joinPath(folder, name));
    await refreshEntries();
    bus.emit('reveal-folder', joinPath(folder, name));
  } catch (error) {
    notifyError('Creating the folder', error);
  }
}

/**
 * Asks for a new name and renames a file or folder on disk.
 *
 * @param {string} path The entry's current vault-relative path.
 * @returns {Promise<void>} Resolves when the rename is done or the prompt was cancelled.
 */
export async function renameEntry(path) {
  const name = await promptDialog('Rename', { label: 'New name', value: baseName(path), confirmLabel: 'Rename', validate: validateEntryName });
  if (!name || name === baseName(path)) return;
  const target = joinPath(dirName(path), name);
  try {
    await host.renameEntry(path, target);
    renameOpenPaths(path, target);
    await refreshEntries();
  } catch (error) {
    notifyError('Renaming', error);
  }
}

/**
 * Asks for confirmation and deletes a file or empty folder from disk.
 *
 * @param {string} path The entry's vault-relative path.
 * @param {boolean} isDir Whether the entry is a folder.
 * @returns {Promise<void>} Resolves when the entry is gone or the person declined.
 */
export async function deleteEntry(path, isDir) {
  const what = isDir ? 'folder' : 'file';
  const confirmed = await confirmDialog(`Delete ${what}`, `Delete "${path}" permanently? This cannot be undone.`, { confirmLabel: 'Delete', danger: true });
  if (!confirmed) return;
  try {
    await host.deleteEntry(path);
    const doc = findDoc(path);
    if (doc) removeDoc(doc);
    await refreshEntries();
    reanalyseAll();
  } catch (error) {
    notifyError(`Deleting the ${what}`, error);
  }
}

/**
 * Saves a schema association for a file in the vault settings on disk.
 *
 * @param {string} path The file to validate.
 * @param {string|null} schema The schema's vault path, or `null` to remove the association.
 * @returns {Promise<void>} Resolves when the settings are saved and documents re-validated.
 */
export async function associateSchema(path, schema) {
  try {
    state.config = await host.associateSchema(path, schema);
    bus.emit('config');
    reanalyseAll();
    notify(schema ? `${baseName(path)} now validates against ${schema}.` : `Schema association removed from ${baseName(path)}.`, 'success');
  } catch (error) {
    notifyError('Saving the schema association', error);
  }
}
