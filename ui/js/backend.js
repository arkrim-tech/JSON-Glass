/**
 * @file The only module that talks to the desktop host.
 *
 * Every call below invokes one command of the Rust host (`src-tauri/src/commands.rs`).
 * The UI never touches the file system or the network itself.
 */

/**
 * Returns the Tauri bridge the host injects into the page.
 *
 * @returns {{core: {invoke: Function}, event: {listen: Function}}|undefined} The bridge, or
 *   `undefined` when the page was opened outside the desktop app.
 */
function bridge() {
  return window.__TAURI__;
}

/**
 * Tells whether the page runs inside the desktop app.
 *
 * @returns {boolean} `true` when host commands are available.
 */
export function hostAvailable() {
  return Boolean(bridge()?.core?.invoke);
}

/**
 * Invokes a host command.
 *
 * @param {string} command The command name.
 * @param {Record<string, unknown>} [args] The command's arguments.
 * @returns {Promise<any>} The command's result; rejects with the host's error (a message
 *   string, or a problem object for `format_text`).
 */
export function invoke(command, args) {
  return bridge().core.invoke(command, args);
}

/**
 * Subscribes to a host event.
 *
 * @param {string} event The event name.
 * @param {(payload: unknown) => void} handler Called with each event's payload.
 * @returns {Promise<() => void>} Resolves to a function that removes the subscription.
 */
export function listen(event, handler) {
  return bridge().event.listen(event, (message) => handler(message.payload));
}

/** Host commands, one function per command, named for what they do on disk. */
export const host = {
  pickVault: () => invoke('pick_vault'),
  openRecent: (path) => invoke('open_recent', { path }),
  recentVaults: () => invoke('recent_vaults'),
  startupVault: () => invoke('startup_vault'),
  listVault: () => invoke('list_vault'),
  readFile: (path) => invoke('read_file', { path }),
  writeFile: (path, text) => invoke('write_file', { path, text }),
  createFile: (path, text) => invoke('create_file', { path, text }),
  createDir: (path) => invoke('create_dir', { path }),
  renameEntry: (from, to) => invoke('rename_entry', { from, to }),
  deleteEntry: (path) => invoke('delete_entry', { path }),
  searchVault: (query) => invoke('search_vault', { query }),
  analyze: (path, text) => invoke('analyze', { path, text }),
  closeDocument: (path) => invoke('close_document', { path }),
  formatText: (text, style) => invoke('format_text', { text, style }),
  vaultConfig: () => invoke('vault_config'),
  associateSchema: (path, schema) => invoke('associate_schema', { path, schema }),
  saveConfig: (config) => invoke('save_config', { config }),
  checkRemote: (url) => invoke('check_remote', { url }),
  saveRemote: (url) => invoke('save_remote', { url }),
  reloadConfig: () => invoke('reload_config'),
  setDirty: (dirty) => invoke('set_dirty', { dirty }),
  closeWindow: () => invoke('close_window'),
  appVersion: () => invoke('app_version'),
  licences: () => invoke('licences'),
};
