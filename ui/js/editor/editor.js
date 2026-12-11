/**
 * @file The source editor: a native text area with a syntax-highlighted layer behind it.
 *
 * The text area keeps native editing, selection, undo, IME and accessibility. Its text is
 * transparent; an aligned `<pre>` underneath shows the coloured tokens and another shows
 * problem underlines. Both layers follow the text area's scroll position.
 */

import { h } from '../dom.js';
import { tokenize } from '../json/tokenize.js';
import { handleEditingKey } from './keys.js';

/** Documents longer than this are shown without highlighting, to keep typing responsive. */
export const HIGHLIGHT_LIMIT = 400_000;
/** Padding around the text, in CSS pixels; must match `.editor-layer` in editor.css. */
const PADDING = 8;

/**
 * @typedef {object} Problem A diagnostic from the host.
 * @property {'error'|'warning'|'info'} severity How serious it is.
 * @property {string} message What is wrong.
 * @property {{line: number, column: number, offset: number}|null} start Where it starts.
 * @property {{line: number, column: number, offset: number}|null} end Where it ends.
 */

/** A source editor for one document. */
export class Editor {
  /**
   * @param {object} options Editor options.
   * @param {(text: string) => void} options.onChange Called after every edit.
   * @param {(cursor: {line: number, column: number, offset: number}) => void} options.onCursor Called when the caret moves.
   * @param {() => {indent: string, autoClose: boolean, fontSize: number}} options.preferences Returns the current editing preferences.
   */
  constructor({ onChange, onCursor, preferences }) {
    this.onChange = onChange;
    this.onCursor = onCursor;
    this.preferences = preferences;
    this.problems = [];
    this.input = h('textarea.editor-input', {
      spellcheck: false,
      wrap: 'off',
      autocapitalize: 'off',
      autocomplete: 'off',
      'aria-label': 'JSON source',
    });
    this.highlight = h('pre.editor-layer.editor-highlight', { 'aria-hidden': 'true' });
    this.marks = h('pre.editor-layer.editor-marks', { 'aria-hidden': 'true' });
    this.activeLine = h('div.editor-active-line');
    this.numbers = h('pre.editor-numbers', { 'aria-hidden': 'true' });
    this.dots = h('div.editor-dots', { 'aria-hidden': 'true' });
    this.gutter = h('div.editor-gutter', {}, this.numbers, this.dots);
    const scroll = h('div.editor-scroll', {}, this.activeLine, this.highlight, this.marks, this.input);
    this.element = h('div.editor', {}, this.gutter, scroll);
    this.lineCount = 0;
    this.bindEvents();
    this.applyPreferences();
  }

  /**
   * Wires the text area's events to the layers and callbacks.
   *
   * @returns {void}
   */
  bindEvents() {
    this.input.addEventListener('input', () => {
      this.renderText();
      this.onChange(this.input.value);
      this.updateCursor();
    });
    this.input.addEventListener('scroll', () => this.syncScroll());
    this.input.addEventListener('keydown', (event) => handleEditingKey(event, this.input, this.preferences()));
    for (const type of ['keyup', 'click', 'focus', 'select']) {
      this.input.addEventListener(type, () => this.updateCursor());
    }
  }

  /** @returns {string} The editor's text. */
  get value() {
    return this.input.value;
  }

  /**
   * Line height in CSS pixels for the current font size.
   *
   * @returns {number} The line height.
   */
  get lineHeight() {
    return Math.round(this.preferences().fontSize * 1.55);
  }

  /**
   * Replaces the whole text without recording an undo step. Use when loading a file.
   *
   * @param {string} text The new text.
   * @returns {void}
   */
  load(text) {
    this.input.value = text;
    this.input.setSelectionRange(0, 0);
    this.renderText();
    this.updateCursor();
  }

  /**
   * Replaces the whole text as one undoable edit, keeping the caret's line when possible.
   * Use for formatting. Fires `onChange` through the text area's input event.
   *
   * @param {string} text The new text.
   * @returns {void}
   */
  replaceAll(text) {
    if (text === this.input.value) return;
    const { line } = this.cursor();
    const top = this.input.scrollTop;
    this.input.focus();
    this.input.select();
    if (!document.execCommand('insertText', false, text)) {
      // execCommand is unavailable in some engines; fall back to a non-undoable replace.
      this.input.value = text;
      this.input.dispatchEvent(new Event('input'));
    }
    const offset = offsetOfLine(this.input.value, line);
    this.input.setSelectionRange(offset, offset);
    this.input.scrollTop = top;
    this.updateCursor();
  }

