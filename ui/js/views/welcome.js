/**
 * @file The start screen shown before a vault is open, and the empty state shown when a
 * vault is open but no file is.
 */

import { host } from '../backend.js';
import { displayKeys } from '../commands.js';
import { baseName, h } from '../dom.js';
import { icon } from '../icons.js';
import { openRecentVault, pickVault } from '../vault.js';

/**
 * Builds the start screen.
 *
 * @returns {{element: HTMLElement, refresh: () => Promise<void>}} The screen and a function
 *   that reloads its list of recent vaults from the host.
 */
export function createWelcome() {
  const recents = h('div.recent-list');
  const element = h(
    'div.welcome',
    {},
    h(
      'div.welcome-card',
      {},
      h('img.welcome-logo', { src: 'assets/logo.svg', alt: '', width: 88, height: 88 }),
      h('h1', {}, 'JSON Glass'),
      h('p.welcome-tagline', {}, 'Edit, format and validate JSON, JSON Schema and JSON-LD. Offline, on your own files.'),
      h('button.button.primary.large', { type: 'button', onclick: pickVault }, icon('vault', 18), 'Open folder as vault'),
      h('p.welcome-hint', {}, 'A vault is any folder of JSON files. JSON Glass reads and writes only inside it.'),
      recents,
    ),
  );
  const refresh = async () => {
    try {
      renderRecents(recents, await host.recentVaults());
    } catch (error) {
      console.error('Listing recent vaults failed', error);
      renderRecents(recents, []);
    }
  };
  return { element, refresh };
}

/**
 * Draws the list of recent vaults.
 *
 * @param {HTMLElement} container The list container.
 * @param {string[]} paths Folder paths, newest first.
 * @returns {void}
 */
function renderRecents(container, paths) {
  if (paths.length === 0) return container.replaceChildren();
  container.replaceChildren(
    h('h2', {}, 'Recent vaults'),
    ...paths.map((path) =>
      h(
        'button.recent',
        { type: 'button', title: path, onclick: () => openRecentVault(path) },
        icon('vault', 16),
        h('span.recent-name', {}, baseName(path.replaceAll('\\', '/'))),
        h('span.recent-path', {}, path),
      ),
    ),
  );
}

/**
 * Builds the empty state for a vault with no open file.
 *
 * @param {Array<{label: string, keys?: string, run: () => void}>} actions Shortcuts to offer.
 * @returns {HTMLElement} The empty state.
 */
export function createEmptyState(actions) {
  return h(
    'div.empty-state',
    {},
    h('h2', {}, 'No file is open'),
    ...actions.map((action) =>
      h(
        'button.empty-action',
        { type: 'button', onclick: action.run },
        h('span', {}, action.label),
        action.keys ? h('kbd', {}, displayKeys(action.keys)) : null,
      ),
    ),
  );
}
