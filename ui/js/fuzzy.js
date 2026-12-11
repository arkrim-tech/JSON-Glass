/**
 * @file Fuzzy matching for the command palette and the quick switcher.
 */

/**
 * Scores how well `query` matches `text` as a case-insensitive subsequence.
 *
 * @param {string} query What the person typed.
 * @param {string} text A candidate label.
 * @returns {{score: number, positions: number[]}|null} `null` when not every query character
 *   appears in order. Higher scores are better: consecutive matches and matches at the start
 *   of a word or path segment score more, and shorter candidates win ties.
 */
export function fuzzyMatch(query, text) {
  const needle = query.toLowerCase();
  const haystack = text.toLowerCase();
  const positions = [];
  let score = 0;
  let from = 0;
  for (const ch of needle) {
    if (ch === ' ') continue;
    const at = haystack.indexOf(ch, from);
    if (at < 0) return null;
    const consecutive = positions.length > 0 && at === positions.at(-1) + 1;
    const wordStart = at === 0 || /[\s/\\._-]/.test(haystack[at - 1]);
    score += 1 + (consecutive ? 5 : 0) + (wordStart ? 3 : 0);
    positions.push(at);
    from = at + 1;
  }
  return { score: score - text.length / 1000, positions };
}

/**
 * Filters and ranks `items` by `query`.
 *
 * @template T
 * @param {string} query What the person typed; empty keeps every item in its given order.
 * @param {T[]} items The candidates.
 * @param {(item: T) => string} label Returns the text to match for an item.
 * @param {number} [limit] Most results to return.
 * @returns {Array<{item: T, positions: number[]}>} The best matches, best first.
 */
export function fuzzyFilter(query, items, label, limit = 100) {
  if (!query.trim()) return items.slice(0, limit).map((item) => ({ item, positions: [] }));
  const matches = [];
  for (const item of items) {
    const match = fuzzyMatch(query, label(item));
    if (match) matches.push({ item, ...match });
  }
  matches.sort((a, b) => b.score - a.score);
  return matches.slice(0, limit);
}
