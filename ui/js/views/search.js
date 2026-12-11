/**
 * @file The search panel in the left sidebar: finds text across the vault's files.
 */

import { host } from '../backend.js';
import { debounce, h } from '../dom.js';
import { bus } from '../state.js';
import { notifyError } from '../widgets/toast.js';
import { openFile } from '../workspace.js';

/**
 * Builds the search panel.
 *
 * @returns {{element: HTMLElement, focus: () => void}} The panel and a function that focuses its field.
 */
export function createSearchPanel() {
  const input = h('input.text-input.search-input', { type: 'search', placeholder: 'Search in vault…', 'aria-label': 'Search in vault', spellcheck: false });
  const summary = h('p.panel-empty', {}, 'Type to search the text of every JSON file in the vault.');
  const results = h('div.search-results', { role: 'list' });
  let latest = 0;
  const run = async () => {
    const query = input.value.trim();
    const ticket = ++latest;
    if (query.length < 2) {
      results.replaceChildren();
      summary.textContent = 'Type at least two characters.';
      return;
    }
    try {
      const hits = await host.searchVault(query);
      if (ticket !== latest) return;
      renderHits(results, summary, hits);
    } catch (error) {
      notifyError('Searching the vault', error);
    }
  };
  input.addEventListener('input', debounce(run, 200));
  bus.on('vault', () => {
    input.value = '';
    results.replaceChildren();
  });
  const element = h(
    'section.panel.search.hidden',
    { 'aria-label': 'Search' },
    h('header.panel-header', {}, h('div.panel-title', {}, 'Search')),
    h('div.search-box', {}, input),
    summary,
    results,
  );
  return { element, focus: () => input.focus() };
}

/**
 * Draws search hits grouped by file.
 *
 * @param {HTMLElement} results The results container.
 * @param {HTMLElement} summary The line that states how many matches were found.
 * @param {Array<{path: string, line: number, column: number, preview: string}>} hits The matches.
 * @returns {void}
 */
function renderHits(results, summary, hits) {
  const files = new Map();
  for (const hit of hits) {
    if (!files.has(hit.path)) files.set(hit.path, []);
    files.get(hit.path).push(hit);
  }
  summary.textContent =
    hits.length === 0
      ? 'No matches.'
      : `${hits.length}${hits.length >= 500 ? '+' : ''} match${hits.length === 1 ? '' : 'es'} in ${files.size} file${files.size === 1 ? '' : 's'}`;
  results.replaceChildren(
    ...[...files].flatMap(([path, fileHits]) => [
      h('div.search-file', { title: path }, path),
      ...fileHits.map((hit) =>
        h(
          'div.search-hit',
          {
            role: 'listitem',
            tabIndex: 0,
            onclick: () => openFile(hit.path, hit),
            onkeydown: (event) => event.key === 'Enter' && openFile(hit.path, hit),
          },
          h('span.search-line', {}, String(hit.line)),
          h('span.search-preview', {}, hit.preview),
        ),
      ),
    ]),
  );
}
