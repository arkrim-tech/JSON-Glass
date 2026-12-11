/**
 * @file A minimal W3C WebDriver client and tauri-driver launcher for the end-to-end tests.
 *
 * The tests drive the real desktop binary through `tauri-driver`, which bridges to the
 * platform's native WebDriver server (WebKitWebDriver on Linux, msedgedriver on Windows).
 * Only the handful of protocol calls the tests need are implemented, so the suite needs
 * no WebDriver dependency.
 */

import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';

const DRIVER_URL = 'http://127.0.0.1:4444';
/** Poll attempts and delay while waiting for a server or a condition. */
const POLL_ATTEMPTS = 100;
const POLL_DELAY_MS = 100;

/**
 * Waits `ms` milliseconds.
 *
 * @param {number} ms How long to wait.
 * @returns {Promise<void>} Resolves after the delay.
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sends one WebDriver command.
 *
 * @param {string} method HTTP method.
 * @param {string} path Path below the driver URL.
 * @param {unknown} [body] JSON body.
 * @returns {Promise<any>} The command's `value`; throws with the driver's message on error.
 */
async function send(method, path, body) {
  const response = await fetch(`${DRIVER_URL}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json();
  if (!response.ok || payload.value?.error) {
    throw new Error(`WebDriver ${method} ${path} failed: ${payload.value?.message ?? response.status}`);
  }
  return payload.value;
}

/**
 * Starts `tauri-driver` and waits until it accepts connections.
 *
 * @returns {Promise<import('node:child_process').ChildProcess>} The driver process; the caller must kill it.
 */
export async function startDriver() {
  const driver = spawn('tauri-driver', [], { stdio: ['ignore', 'inherit', 'inherit'] });
  driver.on('error', (error) => console.error('tauri-driver could not start:', error.message));
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    try {
      await fetch(`${DRIVER_URL}/status`);
      return driver;
    } catch {
      // Not listening yet; retry until the attempt cap.
      await sleep(POLL_DELAY_MS);
    }
  }
  driver.kill();
  throw new Error('tauri-driver did not start listening on port 4444. Is it installed (cargo install tauri-driver)?');
}

/** WebDriver codes for the special keys the tests press. */
export const KEYS = { ctrl: '\uE009', shift: '\uE008', alt: '\uE00A', enter: '\uE007', escape: '\uE00C', backspace: '\uE003' };

/** A WebDriver session bound to one running application window. */
export class Session {
  /** @param {string} id The session id the driver assigned. */
  constructor(id) {
    this.id = id;
  }

  /**
   * Launches the application and opens a session on its window.
   *
   * @param {string} application Path of the application binary.
   * @param {string[]} args Command-line arguments for the application.
   * @returns {Promise<Session>} The new session.
   */
  static async open(application, args) {
    const value = await send('POST', '/session', {
      capabilities: { alwaysMatch: { 'tauri:options': { application, args } } },
    });
    return new Session(value.sessionId);
  }

  /**
   * Runs a script in the page.
   *
   * @param {string} script The function body; use `arguments` for `args` and `return` for the result.
   * @param {unknown[]} [args] JSON-serialisable arguments.
   * @returns {Promise<any>} The script's return value.
   */
  execute(script, args = []) {
    return send('POST', `/session/${this.id}/execute/sync`, { script, args });
  }

  /**
   * Polls a script until it returns a truthy value.
   *
   * @param {string} description What is being waited for, for the failure message.
   * @param {string} script The function body to poll.
   * @param {unknown[]} [args] Arguments for the script.
   * @returns {Promise<any>} The first truthy value.
   */
  async waitFor(description, script, args = []) {
    for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
      const value = await this.execute(script, args);
      if (value) return value;
      await sleep(POLL_DELAY_MS);
    }
    throw new Error(`Timed out waiting for ${description}`);
  }

  /**
   * Clicks the first element matching a selector, optionally the one containing `text`.
   *
   * @param {string} selector CSS selector.
   * @param {string} [text] Text the element must contain.
   * @returns {Promise<void>} Resolves once the element was found and clicked.
   */
  async click(selector, text = '') {
    await this.waitFor(
      `${selector} "${text}"`,
      `
      const element = [...document.querySelectorAll(arguments[0])].find((el) => el.textContent.includes(arguments[1]));
      if (!element) return false;
      element.click();
      return true;`,
      [selector, text],
    );
  }

  /**
   * Types text into the focused element with real key events.
   *
   * @param {string} text The text to type. WebDriver key codes such as `` (Enter) are allowed.
   * @returns {Promise<void>} Resolves when the keys were sent.
   */
  async type(text) {
    const actions = [...text].flatMap((value) => [
      { type: 'keyDown', value },
      { type: 'keyUp', value },
    ]);
    await send('POST', `/session/${this.id}/actions`, { actions: [{ type: 'key', id: 'keyboard', actions }] });
  }

  /**
   * Presses a key combination, such as Ctrl+Shift+F.
   *
   * @param {...string} keys The keys to hold together, modifiers first. Use {@link KEYS} for special keys.
   * @returns {Promise<void>} Resolves when the keys were pressed and released.
   */
  async chord(...keys) {
    const down = keys.map((value) => ({ type: 'keyDown', value }));
    const up = [...keys].reverse().map((value) => ({ type: 'keyUp', value }));
    await send('POST', `/session/${this.id}/actions`, { actions: [{ type: 'key', id: 'keyboard', actions: [...down, ...up] }] });
  }

  /**
   * Saves a screenshot of the window to a PNG file on disk.
   *
   * @param {string} file Where to write the PNG.
   * @returns {Promise<void>} Resolves when the file is written.
   */
  async screenshotToDisk(file) {
    const base64 = await send('GET', `/session/${this.id}/screenshot`);
    await writeFile(file, Buffer.from(base64, 'base64'));
  }

  /**
   * Closes the application and ends the session.
   *
   * @returns {Promise<void>} Resolves when the session is deleted.
   */
  close() {
    return send('DELETE', `/session/${this.id}`);
  }
}