  /**
   * Applies font size and line height from the preferences and re-renders.
   *
   * @returns {void}
   */
  applyPreferences() {
    const { fontSize, indent } = this.preferences();
    this.element.style.setProperty('--editor-font-size', `${fontSize}px`);
    this.element.style.setProperty('--editor-line-height', `${this.lineHeight}px`);
    this.element.style.setProperty('--editor-tab-size', String(indent === '\t' ? 4 : indent.length));
    this.renderText();
    this.renderProblems();
    this.updateCursor();
  }

  /**
   * Rebuilds the highlight layer and line numbers from the text.
   *
   * @returns {void}
   */
  renderText() {
    const text = this.input.value;
    const plain = text.length > HIGHLIGHT_LIMIT;
    this.element.classList.toggle('editor-plain', plain);
    this.highlight.replaceChildren(plain ? '' : highlightFragment(text));
    const lineCount = countLines(text);
    if (lineCount !== this.lineCount) {
      this.lineCount = lineCount;
      this.numbers.textContent = Array.from({ length: lineCount }, (_, i) => i + 1).join('\n');
      this.gutter.style.width = `${String(lineCount).length * 0.62 + 2.2}em`;
    }
    this.renderMarks();
  }

  /**
   * Shows `problems` as underlines in the text and dots in the gutter.
   *
   * @param {Problem[]} problems The diagnostics for the current text.
   * @returns {void}
   */
  setProblems(problems) {
    this.problems = problems.filter((p) => p.start && p.end);
    this.renderProblems();
  }

  /**
   * Redraws underlines and gutter dots.
   *
   * @returns {void}
   */
  renderProblems() {
    this.renderMarks();
    const worstByLine = new Map();
    for (const problem of this.problems) {
      const known = worstByLine.get(problem.start.line);
      if (!known || rank(problem.severity) > rank(known)) worstByLine.set(problem.start.line, problem.severity);
    }
    const dots = [...worstByLine].map(([line, severity]) =>
      h(`div.editor-dot.${severity}`, { style: { top: `${(line - 1) * this.lineHeight + PADDING}px` } }),
    );
    this.dots.replaceChildren(...dots);
  }

  /**
   * Rebuilds the underline layer from the problems.
   *
   * @returns {void}
   */
  renderMarks() {
    const text = this.input.value;
    if (text.length > HIGHLIGHT_LIMIT || this.problems.length === 0) {
      this.marks.replaceChildren();
      return;
    }
    this.marks.replaceChildren(marksFragment(text, this.problems));
  }

  /**
   * Keeps the layers and the gutter aligned with the text area's scroll position.
   *
   * @returns {void}
   */
  syncScroll() {
    const { scrollTop, scrollLeft } = this.input;
    const shift = `translate(${-scrollLeft}px, ${-scrollTop}px)`;
    this.highlight.style.transform = shift;
    this.marks.style.transform = shift;
    this.numbers.style.transform = `translateY(${-scrollTop}px)`;
    this.dots.style.transform = `translateY(${-scrollTop}px)`;
    this.positionActiveLine();
  }

  /**
   * Returns the caret position.
   *
   * @returns {{line: number, column: number, offset: number}} 1-based line and column, 0-based offset.
   */
  cursor() {
    const offset = this.input.selectionStart;
    const before = this.input.value.slice(0, offset);
    const line = countLines(before);
    return { line, column: offset - before.lastIndexOf('\n'), offset };
  }

  /**
   * Moves the active-line highlight and reports the caret position.
   *
   * @returns {void}
   */
  updateCursor() {
    this.positionActiveLine();
    this.onCursor(this.cursor());
  }

  /**
   * Places the active-line highlight behind the caret's line.
   *
   * @returns {void}
   */
  positionActiveLine() {
    const { line } = this.cursor();
    this.activeLine.style.transform = `translateY(${(line - 1) * this.lineHeight + PADDING - this.input.scrollTop}px)`;
  }

  /**
   * Selects a range and scrolls it into view, centred vertically.
   *
   * @param {number} start Offset where the selection starts.
   * @param {number} [end] Offset where it ends; defaults to `start` (a caret).
   * @returns {void}
   */
  reveal(start, end = start) {
    const length = this.input.value.length;
    const from = Math.min(Math.max(start, 0), length);
    const to = Math.min(Math.max(end, from), length);
    this.input.focus({ preventScroll: true });
    this.input.setSelectionRange(from, to);
    const line = countLines(this.input.value.slice(0, from));
    const target = (line - 1) * this.lineHeight - this.input.clientHeight / 2 + this.lineHeight;
    this.input.scrollTop = Math.max(0, target);
    this.syncScroll();
    this.updateCursor();
  }

