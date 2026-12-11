/**
 * @file Builds a navigable tree of a JSON document, with source offsets for every node.
 *
 * The tree view, the outline and "JSON pointer at cursor" all need to map between values
 * and positions in the text. The parser is tolerant: on malformed input it returns the
 * part it understood, so the outline stays useful while a document is being edited.
 */

import { tokenize } from './tokenize.js';

/** Deepest nesting the tree builder follows; deeper values are left out. */
export const MAX_DEPTH = 512;

/**
 * @typedef {object} TreeNode
 * @property {'object'|'array'|'string'|'number'|'boolean'|'null'} type The value's JSON type.
 * @property {string|number|null} key Object key, array index, or `null` for the root.
 * @property {string} pointer RFC 6901 JSON Pointer of the value.
 * @property {number} start Offset where the value starts.
 * @property {number} end Offset one past the value's end.
 * @property {number} [keyStart] Offset of the key's opening quote, for object members.
 * @property {TreeNode[]} [children] Members or items, for objects and arrays.
 * @property {string} [raw] Source text of a scalar value.
 */

/**
 * Escapes one reference token of a JSON Pointer.
 *
 * @param {string|number} token An object key or array index.
 * @returns {string} The escaped token.
 */
export function escapePointerToken(token) {
  return String(token).replaceAll('~', '~0').replaceAll('/', '~1');
}

/**
 * Decodes a JSON string token, falling back to its raw content when it is malformed.
 *
 * @param {string} raw The token text including its quotes.
 * @returns {string} The decoded string.
 */
export function decodeString(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    // Malformed escapes: show the text between the quotes rather than nothing.
    return raw.slice(1, raw.endsWith('"') && raw.length > 1 ? -1 : undefined);
  }
}

/**
 * Parses `text` into a tree.
 *
 * @param {string} text The document.
 * @returns {TreeNode|null} The root node, or `null` when the text holds no value.
 */
export function buildTree(text) {
  const tokens = tokenize(text).filter((t) => t.type !== 'whitespace');
  const cursor = { tokens, index: 0, text };
  return readValue(cursor, null, '', 0);
}

/**
 * Reads the value at the cursor.
 *
 * @param {{tokens: import('./tokenize.js').Token[], index: number, text: string}} cursor Parser position; advanced past the value.
 * @param {string|number|null} key The key or index this value sits under.
 * @param {string} pointer The value's JSON Pointer.
 * @param {number} depth Current nesting depth.
 * @returns {TreeNode|null} The node, or `null` when no value starts here.
 */
function readValue(cursor, key, pointer, depth) {
  const token = cursor.tokens[cursor.index];
  if (!token || depth > MAX_DEPTH) return null;
  const raw = cursor.text.slice(token.start, token.end);
  if (raw === '{' || raw === '[') return readContainer(cursor, key, pointer, depth);
  const type = scalarType(token.type, raw);
  if (!type) return null;
  cursor.index += 1;
  return { type, key, pointer, start: token.start, end: token.end, raw };
}

/**
 * Maps a scalar token to a JSON type name.
 *
 * @param {string} tokenType The token's type.
 * @param {string} raw The token's text.
 * @returns {'string'|'number'|'boolean'|'null'|null} The JSON type, or `null` for a non-value token.
 */
function scalarType(tokenType, raw) {
  if (tokenType === 'string' || tokenType === 'key') return 'string';
  if (tokenType === 'number') return 'number';
  if (tokenType === 'literal') return raw === 'null' ? 'null' : 'boolean';
  return null;
}

/**
 * Reads an object or array at the cursor, recovering from malformed members by skipping them.
 *
 * @param {{tokens: import('./tokenize.js').Token[], index: number, text: string}} cursor Parser position on the opening bracket.
 * @param {string|number|null} key The key or index this container sits under.
 * @param {string} pointer The container's JSON Pointer.
 * @param {number} depth Current nesting depth.
 * @returns {TreeNode} The container node with the children that could be read.
 */
