/**
 * @file Open documents: opening, editing, analysing, formatting, saving and closing.
 *
 * Events emitted on the bus:
 * - `docs`     the set of open documents or a dirty flag changed
 * - `active`   another document became active (or none)
 * - `text`     the active document's text changed (detail: the doc)
 * - `analysis` a document's analysis arrived (detail: the doc)
 * - `cursor`   the caret moved (detail: `{doc, cursor}`)
 * - `mode`     a document's view mode changed (detail: the doc)
 * - `saved`    a document was written to disk (detail: the doc)
 */

import { host } from './backend.js';
import { baseName, debounce } from './dom.js';
import { Editor } from './editor/editor.js';
import { buildTree } from './json/tree.js';
import { indentStyle, indentUnit, settings } from './settings.js';
import { bus, state } from './state.js';
import { openModal } from './widgets/modal.js';
import { notify, notifyError } from './widgets/toast.js';

/** Quiet time after the last keystroke before the document is analysed, in milliseconds. */
const ANALYSIS_DELAY = 250;

/**
 * Returns the editing preferences editors read on every key press.
 *
 * @returns {{indent: string, autoClose: boolean, fontSize: number}} Current preferences.
 */
function editorPreferences() {
  return { indent: indentUnit(), autoClose: settings.autoClose, fontSize: settings.fontSize };
}

/**
 * Finds the open document for a path.
 *
 * @param {string} path Vault-relative path.
 * @returns {import('./state.js').Doc|undefined} The document, when it is open.
 */
export function findDoc(path) {
  return state.docs.find((doc) => doc.path === path);
}

/**
 * Opens a vault file in a tab (reading it from disk unless it is already open) and activates it.
 *
 * @param {string} path Vault-relative path.
 * @param {{line?: number, column?: number}} [position] Where to put the caret.
 * @returns {Promise<import('./state.js').Doc|null>} The document, or `null` when reading failed.
 */
export async function openFile(path, position) {
  let doc = findDoc(path);
  if (!doc) {
    let text;
    try {
      text = await host.readFile(path);
    } catch (error) {
      notifyError(`Opening ${baseName(path)}`, error);
      return null;
    }
    doc = createDoc(path, text);
    state.docs.push(doc);
    bus.emit('docs');
    requestAnalysis(doc);
  }
  activate(doc);
  if (position?.line) {
    setMode(doc, doc.mode === 'tree' ? 'source' : doc.mode);
    const offset = doc.editor.offsetAt(position.line, position.column ?? 1);
    doc.editor.reveal(offset);
  }
  return doc;
}

/**
 * Builds the in-memory document for a file's text.
 *
 * @param {string} path Vault-relative path.
 * @param {string} text The file's text as read from disk.
 * @returns {import('./state.js').Doc} The new document; not yet added to the state.
 */
function createDoc(path, text) {
  const doc = { path, savedText: text, dirty: false, mode: settings.defaultMode, analysis: null, version: 0, tree: undefined, editor: null };
  const analyseSoon = debounce(() => requestAnalysis(doc), ANALYSIS_DELAY);
  doc.editor = new Editor({
    preferences: editorPreferences,
    onChange: (value) => {
      doc.version += 1;
      doc.tree = undefined;
      setDirty(doc, value !== doc.savedText);
      bus.emit('text', doc);
      analyseSoon();
    },
    onCursor: (cursor) => bus.emit('cursor', { doc, cursor }),
  });
  doc.editor.load(text);
  return doc;
}

/**
 * Updates a document's dirty flag, and tells views and the host when it changes.
 *
 * @param {import('./state.js').Doc} doc The document.
 * @param {boolean} dirty Whether it now has unsaved changes.
 * @returns {void}
 */
function setDirty(doc, dirty) {
  if (doc.dirty === dirty) return;
  doc.dirty = dirty;
  bus.emit('docs');
  reportDirtyToHost();
}

/**
 * Tells the host whether any document has unsaved changes, so closing the window can ask first.
 *
 * @returns {void}
 */
