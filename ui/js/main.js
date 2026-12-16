/**
 * @file Application entry point: builds the window layout and connects the views.
 */

import { host, hostAvailable, listen } from './backend.js';
import { availableCommands, chooseLocalCopyFor, chooseSchemaFor, installShortcuts, openCommandPalette, quickSwitch, registerCommands } from './commands.js';
import { h } from './dom.js';
import { icon } from './icons.js';
import { installRemoteChecks } from './remote.js';
import { settings, updateSettings } from './settings.js';
import { bus, state } from './state.js';
import { associateSchema, createFileIn, pickVault, refreshEntries, reloadConfigOnSave, showVault } from './vault.js';
import { createDocView } from './views/docview.js';
import { createExplorer } from './views/explorer.js';
import { createRightBar } from './views/rightbar.js';
import { createSearchPanel } from './views/search.js';
import { openAbout, openLicences, openSettings } from './views/settingsview.js';
import { openVaultSettings } from './views/vaultsettings.js';
import { createStatusBar } from './views/statusbar.js';
import { createTabBar } from './views/tabs.js';
import { createEmptyState, createWelcome } from './views/welcome.js';
import { openMenu } from './widgets/menu.js';
import { openModal } from './widgets/modal.js';
import { notifyError } from './widgets/toast.js';
import { applyPreferencesToEditors, saveAll } from './workspace.js';

/**
 * Builds a ribbon button.
 *
 * @param {string} iconName Icon to show.
 * @param {string} label Accessible name and tooltip.
 * @param {() => void} run What the button does.
 * @returns {HTMLElement} The button.
 */
function ribbonButton(iconName, label, run) {
  return h('button.ribbon-button', { type: 'button', title: label, 'aria-label': label, onclick: run }, icon(iconName, 20));
}

/**
 * Applies theme and sidebar preferences to the document element.
 *
 * @param {HTMLElement} app The application root.
 * @returns {void}
 */
function applyLayout(app) {
  document.documentElement.dataset.theme = settings.theme;
  app.style.setProperty('--left-width', `${settings.leftOpen ? settings.leftWidth : 0}px`);
  app.style.setProperty('--right-width', `${settings.rightOpen ? settings.rightWidth : 0}px`);
  app.classList.toggle('left-closed', !settings.leftOpen);
  app.classList.toggle('right-closed', !settings.rightOpen);
}

/**
 * Makes a sidebar resizable by dragging its edge.
 *
 * @param {HTMLElement} handle The drag handle.
 * @param {'leftWidth'|'rightWidth'} key The preference that stores the width.
 * @param {1|-1} direction `1` when dragging right widens the sidebar, `-1` when it narrows it.
 * @returns {void}
 */
function makeResizable(handle, key, direction) {
  handle.addEventListener('mousedown', (down) => {
    down.preventDefault();
    const startX = down.clientX;
    const startWidth = settings[key];
    const move = (event) => updateSettings({ [key]: Math.min(600, Math.max(160, startWidth + direction * (event.clientX - startX))) });
    const stop = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', stop);
      document.body.classList.remove('resizing');
    };
    document.body.classList.add('resizing');
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', stop);
  });
}

/**
 * Builds the "more actions" menu of the document header.
 *
 * @param {MouseEvent} event The click that opens the menu.
 * @returns {void}
 */
function openDocMenu(event) {
  const rect = event.currentTarget.getBoundingClientRect();
  const wanted = ['file.save', 'format.pretty', 'format.minify', 'format.sort', 'schema.choose', 'edit.copyPointer', 'file.reload', 'file.close'];
  const commands = availableCommands();
  const items = wanted
    .map((id) => commands.find((command) => command.id === id))
    .filter(Boolean)
    .map((command) => ({ label: command.title, run: command.run }));
  openMenu(rect.right - 240, rect.bottom + 4, items);
}

/**
 * Asks what to do with unsaved changes when the window is closing, then closes it.
 *
 * @returns {Promise<void>} Resolves when the window was closed or the person cancelled.
 */
async function handleCloseRequest() {
  const choice = await openModal({
    title: 'Unsaved changes',
    body: 'Some files have unsaved changes. Save them before closing JSON Glass?',
    buttons: [
      { label: 'Cancel', value: 'cancel' },
      { label: "Don't save", value: 'discard', danger: true },
      { label: 'Save all', value: 'save', primary: true },
    ],
  });
  if (choice === null || choice === 'cancel') return;
  if (choice === 'save' && !(await saveAll())) return;
  await host.closeWindow();
}

/**
 * Builds the whole window.
 *
 * @returns {HTMLElement} The application root element.
 */
