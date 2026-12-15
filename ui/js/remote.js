/**
 * @file Linked vocabularies: checking the remote JSON-LD contexts and JSON Schemas that open
 * documents name, and downloading newer versions into the vault's cache.
 *
 * Checks run in the host, once per URL per session, when the "Check linked vocabularies
 * online" setting is on, or whenever the person asks. Downloads only happen on request.
 *
 * Events emitted on the bus:
 * - `remote` a check started or finished, or a copy was saved
 */

import { host } from './backend.js';
import { settings } from './settings.js';
import { bus, state } from './state.js';
import { urlsToCheck } from './remotestatus.js';
import { notify, notifyError } from './widgets/toast.js';
import { reanalyseAll } from './workspace.js';

/** Latest check per URL in this session. @type {Map<string, import('./remotestatus.js').RemoteCheck>} */
const checks = new Map();

/**
 * Returns the latest check of `url` in this session, if any.
 *
 * @param {string} url The vocabulary's URL.
 * @returns {import('./remotestatus.js').RemoteCheck|undefined} The check.
 */
export function remoteCheck(url) {
  return checks.get(url);
}

/**
 * Checks a document's linked vocabularies online.
 *
 * @param {import('./state.js').Doc} doc The document.
 * @param {{force?: boolean}} [options] `force` re-checks every URL, even with checks turned off.
 * @returns {Promise<void>} Resolves when every started check has finished.
 */
export async function checkLinked(doc, { force = false } = {}) {
  if (!force && !settings.checkVocabularies) return;
  const urls = urlsToCheck(doc?.analysis?.remote ?? [], (url) => checks.has(url), force);
  await Promise.all(urls.map(checkUrl));
}

/**
 * Checks one URL now and records the outcome, whatever the setting (the person asked).
 *
 * @param {string} url The vocabulary's URL.
 * @returns {Promise<void>} Resolves when the host answered.
 */
export async function checkUrl(url) {
  checks.set(url, { status: 'checking' });
  bus.emit('remote');
  try {
    checks.set(url, await host.checkRemote(url));
  } catch (error) {
    checks.set(url, { status: 'failed', message: String(error?.message ?? error), connection: false });
  }
  bus.emit('remote');
}

/**
 * Saves the online version a check found into the vault's cache and re-validates.
 *
 * @param {string} url The vocabulary's URL.
 * @returns {Promise<void>} Resolves when the copy is saved and documents re-validated.
 */
export async function downloadRemote(url) {
  try {
    const entry = await host.saveRemote(url);
    checks.set(url, { status: 'current' });
    notify(`Saved ${url} in the vault (${entry.path}).`, 'success');
    reanalyseAll();
  } catch (error) {
    notifyError(`Saving ${url}`, error);
  }
  bus.emit('remote');
}

/**
 * Starts checking after each analysis, forgets checks when another vault opens, and checks
 * the active document when online checks are turned on.
 *
 * @returns {void}
 */
export function installRemoteChecks() {
  bus.on('analysis', (doc) => checkLinked(doc));
  bus.on('vault', () => checks.clear());
  bus.on('settings', (changes) => changes.checkVocabularies === true && state.active && checkLinked(state.active));
}