function reportDirtyToHost() {
  host.setDirty(state.docs.some((doc) => doc.dirty)).catch((error) => console.error('set_dirty failed', error));
}

/**
 * Makes a document the active one.
 *
 * @param {import('./state.js').Doc|null} doc The document to show, or `null` for none.
 * @returns {void}
 */
export function activate(doc) {
  if (state.active === doc) return;
  state.active = doc;
  bus.emit('active');
}

/**
 * Asks the host to analyse a document's current text; stale answers are dropped.
 *
 * @param {import('./state.js').Doc} doc The document to analyse.
 * @returns {Promise<void>} Resolves when the analysis was applied or dropped.
 */
export async function requestAnalysis(doc) {
  const { version, path } = doc;
  try {
    const analysis = await host.analyze(path, doc.editor.value);
    // Closed or renamed meanwhile: the host has just recorded links nobody will clear later.
    forgetLinks(path);
    if (doc.version !== version || !state.docs.includes(doc)) return;
    doc.analysis = analysis;
    doc.editor.setProblems(analysis.problems);
    bus.emit('analysis', doc);
  } catch (error) {
    notifyError('Validating the document', error);
  }
}

/**
 * Tells the host that no open document has this path any more, so the URLs that document
 * linked are no longer checked. Does nothing while the path is open.
 *
 * @param {string} path The vault-relative path the document had.
 * @returns {void}
 */
function forgetLinks(path) {
  if (findDoc(path) || !state.vault) return;
  host.closeDocument(path).catch((error) => console.error('close_document failed', error));
}

/**
 * Re-analyses every open document, after vault settings or another file changed.
 *
 * @returns {void}
 */
export function reanalyseAll() {
  for (const doc of state.docs) requestAnalysis(doc);
}

/**
 * Returns the document's tree, building it when the text changed since the last call.
 *
 * @param {import('./state.js').Doc} doc The document.
 * @returns {import('./json/tree.js').TreeNode|null} The tree, or `null` when there is no value.
 */
export function treeOf(doc) {
  if (doc.tree === undefined) doc.tree = buildTree(doc.editor.value);
  return doc.tree;
}

/**
 * Changes which view of a document is shown.
 *
 * @param {import('./state.js').Doc} doc The document.
 * @param {'source'|'tree'|'split'} mode The view to show.
 * @returns {void}
 */
export function setMode(doc, mode) {
  if (doc.mode === mode) return;
  doc.mode = mode;
  bus.emit('mode', doc);
}

/**
 * Saves a document to disk, formatting it first when "format on save" is on and it is valid.
 *
 * @param {import('./state.js').Doc} doc The document to save.
 * @returns {Promise<boolean>} `true` when the file was written.
 */
export async function saveDoc(doc) {
  if (settings.formatOnSave) await formatDoc(doc, {}, true);
  const text = doc.editor.value;
  try {
    await host.writeFile(doc.path, text);
  } catch (error) {
    notifyError(`Saving ${baseName(doc.path)}`, error);
    return false;
  }
  doc.savedText = text;
  setDirty(doc, doc.editor.value !== text);
  bus.emit('saved', doc);
  // Other open documents may validate against this file (a schema or a context).
  for (const other of state.docs) if (other !== doc) requestAnalysis(other);
  return true;
}

/**
 * Saves every document with unsaved changes to disk.
 *
 * @returns {Promise<boolean>} `true` when all of them were written.
 */
export async function saveAll() {
  let allSaved = true;
  for (const doc of state.docs.filter((d) => d.dirty)) {
    allSaved = (await saveDoc(doc)) && allSaved;
  }
  return allSaved;
}

/**
 * Reformats a document through the host's lossless formatter.
 *
 * @param {import('./state.js').Doc} doc The document.
 * @param {{minify?: boolean, sortKeys?: boolean}} [options] Minify instead of pretty print; sort keys.
 * @param {boolean} [quiet] Do not notify when the document is invalid (used by format on save).
 * @returns {Promise<boolean>} `true` when the text was formatted.
 */