  /**
   * Converts a 1-based line and column to a text offset.
   *
   * @param {number} line 1-based line number.
   * @param {number} [column] 1-based column.
   * @returns {number} The offset, clamped to the line's end.
   */
  offsetAt(line, column = 1) {
    const text = this.input.value;
    const lineStart = offsetOfLine(text, line);
    const lineEnd = text.indexOf('\n', lineStart);
    return Math.min(lineStart + column - 1, lineEnd < 0 ? text.length : lineEnd);
  }

  /**
   * Gives the text area keyboard focus.
   *
   * @returns {void}
   */
  focus() {
    this.input.focus({ preventScroll: true });
  }
}

/**
 * Orders severities so the worst can be picked.
 *
 * @param {string} severity `error`, `warning` or `info`.
 * @returns {number} A larger number for a more serious severity.
 */
function rank(severity) {
  return { info: 1, warning: 2, error: 3 }[severity] ?? 0;
}

/**
 * Counts the lines of `text`.
 *
 * @param {string} text Any text.
 * @returns {number} The number of lines; an empty text has one.
 */
export function countLines(text) {
  let lines = 1;
  let at = text.indexOf('\n');
  while (at >= 0) {
    lines += 1;
    at = text.indexOf('\n', at + 1);
  }
  return lines;
}

/**
 * Returns the offset at which a line starts.
 *
 * @param {string} text Any text.
 * @param {number} line 1-based line number.
 * @returns {number} The offset of the line's first character; the text's length past the end.
 */
export function offsetOfLine(text, line) {
  let offset = 0;
  for (let current = 1; current < line; current += 1) {
    const next = text.indexOf('\n', offset);
    if (next < 0) return text.length;
    offset = next + 1;
  }
  return offset;
}

/**
 * Builds the coloured token spans for `text`.
 *
 * @param {string} text The document.
 * @returns {DocumentFragment} One span per non-whitespace token, plain text between them.
 */
export function highlightFragment(text) {
  const fragment = document.createDocumentFragment();
  for (const token of tokenize(text)) {
    const slice = text.slice(token.start, token.end);
    if (token.type === 'whitespace') {
      fragment.append(slice);
    } else {
      const span = document.createElement('span');
      span.className = `tok-${token.type}`;
      span.textContent = slice;
      fragment.append(span);
    }
  }
  // A trailing newline needs a character after it, or the last line has no height.
  fragment.append('\n');
  return fragment;
}

/**
 * Computes the underline ranges for `problems`: sorted, non-overlapping, and limited to the
 * first line of each problem so a container-level problem does not underline its whole body.
 *
 * @param {string} text The document.
 * @param {Problem[]} problems Located diagnostics.
 * @returns {Array<{start: number, end: number, severity: string}>} Ranges to underline.
 */
export function markRanges(text, problems) {
  const ranges = problems
    .map((problem) => {
      const start = Math.min(problem.start.offset, text.length);
      const lineEnd = text.indexOf('\n', start);
      const limit = lineEnd < 0 ? text.length : lineEnd;
      const end = Math.max(Math.min(problem.end.offset, limit), Math.min(start + 1, text.length));
      return { start, end, severity: problem.severity };
    })
    .sort((a, b) => a.start - b.start || rank(b.severity) - rank(a.severity));
  const merged = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.start < last.end) continue;
    if (range.end > range.start) merged.push(range);
  }
  return merged;
}

/**
 * Builds the underline layer: the document's text, invisible, with marked spans.
 *
 * @param {string} text The document.
 * @param {Problem[]} problems Located diagnostics.
 * @returns {DocumentFragment} Text nodes and `span.mark` elements covering the whole text.
 */
function marksFragment(text, problems) {
  const fragment = document.createDocumentFragment();
  let pos = 0;
  for (const range of markRanges(text, problems)) {
    fragment.append(text.slice(pos, range.start));
    const span = document.createElement('span');
    span.className = `mark ${range.severity}`;
    span.textContent = text.slice(range.start, range.end);
    fragment.append(span);
    pos = range.end;
  }
  fragment.append(text.slice(pos), '\n');
  return fragment;
}
