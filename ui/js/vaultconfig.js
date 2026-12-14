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
 * @property {string} patterns File patterns, separated by commas or new lines.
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
    schemas: (config.schemas ?? []).map((rule) => ({ patterns: rule.fileMatch.join(', '), schema: rule.schema })),
    contexts: Object.entries(config.contexts ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([url, path]) => ({ url, path })),
  };
}

/**
 * Splits a patterns field into its patterns.
 *
 * @param {string} text Patterns separated by commas or new lines.
 * @returns {string[]} The trimmed, non-empty patterns.
 */
export function splitPatterns(text) {
  return text
    .split(/[,\n]/)
    .map((pattern) => pattern.trim())
    .filter(Boolean);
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
 * Returns new settings with `url` mapped to `path`, replacing an earlier mapping of `url`.
 *
 * @param {VaultConfig} config The current settings.
 * @param {string} url The remote URL.
 * @param {string} path Vault path of the local copy.
 * @returns {VaultConfig} The changed settings; `config` is left as it was.
 */
export function withContextMapping(config, url, path) {
  return { schemas: config.schemas ?? [], contexts: { ...(config.contexts ?? {}), [url]: path } };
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
