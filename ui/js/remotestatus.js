/**
 * @file Pure logic behind the "Linked vocabularies" panel: what to say about each remote
 * JSON-LD context or JSON Schema a document links, and which action to offer.
 *
 * Nothing here touches the DOM or the host, so it is unit tested with `node --test`.
 */

/**
 * @typedef {object} RemoteUse One linked vocabulary, as the host's analysis reports it.
 * @property {string} url The URL, without fragment.
 * @property {'vault'|'cached'|'bundled'|'missing'} source Where the local copy came from.
 * @property {string|null} [path] Vault path of a vault or cached copy.
 * @property {string|null} [downloadedAt] When the cached copy was downloaded (RFC 3339).
 */

/**
 * @typedef {object} RemoteCheck The latest online check of one URL.
 * @property {'checking'|'current'|'outdated'|'absent'|'failed'} status The outcome.
 * @property {number} [size] Size of the online version, for `outdated` and `absent`.
 * @property {string} [message] What went wrong, for `failed`.
 * @property {boolean} [connection] `true` when the server could not be reached, for `failed`.
 */

/**
 * @typedef {object} RemoteRow What the panel shows for one linked vocabulary.
 * @property {'ok'|'warning'|'error'|'off'|'pending'} tone The row's state.
 * @property {string} text Short status.
 * @property {string} detail One or two sentences of explanation.
 * @property {'download'|'update'|'check'|null} action The button to offer, if any.
 */

/**
 * Describes the local copy in words.
 *
 * @param {RemoteUse} use The linked vocabulary.
 * @returns {string} Such as "the local copy from 2026-12-14" or "the built-in copy".
 */
export function localCopyText(use) {
  if (use.source === 'cached') return use.downloadedAt ? `the local copy from ${use.downloadedAt.slice(0, 10)}` : 'the local copy';
  if (use.source === 'bundled') return 'the copy built into JSON Glass';
  if (use.source === 'vault') return use.path ? `the vault file ${use.path}` : 'a vault file';
  return '';
}

/**
 * Decides what the panel says about one linked vocabulary.
 *
 * @param {RemoteUse} use The linked vocabulary.
 * @param {RemoteCheck|undefined} check The latest online check, if any.
 * @param {boolean} checkingEnabled `true` when online checks are turned on.
 * @returns {RemoteRow} The row to show.
 */
export function describeRemote(use, check, checkingEnabled) {
  const local = localCopyText(use);
  const hasLocal = use.source !== 'missing';
  if (use.source === 'vault') {
    return { tone: 'ok', text: 'Uses a vault file', detail: `Validated with ${local}, chosen in vault settings. Not checked online.`, action: null };
  }
  if (!check) {
    if (!hasLocal) {
      const why = checkingEnabled ? 'Not checked online yet.' : 'Online checks are off.';
      return { tone: 'warning', text: 'No local copy', detail: `${why} Checks that need it are skipped.`, action: 'check' };
    }
    const why = checkingEnabled ? 'Not checked online yet.' : 'Online checks are off.';
    return { tone: 'off', text: 'Using local copy', detail: `Validated with ${local}. ${why}`, action: 'check' };
  }
  switch (check.status) {
    case 'checking':
      return { tone: 'pending', text: 'Checking online…', detail: hasLocal ? `Validated with ${local} meanwhile.` : '', action: null };
    case 'current':
      return { tone: 'ok', text: 'Up to date', detail: `Validated with ${local}, which matches the online version.`, action: null };
    case 'outdated':
      return {
        tone: 'warning',
        text: 'Update available',
        detail: `A newer version is online. Validated with ${local} until you download it.`,
        action: 'update',
      };
    case 'absent':
      return {
        tone: 'warning',
        text: 'Not downloaded yet',
        detail: 'The online version can be saved in the vault. Checks that need it are skipped until then.',
        action: 'download',
      };
    case 'failed':
      return failedRow(use, check, local, hasLocal);
    default:
      return { tone: 'off', text: 'Unknown state', detail: '', action: 'check' };
  }
}

/**
 * Describes a failed check, saying whether validation still has a local copy.
 *
 * @param {RemoteUse} use The linked vocabulary.
 * @param {RemoteCheck} check The failed check.
 * @param {string} local The local copy in words.
 * @param {boolean} hasLocal `true` when there is a local copy.
 * @returns {RemoteRow} The row to show.
 */
function failedRow(use, check, local, hasLocal) {
  const text = check.connection ? 'Connection error' : 'Check failed';
  const reason = capitalise(check.message ?? 'unknown error');
  const fallback = hasLocal ? `Validating with ${local}.` : 'There is no local copy, so checks that need it are skipped.';
  return { tone: hasLocal ? 'warning' : 'error', text, detail: `${reason}. ${fallback}`, action: 'check' };
}

/**
 * Upper-cases the first letter.
 *
 * @param {string} text The text.
 * @returns {string} The text with a capital first letter.
 */
function capitalise(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Lists the URLs of a document's linked vocabularies that should be checked online now.
 *
 * @param {RemoteUse[]} uses The document's linked vocabularies.
 * @param {(url: string) => boolean} alreadyChecked Tells whether a URL was checked this session.
 * @param {boolean} force `true` to re-check every URL (the person asked).
 * @returns {string[]} The URLs to check.
 */
export function urlsToCheck(uses, alreadyChecked, force) {
  return uses.filter((use) => use.source !== 'vault' && (force || !alreadyChecked(use.url))).map((use) => use.url);
}

/**
 * The latest check per URL in one vault. An answer is recorded only while the check that asked
 * for it is still the latest one, so late answers never show up in another vault.
 */
export class CheckLog {
  /** @type {Map<string, RemoteCheck>} */
  #checks = new Map();

  /**
   * Returns the latest check of a URL.
   *
   * @param {string} url The vocabulary's URL.
   * @returns {RemoteCheck|undefined} The check, if there is one.
   */
  get(url) {
    return this.#checks.get(url);
  }

  /**
   * Records that a check of a URL started.
   *
   * @param {string} url The vocabulary's URL.
   * @returns {(outcome: RemoteCheck) => boolean} Records the outcome; returns `false` and does
   *   nothing when the log was cleared or the URL was recorded again meanwhile.
   */
  begin(url) {
    const started = { status: 'checking' };
    this.#checks.set(url, started);
    return (outcome) => this.replace(url, started, outcome);
  }

  /**
   * Replaces a URL's check, unless it is no longer the one the caller saw.
   *
   * @param {string} url The vocabulary's URL.
   * @param {RemoteCheck|undefined} seen The check the caller saw.
   * @param {RemoteCheck} next The new check.
   * @returns {boolean} `true` when it was replaced.
   */
  replace(url, seen, next) {
    if (!seen || this.#checks.get(url) !== seen) return false;
    this.#checks.set(url, next);
    return true;
  }

  /**
   * Forgets every check, when another vault opens.
   *
   * @returns {void}
   */
  clear() {
    this.#checks.clear();
  }
}

/** Labels of the actions {@link describeRemote} offers. */
export const ACTION_LABELS = Object.freeze({ download: 'Download', update: 'Download update', check: 'Check now' });
