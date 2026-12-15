/**
 * @file Pure logic behind the vault settings editor: turning the vault settings
 * (`.json-glass/config.json`) into editable rows and back, and checking those rows.
 *
 * Nothing here touches the DOM or the host, so it is unit tested with `node --test`.
 */

/**
 * @typedef {object} VaultConfig The vault settings as the host stores them.
 * @property {Array<{fileMatch: string[], schema: string}>} schemas Schema rules; first match wins.
 * @property {Record<string, string>} contexts Remote URL to vault-relative file.
 */

/**
 * @typedef {object} SchemaRow One schema rule being edited.
 * @property {string} patterns File patterns as {@link joinPatterns} writes them.
 * @property {string} schema Vault path of the schema file.
 */

/**
 * @typedef {object} ContextRow One URL mapping being edited.
 * @property {string} url The remote JSON-LD context or schema URL.
 * @property {string} path Vault path of the local copy.
 */

/**
 * @typedef {object} Draft The settings as editable rows.
 * @property {SchemaRow[]} schemas Schema rules, in order.
 * @property {ContextRow[]} contexts URL mappings, sorted by URL.
 */

/**
 * @typedef {object} RowError A problem with one field of one row.
 * @property {'schemas'|'contexts'} section The table the row is in.
 * @property {number} index The row's position in its table.
 * @property {string} field The field at fault (`patterns`, `schema`, `url` or `path`).
 * @property {string} message A sentence the person can act on.
 */

/**
 * Turns vault settings into editable rows.
 *
 * @param {VaultConfig} config The vault settings.
 * @returns {Draft} A deep copy as rows.
 */
export function toDraft(config) {
  return {
    schemas: (config.schemas ?? []).map((rule) => ({ patterns: joinPatterns(rule.fileMatch), schema: rule.schema })),
    contexts: Object.entries(config.contexts ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([url, path]) => ({ url, path })),
  };
}

/**
 * Writes patterns as one editable text, separated by commas.
 *
 * A backslash marks a comma, new line or backslash that belongs to a pattern, and a space at
 * a pattern's start or end, so {@link splitPatterns} gives back exactly the same patterns.
 *
 * @param {string[]} patterns The patterns.
 * @returns {string} The text for the patterns field.
 */
export function joinPatterns(patterns) {
  return patterns.map((pattern) => pattern.replace(/[\\,\n]|^\s|\s$/g, '\\$&')).join(', ');
}

/**
 * Splits a patterns field into its patterns.
 *
 * A backslash before a comma, white space or another backslash makes that character part of
 * the pattern; before anything else it stands for itself.
 *
 * @param {string} text Patterns separated by commas or new lines.
 * @returns {string[]} The trimmed, non-empty patterns.
 */
export function splitPatterns(text) {
  const patterns = [];
  let current = '';
  // Length of `current` up to its last escaped character, which trimming must keep.
  let kept = 0;
  for (const [token] of `${text}\n`.matchAll(/\\[\\,\s]|[^]/g)) {
    if (token === ',' || token === '\n') {
      patterns.push(current.slice(0, kept) + current.slice(kept).trimEnd());
      current = '';
      kept = 0;
    } else if (token.length === 2) {
      current += token[1];
      kept = current.length;
    } else if (current || token.trim()) {
      current += token;
    }
  }
  return patterns.filter(Boolean);
}

/**
 * Turns edited rows back into vault settings. Check them with {@link draftErrors} first.
 *
 * @param {Draft} draft The edited rows.
 * @returns {VaultConfig} The settings to save.
 */
export function fromDraft(draft) {
  const contexts = {};
  for (const row of draft.contexts) contexts[row.url.trim()] = row.path.trim();
  return {
    schemas: draft.schemas.map((row) => ({ fileMatch: splitPatterns(row.patterns), schema: row.schema.trim() })),
    contexts,
  };
}

/**
 * Checks edited rows, field by field.
 *
 * @param {Draft} draft The edited rows.
 * @returns {RowError[]} Every problem found; empty when the rows can be saved.
 */
export function draftErrors(draft) {
  const errors = [];
  draft.schemas.forEach((row, index) => {
    const at = (field, message) => errors.push({ section: 'schemas', index, field, message });
    if (splitPatterns(row.patterns).length === 0) at('patterns', 'Enter at least one file name or pattern.');
    if (!row.schema.trim()) at('schema', 'Choose a schema file.');
  });
  const seen = new Set();
  draft.contexts.forEach((row, index) => {
    const at = (field, message) => errors.push({ section: 'contexts', index, field, message });
    const url = row.url.trim();
    if (!isAbsoluteUrl(url)) at('url', 'Enter an absolute URL, such as https://example.org/context.jsonld.');
    else if (seen.has(url)) at('url', 'This URL is already mapped above.');
    seen.add(url);
    if (!row.path.trim()) at('path', 'Choose a local file.');
  });
  return errors;
}

/**
 * Tells whether a URL is absolute (has a scheme), as context and schema mappings require.
 *
 * @param {string} url The text to check.
 * @returns {boolean} `true` for URLs such as `https://…` or `urn:…://…`.
 */
export function isAbsoluteUrl(url) {
  return /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(url);
}

/**
 * Removes a URL's fragment, which never changes the document it names. The host looks
 * mappings up without it.
 *
 * @param {string} url The URL.
 * @returns {string} The URL up to its `#`.
 */
export function withoutFragment(url) {
  return url.split('#')[0];
}

/**
 * Returns the vault file a remote URL is mapped to, found the way the host finds it: without
 * the fragment first, then exactly as written.
 *
 * @param {VaultConfig} config The vault settings.
 * @param {string} url The remote URL a document refers to.
 * @returns {string|undefined} The vault path, or `undefined` when the URL is not mapped.
 */
export function mappedPath(config, url) {
  return config.contexts?.[withoutFragment(url)] ?? config.contexts?.[url];
}

/**
 * Returns new settings with `url` mapped to `path`, replacing an earlier mapping of `url`.
 * The mapping is stored without the URL's fragment.
 *
 * @param {VaultConfig} config The current settings.
 * @param {string} url The remote URL.
 * @param {string} path Vault path of the local copy.
 * @returns {VaultConfig} The changed settings; `config` is left as it was.
 */
export function withContextMapping(config, url, path) {
  const contexts = { ...(config.contexts ?? {}) };
  delete contexts[url];
  contexts[withoutFragment(url)] = path;
  return { schemas: config.schemas ?? [], contexts };
}

/**
 * Moves an item one place up or down in a list, in place.
 *
 * @template T
 * @param {T[]} list The list.
 * @param {number} index The item's position.
 * @param {-1|1} step `-1` to move up, `1` to move down.
 * @returns {boolean} `true` when the item moved; `false` at either end.
 */
export function moveItem(list, index, step) {
  const target = index + step;
  if (target < 0 || target >= list.length) return false;
  [list[index], list[target]] = [list[target], list[index]];
  return true;
}

/**
 * Lists the vault files a mapping or rule names that the vault listing does not contain.
 *
 * @param {Draft} draft The edited rows.
 * @param {Set<string>} files Vault paths of the files that exist.
 * @returns {Set<string>} The referenced paths that are missing.
 */
export function missingFiles(draft, files) {
  const referenced = [...draft.schemas.map((row) => row.schema), ...draft.contexts.map((row) => row.path)];
  return new Set(referenced.map((path) => path.trim()).filter((path) => path && !files.has(path)));
}
