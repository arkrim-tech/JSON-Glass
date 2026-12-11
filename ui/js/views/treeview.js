/**
 * @file The tree view of a document: a collapsible outline of every value.
 */

import { h } from '../dom.js';
import { icon } from '../icons.js';
import { summarize } from '../json/tree.js';
import { openMenu } from '../widgets/menu.js';
import { copyText } from './explorer.js';

/** How many children are rendered at once; the rest sit behind a "show more" row. */
const PAGE = 200;
/** Containers at or above this depth start expanded. */
const AUTO_EXPAND_DEPTH = 1;

/**
 * Renders a tree into `container`.
 *
 * @param {HTMLElement} container The element to fill.
 * @param {import('../json/tree.js').TreeNode|null} root The document's tree.
 * @param {object} options Rendering options.
 * @param {Set<string>} options.expanded Pointers of expanded containers; updated as the person toggles.
 * @param {(node: import('../json/tree.js').TreeNode) => void} options.onReveal Called to show a node in the source.
 * @param {string} [options.selected] Pointer of the node to mark as selected.
 * @param {string} [options.emptyText] Shown when there is no tree.
 * @returns {void}
 */
export function renderTree(container, root, { expanded, onReveal, selected, emptyText = 'Nothing to show: the document has no value yet.' }) {
  if (!root) {
    container.replaceChildren(h('p.panel-empty', {}, emptyText));
    return;
  }
  if (!expanded.has('#init')) {
    expanded.add('#init');
    expanded.add(root.pointer);
    if (AUTO_EXPAND_DEPTH > 0) for (const child of root.children ?? []) if (child.children && child.children.length <= 20) expanded.add(child.pointer);
  }
  const context = { expanded, onReveal, selected, rerender: () => renderTree(container, root, { expanded, onReveal, selected, emptyText }) };
  const rows = [];
  appendNode(rows, root, 0, context);
  container.replaceChildren(...rows);
}

/**
 * Appends the row for `node` and, when expanded, its children's rows.
 *
 * Recursion depth is bounded by the tree builder's depth limit.
 *
 * @param {HTMLElement[]} rows The output list.
 * @param {import('../json/tree.js').TreeNode} node The node to render.
 * @param {number} depth The node's nesting depth.
 * @param {object} context Shared rendering state from {@link renderTree}.
 * @returns {void}
 */
function appendNode(rows, node, depth, context) {
  const isContainer = Boolean(node.children);
  const open = isContainer && context.expanded.has(node.pointer);
  rows.push(nodeRow(node, depth, open, context));
  if (!open) return;
  const limit = context.expanded.has(`${node.pointer}#all`) ? node.children.length : PAGE;
  for (const child of node.children.slice(0, limit)) appendNode(rows, child, depth + 1, context);
  if (node.children.length > limit) {
    const showAll = () => {
      context.expanded.add(`${node.pointer}#all`);
      context.rerender();
    };
    rows.push(
      h(
        'button.tree-more',
        { type: 'button', style: { marginLeft: `${(depth + 1) * 16 + 22}px` }, onclick: showAll },
        `Show all ${node.children.length} items (${node.children.length - limit} more)`,
      ),
    );
  }
}

/**
 * Builds one row of the tree.
 *
 * @param {import('../json/tree.js').TreeNode} node The node.
 * @param {number} depth The node's nesting depth.
 * @param {boolean} open Whether the node is an expanded container.
 * @param {object} context Shared rendering state from {@link renderTree}.
 * @returns {HTMLElement} The row.
 */
function nodeRow(node, depth, open, context) {
  const isContainer = Boolean(node.children);
  const toggle = () => {
    if (!isContainer) return context.onReveal(node);
    if (open) context.expanded.delete(node.pointer);
    else context.expanded.add(node.pointer);
    context.rerender();
  };
  const keyLabel = node.key === null ? null : h(`span.tree-key${typeof node.key === 'number' ? '.index' : ''}`, {}, String(node.key));
  return h(
    `div.tree-row${context.selected === node.pointer ? '.selected' : ''}`,
    {
      role: 'treeitem',
      tabIndex: 0,
      'aria-expanded': isContainer ? String(open) : null,
      'data-pointer': node.pointer,
      style: { paddingLeft: `${depth * 16 + 6}px` },
      onclick: toggle,
      ondblclick: () => context.onReveal(node),
      onkeydown: (event) => treeKey(event, node, toggle, context),
      oncontextmenu: (event) => {
        event.preventDefault();
        openMenu(event.clientX, event.clientY, nodeMenu(node, context));
      },
    },
    isContainer ? h(`span.tree-twist${open ? '.open' : ''}`, {}, icon('chevron', 13)) : h('span.tree-twist'),
    keyLabel,
    keyLabel ? h('span.tree-colon', {}, ':') : null,
    h(`span.tree-value.type-${node.type}`, {}, summarize(node)),
    h('span.tree-type', {}, node.type),
  );
}

/**
 * Handles keys on a tree row: Enter reveals the node in the source, Space and the
 * horizontal arrows toggle it.
 *
 * @param {KeyboardEvent} event The key press.
 * @param {import('../json/tree.js').TreeNode} node The row's node.
 * @param {() => void} toggle Expands or collapses the node.
 * @param {object} context Shared rendering state from {@link renderTree}.
 * @returns {void}
 */
function treeKey(event, node, toggle, context) {
  const open = context.expanded.has(node.pointer);
  if (event.key === 'Enter') {
    event.preventDefault();
    context.onReveal(node);
  } else if (event.key === ' ' || (event.key === 'ArrowRight' && !open) || (event.key === 'ArrowLeft' && open)) {
    event.preventDefault();
    if (node.children) toggle();
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const sibling = event.key === 'ArrowDown' ? event.currentTarget.nextElementSibling : event.currentTarget.previousElementSibling;
    sibling?.focus();
  }
}

/**
 * Builds the context menu of a tree row.
 *
 * @param {import('../json/tree.js').TreeNode} node The row's node.
 * @param {object} context Shared rendering state from {@link renderTree}.
 * @returns {Array<import('../widgets/menu.js').MenuItem>} The menu items.
 */
function nodeMenu(node, context) {
  return [
    { label: 'Show in source', icon: 'code', run: () => context.onReveal(node) },
    { label: 'Copy JSON Pointer', run: () => copyText(node.pointer) },
    { label: 'Copy key', run: () => copyText(String(node.key ?? '')) },
  ];
}
