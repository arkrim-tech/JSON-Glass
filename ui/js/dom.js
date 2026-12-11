/**
 * @file Small DOM helpers. The UI is plain DOM with no framework.
 */

/**
 * Creates an element.
 *
 * @param {string} tag Tag name, optionally followed by `.class` names, such as `div.panel.open`.
 * @param {Record<string, unknown>} [props] Properties to set. `on*` function values become event
 *   listeners, `dataset` and `style` objects are merged, `aria-*`/`role`/`data-*`/`for` become
 *   attributes, and everything else is assigned as a property. `null`/`undefined`/`false`
 *   attribute values are skipped.
 * @param {...(Node|string|null|undefined|false)} children Children to append; falsy ones are skipped.
 * @returns {HTMLElement} The new element.
 */
export function h(tag, props = {}, ...children) {
  const [name, ...classes] = tag.split('.');
  const element = document.createElement(name);
  if (classes.length) element.className = classes.join(' ');
  for (const [key, value] of Object.entries(props ?? {})) setProp(element, key, value);
  element.append(...children.filter((child) => child !== null && child !== undefined && child !== false));
  return element;
}

/**
 * Applies one property from {@link h} to an element.
 *
 * @param {HTMLElement} element The element to change.
 * @param {string} key Property or attribute name.
 * @param {unknown} value The value to apply.
 * @returns {void}
 */
function setProp(element, key, value) {
  if (key.startsWith('on') && typeof value === 'function') {
    element.addEventListener(key.slice(2).toLowerCase(), value);
  } else if (key === 'dataset' || key === 'style') {
    Object.assign(element[key], value);
  } else if (key.startsWith('aria-') || key.startsWith('data-') || key === 'role' || key === 'for') {
    if (value !== null && value !== undefined && value !== false) element.setAttribute(key, String(value));
  } else {
    element[key] = value;
  }
}

/**
 * Removes every child of `element`, then appends `children`.
 *
 * @param {Element} element The element to refill.
 * @param {...(Node|string)} children The new children.
 * @returns {void}
 */
export function replaceChildren(element, ...children) {
  element.replaceChildren(...children.filter(Boolean));
}

/**
 * Returns a function that runs `fn` once, `delay` ms after its last call.
 *
 * @template {unknown[]} A
 * @param {(...args: A) => void} fn The function to debounce.
 * @param {number} delay Quiet time in milliseconds.
 * @returns {(...args: A) => void} The debounced function.
 */
export function debounce(fn, delay) {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delay);
  };
}

/**
 * Returns the last segment of a `/`-separated path.
 *
 * @param {string} path A vault-relative path.
 * @returns {string} The file or folder name.
 */
export function baseName(path) {
  return path.slice(path.lastIndexOf('/') + 1);
}

/**
 * Returns the folder part of a `/`-separated path.
 *
 * @param {string} path A vault-relative path.
 * @returns {string} The parent folder, or `''` at the vault root.
 */
export function dirName(path) {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

/**
 * Formats a byte count for people.
 *
 * @param {number} bytes A size in bytes.
 * @returns {string} For example `512 B`, `1.4 KB` or `3.2 MB`.
 */
export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