function buildApp() {
  const search = createSearchPanel();
  const explorer = createExplorer();
  const showPanel = (name) => {
    if (!settings.leftOpen) updateSettings({ leftOpen: true });
    explorer.classList.toggle('hidden', name !== 'files');
    search.element.classList.toggle('hidden', name !== 'search');
    if (name === 'search') search.focus();
  };
  registerCommands([
    { id: 'palette.open', title: 'Open command palette', keys: 'Mod+P', run: openCommandPalette },
    { id: 'search.vault', title: 'Search in vault', keys: 'Mod+Shift+F', needsVault: true, run: () => showPanel('search') },
    { id: 'view.files', title: 'Show file explorer', needsVault: true, run: () => showPanel('files') },
    { id: 'view.toggleLeft', title: 'Toggle left sidebar', keys: 'Mod+B', run: () => updateSettings({ leftOpen: !settings.leftOpen }) },
    { id: 'view.toggleRight', title: 'Toggle right sidebar', keys: 'Mod+Shift+B', run: () => updateSettings({ rightOpen: !settings.rightOpen }) },
    { id: 'app.settings', title: 'Open settings', keys: 'Mod+,', run: openSettings },
    { id: 'app.about', title: 'About JSON Glass', run: openAbout },
    { id: 'app.licences', title: 'Show licences', run: openLicences },
  ]);
  const ribbon = h(
    'nav.ribbon',
    { 'aria-label': 'Main' },
    ribbonButton('files', 'Files', () => showPanel('files')),
    ribbonButton('search', 'Search in vault', () => showPanel('search')),
    ribbonButton('command', 'Command palette', openCommandPalette),
    h('div.ribbon-spacer'),
    ribbonButton('vault', 'Open another vault', pickVault),
    ribbonButton('help', 'About', openAbout),
    ribbonButton('settings', 'Settings', openSettings),
  );
  const emptyState = createEmptyState([
    { label: 'Create new file', keys: 'Mod+N', run: () => createFileIn() },
    { label: 'Go to file', keys: 'Mod+O', run: quickSwitch },
    { label: 'Open command palette', keys: 'Mod+P', run: openCommandPalette },
  ]);
  const leftHandle = h('div.resize-handle.left');
  const rightHandle = h('div.resize-handle.right');
  makeResizable(leftHandle, 'leftWidth', 1);
  makeResizable(rightHandle, 'rightWidth', -1);
  const rightBar = createRightBar({
    chooseSchema: () => state.active && chooseSchemaFor(state.active),
    removeSchema: () => state.active && associateSchema(state.active.path, null),
    chooseLocalCopy: chooseLocalCopyFor,
    openVaultSettings,
  });
  const center = h('div.center', {}, createTabBar(quickSwitch), createDocView(openDocMenu, emptyState));
  const statusBar = createStatusBar(() => (updateSettings({ rightOpen: true }), bus.emit('show-problems')));
  return h(
    'div.app',
    {},
    ribbon,
    h('aside.sidebar.left', { 'aria-label': 'Sidebar' }, explorer, search.element),
    leftHandle,
    center,
    rightHandle,
    rightBar,
    statusBar,
  );
}

/**
 * Starts the application.
 *
 * @returns {Promise<void>} Resolves when the first screen is shown.
 */
async function start() {
  const root = document.getElementById('root');
  if (!hostAvailable()) {
    root.replaceChildren(
      h(
        'div.welcome',
        {},
        h(
          'div.welcome-card',
          {},
          h('h1', {}, 'JSON Glass'),
          h('p', {}, 'This page is the user interface of the JSON Glass desktop application and only works inside it.'),
        ),
      ),
    );
    return;
  }
  const app = buildApp();
  const welcome = createWelcome();
  root.replaceChildren(app, welcome.element);
  const showScreen = () => {
    app.hidden = !state.vault;
    welcome.element.hidden = Boolean(state.vault);
  };
  applyLayout(app);
  bus.on('settings', () => {
    applyLayout(app);
    applyPreferencesToEditors();
  });
  bus.on('vault', showScreen);
  showScreen();
  installShortcuts();
  reloadConfigOnSave();
  installRemoteChecks();
  window.addEventListener('focus', () => state.vault && refreshEntries());
  await listen('close-requested', handleCloseRequest);
  try {
    const info = await host.startupVault();
    if (info) await showVault(info);
  } catch (error) {
    notifyError('Opening the vault', error);
  }
  await welcome.refresh();
  document.body.dataset.ready = 'true';
}

start().catch((error) => notifyError('Starting JSON Glass', error));