export async function formatDoc(doc, { minify = false, sortKeys = false } = {}, quiet = false) {
  const style = { indent: minify ? { kind: 'minified' } : indentStyle(), sortKeys };
  try {
    const formatted = await host.formatText(doc.editor.value, style);
    doc.editor.replaceAll(formatted);
    return true;
  } catch (problem) {
    if (quiet) return false;
    const where = problem?.start ? ` (line ${problem.start.line})` : '';
    notify(`Cannot format: the document is not valid JSON${where}. ${problem?.message ?? problem}`, 'error');
    if (problem?.start) revealRange(doc, problem.start.offset, problem.end?.offset);
    return false;
  }
}

/**
 * Shows a range of the source, switching away from the tree-only view when needed.
 *
 * @param {import('./state.js').Doc} doc The document.
 * @param {number} start Offset where the range starts.
 * @param {number} [end] Offset where it ends.
 * @returns {void}
 */
export function revealRange(doc, start, end) {
  activate(doc);
  if (doc.mode === 'tree') setMode(doc, 'split');
  doc.editor.reveal(start, end);
}

/**
 * Closes a document's tab, asking what to do with unsaved changes.
 *
 * @param {import('./state.js').Doc} doc The document to close.
 * @returns {Promise<boolean>} `true` when the tab was closed.
 */
export async function closeDoc(doc) {
  if (doc.dirty) {
    const choice = await openModal({
      title: 'Unsaved changes',
      body: `Save the changes to ${baseName(doc.path)} before closing?`,
      buttons: [
        { label: 'Cancel', value: 'cancel' },
        { label: "Don't save", value: 'discard', danger: true },
        { label: 'Save', value: 'save', primary: true },
      ],
    });
    if (choice === null || choice === 'cancel') return false;
    if (choice === 'save' && !(await saveDoc(doc))) return false;
  }
  removeDoc(doc);
  return true;
}

/**
 * Removes a document from the open set without asking, and activates a neighbour.
 *
 * @param {import('./state.js').Doc} doc The document to remove.
 * @returns {void}
 */
export function removeDoc(doc) {
  const index = state.docs.indexOf(doc);
  if (index < 0) return;
  state.docs.splice(index, 1);
  forgetLinks(doc.path);
  bus.emit('docs');
  if (state.active === doc) activate(state.docs[Math.min(index, state.docs.length - 1)] ?? null);
  reportDirtyToHost();
}

/**
 * Closes every tab without asking; used when the vault is switched after confirmation.
 *
 * @returns {void}
 */
export function removeAllDocs() {
  state.docs.length = 0;
  bus.emit('docs');
  activate(null);
  reportDirtyToHost();
}

/**
 * Updates open documents after a file or folder was renamed on disk.
 *
 * @param {string} from The old vault-relative path.
 * @param {string} to The new vault-relative path.
 * @returns {void}
 */
export function renameOpenPaths(from, to) {
  for (const doc of state.docs) {
    const old = doc.path;
    if (old === from) doc.path = to;
    else if (old.startsWith(`${from}/`)) doc.path = to + old.slice(from.length);
    if (doc.path !== old) forgetLinks(old);
  }
  bus.emit('docs');
  bus.emit('active');
  reanalyseAll();
}

/**
 * Reloads a document's text from disk, discarding unsaved changes.
 *
 * @param {import('./state.js').Doc} doc The document to reload.
 * @returns {Promise<void>} Resolves when the text was replaced or the read failed.
 */
export async function reloadDocFromDisk(doc) {
  try {
    const text = await host.readFile(doc.path);
    doc.savedText = text;
    doc.editor.replaceAll(text);
    setDirty(doc, false);
    requestAnalysis(doc);
  } catch (error) {
    notifyError(`Reloading ${baseName(doc.path)}`, error);
  }
}

/**
 * Re-applies editor preferences to every open document, after settings changed.
 *
 * @returns {void}
 */
export function applyPreferencesToEditors() {
  for (const doc of state.docs) doc.editor.applyPreferences();
}
