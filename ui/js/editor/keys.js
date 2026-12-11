/**
 * @file Editing conveniences for the source editor: indentation and bracket pairing.
 *
 * The logic is split into pure functions that compute an edit from the text and selection,
 * and one function that applies it to the text area. The pure part is unit tested.
 */

const PAIRS = { '{': '}', '[': ']', '"': '"' };
const CLOSERS = new Set(['}', ']', '"']);

/**
 * @typedef {object} Edit A replacement of part of the text.
 * @property {number} from Offset where the replaced range starts.
 * @property {number} to Offset where the replaced range ends.
 * @property {string} insert The text to put there.
 * @property {number} caret Caret offset after the edit.
 */

/**
 * Computes the edit for a key press, if the editor handles that key itself.
 *
 * @param {string} key The `KeyboardEvent.key` value.
 * @param {boolean} shift Whether Shift is held.
 * @param {string} text The document.
 * @param {number} start Selection start offset.
 * @param {number} end Selection end offset.
 * @param {{indent: string, autoClose: boolean}} preferences Editing preferences.
 * @returns {Edit|null} The edit to apply, or `null` to let the browser handle the key.
 */
export function editForKey(key, shift, text, start, end, preferences) {
  if (key === 'Tab') return shift ? outdentEdit(text, start, preferences.indent) : insertEdit(start, end, preferences.indent);
  if (key === 'Enter') return newlineEdit(text, start, end, preferences.indent);
  if (!preferences.autoClose) return null;
  if (key === 'Backspace') return pairBackspaceEdit(text, start, end);
  if (CLOSERS.has(key) && start === end && text[start] === key && !(key === '"' && text[start - 1] === '\\')) {
    return { from: start, to: start, insert: '', caret: start + 1 };
  }
  if (PAIRS[key]) return pairEdit(key, text, start, end);
  return null;
}

/**
 * Builds an edit that replaces the selection with `insert`.
 *
 * @param {number} start Selection start offset.
 * @param {number} end Selection end offset.
 * @param {string} insert The text to insert.
 * @returns {Edit} The edit, with the caret after the inserted text.
 */
function insertEdit(start, end, insert) {
  return { from: start, to: end, insert, caret: start + insert.length };
}

/**
 * Builds the edit for Shift+Tab: removes one indent level from the caret's line.
 *
 * @param {string} text The document.
 * @param {number} start Caret offset.
 * @param {string} indent One indentation level.
 * @returns {Edit|null} The edit, or `null` when the line is not indented.
 */
function outdentEdit(text, start, indent) {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const leading = text.slice(lineStart).match(/^[ \t]*/)[0];
  const remove = leading.startsWith(indent) ? indent.length : leading.startsWith('\t') ? 1 : Math.min(leading.length, indent.length);
  if (remove === 0) return null;
  return { from: lineStart, to: lineStart + remove, insert: '', caret: Math.max(lineStart, start - remove) };
}

/**
 * Builds the edit for Enter: keeps the line's indentation, indents after an opening
 * bracket, and puts a directly following closing bracket on its own line.
 *
 * @param {string} text The document.
 * @param {number} start Selection start offset.
 * @param {number} end Selection end offset.
 * @param {string} indent One indentation level.
 * @returns {Edit} The edit.
 */
function newlineEdit(text, start, end, indent) {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const base = text.slice(lineStart, start).match(/^[ \t]*/)[0];
  const before = text[start - 1];
  const after = text[end];
  const opens = before === '{' || before === '[';
  const closes = opens && after === PAIRS[before];
  const head = `\n${base}${opens ? indent : ''}`;
  return { from: start, to: end, insert: closes ? `${head}\n${base}` : head, caret: start + head.length };
}

/**
 * Builds the edit for typing an opening bracket or quote: inserts its partner, or wraps
 * the selection.
 *
 * @param {string} open The typed character.
 * @param {string} text The document.
 * @param {number} start Selection start offset.
 * @param {number} end Selection end offset.
 * @returns {Edit|null} The edit, or `null` when pairing would get in the way.
 */
function pairEdit(open, text, start, end) {
  const close = PAIRS[open];
  if (start !== end) {
    const selected = text.slice(start, end);
    return { from: start, to: end, insert: `${open}${selected}${close}`, caret: end + 2 };
  }
  const next = text[start] ?? '';
  const nextAllowsPair = next === '' || /[\s,\]}:]/.test(next);
  const insideWord = open === '"' && /[\w"\\]/.test(text[start - 1] ?? '');
  if (!nextAllowsPair || insideWord) return null;
  return { from: start, to: end, insert: `${open}${close}`, caret: start + 1 };
}

/**
 * Builds the edit for Backspace between an empty pair: removes both characters.
 *
 * @param {string} text The document.
 * @param {number} start Selection start offset.
 * @param {number} end Selection end offset.
 * @returns {Edit|null} The edit, or `null` when the caret is not inside an empty pair.
 */
function pairBackspaceEdit(text, start, end) {
  const before = text[start - 1];
  if (start !== end || !PAIRS[before] || text[start] !== PAIRS[before]) return null;
  return { from: start - 1, to: start + 1, insert: '', caret: start - 1 };
}

/**
 * Handles a key press in the text area: applies the editor's own edit when there is one.
 *
 * Mutates the text area through `execCommand('insertText')` so the edit joins the native
 * undo history.
 *
 * @param {KeyboardEvent} event The key press.
 * @param {HTMLTextAreaElement} input The text area.
 * @param {{indent: string, autoClose: boolean}} preferences Editing preferences.
 * @returns {void}
 */
export function handleEditingKey(event, input, preferences) {
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
  const edit = editForKey(event.key, event.shiftKey, input.value, input.selectionStart, input.selectionEnd, preferences);
  if (!edit) return;
  event.preventDefault();
  applyEdit(input, edit);
}

/**
 * Applies `edit` to the text area as an undoable change.
 *
 * @param {HTMLTextAreaElement} input The text area.
 * @param {Edit} edit The edit to apply.
 * @returns {void}
 */
function applyEdit(input, edit) {
  if (edit.from !== edit.to || edit.insert !== '') {
    input.setSelectionRange(edit.from, edit.to);
    const command = edit.insert === '' ? 'delete' : 'insertText';
    if (!document.execCommand(command, false, edit.insert)) {
      // No execCommand support: change the text directly (not undoable) and notify listeners.
      input.setRangeText(edit.insert, edit.from, edit.to, 'end');
      input.dispatchEvent(new Event('input'));
    }
  }
  input.setSelectionRange(edit.caret, edit.caret);
}