function readContainer(cursor, key, pointer, depth) {
  const open = cursor.tokens[cursor.index];
  const isObject = cursor.text[open.start] === '{';
  const close = isObject ? '}' : ']';
  const node = { type: isObject ? 'object' : 'array', key, pointer, start: open.start, end: open.end, children: [] };
  cursor.index += 1;
  // Every pass consumes at least one token, so the loop is bounded by the token count.
  while (cursor.index < cursor.tokens.length) {
    const token = cursor.tokens[cursor.index];
    const raw = cursor.text.slice(token.start, token.end);
    if (raw === close) {
      cursor.index += 1;
      node.end = token.end;
      return node;
    }
    const before = cursor.index;
    const child = isObject ? readMember(cursor, pointer, depth) : readItem(cursor, node, pointer, depth);
    if (child) node.children.push(child);
    if (cursor.index === before) cursor.index += 1;
    node.end = cursor.tokens[cursor.index - 1].end;
  }
  return node;
}

/**
 * Reads one `"key": value` member; skips the separator comma before it.
 *
 * @param {{tokens: import('./tokenize.js').Token[], index: number, text: string}} cursor Parser position.
 * @param {string} parentPointer JSON Pointer of the enclosing object.
 * @param {number} depth Nesting depth of the enclosing object.
 * @returns {TreeNode|null} The member's value node, or `null` when no member starts here.
 */
function readMember(cursor, parentPointer, depth) {
  const token = cursor.tokens[cursor.index];
  if (token.type === 'comma') {
    cursor.index += 1;
    return null;
  }
  if (token.type !== 'key') return null;
  const name = decodeString(cursor.text.slice(token.start, token.end));
  cursor.index += 2;
  const child = readValue(cursor, name, `${parentPointer}/${escapePointerToken(name)}`, depth + 1);
  if (child) child.keyStart = token.start;
  return child;
}

/**
 * Reads one array item; skips the separator comma before it.
 *
 * @param {{tokens: import('./tokenize.js').Token[], index: number, text: string}} cursor Parser position.
 * @param {TreeNode} parent The enclosing array, whose child count gives the index.
 * @param {string} parentPointer JSON Pointer of the enclosing array.
 * @param {number} depth Nesting depth of the enclosing array.
 * @returns {TreeNode|null} The item node, or `null` when no item starts here.
 */
function readItem(cursor, parent, parentPointer, depth) {
  if (cursor.tokens[cursor.index].type === 'comma') {
    cursor.index += 1;
    return null;
  }
  const index = parent.children.length;
  return readValue(cursor, index, `${parentPointer}/${index}`, depth + 1);
}

/**
 * Finds the deepest node whose source range contains `offset`.
 *
 * @param {TreeNode|null} root The tree to search.
 * @param {number} offset A text offset.
 * @returns {TreeNode|null} The innermost node at the offset, or `null` outside the document.
 */
export function nodeAtOffset(root, offset) {
  let node = root;
  let found = null;
  // Each step descends one level, so the loop is bounded by MAX_DEPTH.
  while (node && offset >= (node.keyStart ?? node.start) && offset <= node.end) {
    found = node;
    node = (node.children ?? []).find((c) => offset >= (c.keyStart ?? c.start) && offset <= c.end) ?? null;
  }
  return found;
}

/**
 * Finds the node a JSON Pointer names.
 *
 * @param {TreeNode|null} root The tree to search.
 * @param {string} pointer An RFC 6901 pointer.
 * @returns {TreeNode|null} The node, or `null` when the pointer names nothing.
 */
export function nodeAtPointer(root, pointer) {
  if (!root || pointer === '') return root;
  let node = root;
  for (const escaped of pointer.split('/').slice(1)) {
    const token = escaped.replaceAll('~1', '/').replaceAll('~0', '~');
    const children = node.children ?? [];
    // The last duplicate wins, as in the Rust core and in JSON.parse.
    node = children.findLast((c) => String(c.key) === token) ?? null;
    if (!node) return null;
  }
  return node;
}

/**
 * Describes a node in a few words for the tree view and outline.
 *
 * @param {TreeNode} node The node to describe.
 * @returns {string} For containers a count such as `{3}` or `[12]`; for scalars the source text.
 */
export function summarize(node) {
  if (node.type === 'object') return `{${node.children.length}}`;
  if (node.type === 'array') return `[${node.children.length}]`;
  return node.raw.length > 120 ? `${node.raw.slice(0, 117)}…` : node.raw;
}
