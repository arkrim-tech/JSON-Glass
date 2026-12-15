/**
 * @file Application preferences, kept in the webview's local storage.
 *
 * Preferences are about the app (theme, font size), not about a vault; vault settings
 * such as schema associations live in the vault's `.json-glass/config.json`.
 */

import { bus } from './state.js';

const STORAGE_KEY = 'json-glass.settings.v1';

/** Default preferences. */
export const DEFAULTS = Object.freeze({
  theme: 'dark',
  fontSize: 14,
  indentKind: 'spaces',
  indentWidth: 2,
  formatOnSave: false,
  autoClose: true,
  defaultMode: 'source',
  checkVocabularies: true,
  leftWidth: 260,
  rightWidth: 300,
  leftOpen: true,
  rightOpen: true,
});

/** The live preferences. Change them with {@link updateSettings}. */
export const settings = { ...DEFAULTS, ...readStoredSettings() };

/**
 * Reads the stored preferences from local storage.
 *
 * @returns {Partial<typeof DEFAULTS>} The stored values, or `{}` when nothing valid is stored.
 */
function readStoredSettings() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    return stored && typeof stored === 'object' ? stored : {};
  } catch (error) {
    console.warn('Stored settings were unreadable; using defaults.', error);
    return {};
  }
}

/**
 * Changes preferences, writes them to local storage and notifies views (`settings` event).
 *
 * @param {Partial<typeof DEFAULTS>} changes The preferences to change.
 * @returns {void}
 */
export function updateSettings(changes) {
  Object.assign(settings, changes);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch (error) {
    console.warn('Settings could not be stored.', error);
  }
  bus.emit('settings', changes);
}

/**
 * Returns the indentation style in the shape the host's formatter expects.
 *
 * @returns {{kind: 'spaces', width: number}|{kind: 'tab'}} The current indent style.
 */
export function indentStyle() {
  return settings.indentKind === 'tab' ? { kind: 'tab' } : { kind: 'spaces', width: settings.indentWidth };
}

/**
 * Returns the text one indentation level inserts.
 *
 * @returns {string} A tab or a run of spaces.
 */
export function indentUnit() {
  return settings.indentKind === 'tab' ? '\t' : ' '.repeat(settings.indentWidth);
}
