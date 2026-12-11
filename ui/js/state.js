/**
 * @file Shared application state and the event bus views use to stay in sync.
 */

/**
 * @typedef {object} Doc An open document (one tab).
 * @property {string} path Vault-relative path.
 * @property {string} savedText The text as last read from or written to disk.
 * @property {boolean} dirty `true` when the editor text differs from `savedText`.
 * @property {import('./editor/editor.js').Editor} editor The document's editor.
 * @property {'source'|'tree'|'split'} mode Which view of the document is shown.
 * @property {object|null} analysis The host's latest analysis of the text.
 * @property {number} version Incremented on every edit; guards against stale analyses.
 * @property {import('./json/tree.js').TreeNode|null|undefined} tree Cached tree; `undefined` when stale.
 */

/** Everything views read. Mutate through the workspace and vault modules, then emit. */
export const state = {
  /** @type {{name: string, root: string}|null} The open vault. */
  vault: null,
  /** @type {Array<{path: string, isDir: boolean, size: number}>} The vault listing. */
  entries: [],
  /** @type {boolean} `true` when the listing was cut short by the host's limits. */
  entriesTruncated: false,
  /** @type {{schemas: Array<{fileMatch: string[], schema: string}>, contexts: Record<string, string>}} */
  config: { schemas: [], contexts: {} },
  /** @type {Doc[]} Open documents in tab order. */
  docs: [],
  /** @type {Doc|null} The document whose tab is active. */
  active: null,
};

const listeners = new Map();

/** A minimal publish/subscribe bus. Events are named in the module that emits them. */
export const bus = {
  /**
   * Subscribes to an event.
   *
   * @param {string} event The event name.
   * @param {(detail?: unknown) => void} handler Called on each emit.
   * @returns {void}
   */
  on(event, handler) {
    if (!listeners.has(event)) listeners.set(event, []);
    listeners.get(event).push(handler);
  },
  /**
   * Publishes an event to its subscribers. A failing subscriber is logged and does not
   * stop the others.
   *
   * @param {string} event The event name.
   * @param {unknown} [detail] Data for the subscribers.
   * @returns {void}
   */
  emit(event, detail) {
    for (const handler of listeners.get(event) ?? []) {
      try {
        handler(detail);
      } catch (error) {
        console.error(`Handler for "${event}" failed`, error);
      }
    }
  },
};
