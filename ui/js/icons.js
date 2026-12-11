/**
 * @file The application's icon set: simple 24x24 stroke icons drawn for JSON Glass.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Path data per icon name. Each entry is one or more SVG path `d` strings. */
const PATHS = {
  files: ['M4 6a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z'],
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M20 20l-4-4'],
  command: ['M5 8l4 4-4 4', 'M12 16h7'],
  settings: ['M4 7h10', 'M18 7h2', 'M4 17h2', 'M10 17h10', 'M16 5v4', 'M8 15v4'],
  vault: ['M4 5h16v14H4z', 'M12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4z', 'M12 8v2', 'M12 14v2'],
  file: ['M7 3h7l4 4v14H7z', 'M14 3v4h4'],
  newFile: ['M7 3h7l4 4v14H7z', 'M14 3v4h4', 'M12 11v6', 'M9 14h6'],
  newFolder: ['M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'M12 10v6', 'M9 13h6'],
  refresh: ['M20 11a8 8 0 0 0-14-4L4 9', 'M4 4v5h5', 'M4 13a8 8 0 0 0 14 4l2-2', 'M20 20v-5h-5'],
  collapse: ['M7 9l5-5 5 5', 'M7 15l5 5 5-5'],
  chevron: ['M9 6l6 6-6 6'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
  plus: ['M12 5v14', 'M5 12h14'],
  code: ['M8 7l-5 5 5 5', 'M16 7l5 5-5 5'],
  tree: ['M5 4v13h6', 'M5 9h6', 'M14 7h6v4h-6z', 'M14 15h6v4h-6z'],
  split: ['M4 5h16v14H4z', 'M12 5v14'],
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  sidebarLeft: ['M4 5h16v14H4z', 'M9 5v14'],
  sidebarRight: ['M4 5h16v14H4z', 'M15 5v14'],
  check: ['M5 12l5 5 9-10'],
  error: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M9 9l6 6', 'M15 9l-6 6'],
  warning: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17h.01'],
  info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 11v6', 'M12 8h.01'],
  format: ['M4 6h16', 'M8 10h12', 'M8 14h8', 'M4 18h12'],
  schema: ['M6 4h12v6H6z', 'M4 14h6v6H4z', 'M14 14h6v6h-6z', 'M12 10v2', 'M7 14v-2h10v2'],
  sun: [
    'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
    'M12 2v2',
    'M12 20v2',
    'M2 12h2',
    'M20 12h2',
    'M5 5l1.5 1.5',
    'M17.5 17.5L19 19',
    'M5 19l1.5-1.5',
    'M17.5 6.5L19 5',
  ],
  help: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 1-1 1.7', 'M12 17h.01'],
};

/**
 * Creates an icon element.
 *
 * @param {keyof typeof PATHS} name The icon's name.
 * @param {number} [size] Width and height in CSS pixels.
 * @returns {SVGSVGElement} An inline SVG that inherits the text colour. Decorative: hidden
 *   from assistive technology, so the control that holds it needs its own label.
 */
export function icon(name, size = 18) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  for (const d of PATHS[name] ?? []) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}
