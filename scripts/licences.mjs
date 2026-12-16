// Writes LICENSES/rust-dependencies.txt: the licence texts of every Rust crate that ships in the
// installers. Run it with `npm run licences` after changing Cargo.lock and commit the result.
// With --check it writes nothing and fails when the file is out of date (the quality gate).
//
// The list is the union over all release targets, so one file is right for every installer.
// Build-time and test-only crates are left out. Crates are read from cargo's local registry
// copy; cargo downloads those it does not have yet.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = join(ROOT, 'LICENSES/rust-dependencies.txt');

/** The targets the installers are built for (see README.md). */
const TARGETS = ['x86_64-unknown-linux-gnu', 'x86_64-pc-windows-msvc', 'x86_64-pc-windows-gnu', 'x86_64-apple-darwin', 'aarch64-apple-darwin'];

/** File names that hold a licence or notice. */
const LICENCE_FILE = /^(licen[sc]e|copying|copyright|notice|unlicense)/i;

const RULE = '='.repeat(80);

/** The standard MIT text, for crates that name the licence but ship no file. */
const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or
substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

/** The standard three-clause BSD text, for the same case. */
const BSD_3_CLAUSE = `Redistribution and use in source and binary forms, with or without modification, are permitted
provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions
   and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice, this list of
   conditions and the following disclaimer in the documentation and/or other materials provided
   with the distribution.

3. Neither the name of the copyright holder nor the names of its contributors may be used to
   endorse or promote products derived from this software without specific prior written
   permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR
IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR
CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER
IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT
OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`;

/**
 * Lists the third-party crates linked into the application on any release target.
 *
 * @returns {object[]} Cargo packages, sorted by name and version.
 */
function shippedPackages() {
  const filters = TARGETS.flatMap((target) => ['--filter-platform', target]);
  const output = execFileSync('cargo', ['metadata', '--format-version', '1', '--locked', ...filters], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const metadata = JSON.parse(output);
  const packages = new Map(metadata.packages.map((entry) => [entry.id, entry]));
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const seen = new Set();
  const queue = metadata.packages.filter((entry) => entry.name === 'json-glass').map((entry) => entry.id);
  while (queue.length > 0) {
    const id = queue.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const linked = nodes.get(id).deps.filter((dep) => dep.dep_kinds.some((kind) => kind.kind === null));
    queue.push(...linked.map((dep) => dep.pkg));
  }
  const compare = (a, b) => (a < b ? -1 : Number(a > b));
  return [...seen]
    .map((id) => packages.get(id))
    .filter((entry) => entry.source !== null)
    .sort((a, b) => compare(a.name, b.name) || compare(a.version, b.version));
}

/**
 * Reads the licence files to reproduce for a crate. When the crate offers MIT as a choice and has
 * a separate MIT file, that file and any notice are enough; otherwise every file is kept.
 *
 * @param {object} entry A cargo package.
 * @returns {string[]} The texts, empty when the crate ships none.
 */
function licenceTexts(entry) {
  const folder = dirname(entry.manifest_path);
  const files = readdirSync(folder)
    .filter((name) => LICENCE_FILE.test(name) && statSync(join(folder, name)).isFile())
    .sort();
  const mitIsAChoice = !/\bAND\b/i.test(entry.license ?? '') && /\bMIT\b(?!-)/.test(entry.license ?? '');
  const mitFile = files.find((name) => /^licen[sc]e[-_.]mit\b/i.test(name));
  const kept = mitIsAChoice && mitFile ? files.filter((name) => name === mitFile || /^(notice|copyright)/i.test(name)) : files;
  return kept.map((name) => tidy(readFileSync(join(folder, name), 'utf8'))).filter(Boolean);
}

/**
 * Normalises line endings and outer blank lines, so equal texts compare equal.
 *
 * @param {string} text A licence text.
 * @returns {string} The tidied text.
 */
function tidy(text) {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f]+$/gm, '')
    .replace(/^\n+|\n+$/g, '');
}

/**
 * Returns the standard text for a crate that ships no licence file.
 *
 * @param {object} entry A cargo package.
 * @param {string|undefined} mpl The MPL 2.0 text, taken from a crate that ships it.
 * @returns {string} The text, with the crate's authors as copyright holders.
 * @throws {Error} When the licence has no standard text here; add one rather than skip the crate.
 */
function standardText(entry, mpl) {
  const authors = entry.authors.map((author) => author.replace(/\s*<[^>]*>/, '')).join(', ');
  const copyright = `Copyright (c) ${authors || `the ${entry.name} authors`}`;
  const licence = entry.license ?? '';
  if (/\bMIT\b(?!-)/.test(licence) && !/\bAND\b/i.test(licence)) return `${copyright}\n\n${MIT}`;
  if (licence === 'BSD-3-Clause') return `${copyright}\n\n${BSD_3_CLAUSE}`;
  if (licence === 'MPL-2.0' && mpl) return mpl;
  throw new Error(`${entry.name} ${entry.version} ("${licence}") ships no licence file and has no standard text here.`);
}

/**
 * Builds the whole file. Crates with the same text are listed together above it.
 *
 * @returns {string} The file's contents.
 */
function build() {
  const packages = shippedPackages();
  const texts = new Map(packages.map((entry) => [entry, licenceTexts(entry)]));
  const mpl = packages.filter((entry) => entry.license === 'MPL-2.0').flatMap((entry) => texts.get(entry))[0];
  const groups = new Map();
  const add = (text, line) => groups.set(text, [...(groups.get(text) ?? []), line]);
  for (const entry of packages) {
    const line = `${entry.name} ${entry.version} (${entry.license ?? 'see text'}) https://crates.io/crates/${entry.name}/${entry.version}`;
    const found = texts.get(entry);
    for (const text of new Set(found.length > 0 ? found : [standardText(entry, mpl)])) add(text, line);
  }
  add(`Copyright (c) The Rust Project Contributors\n\n${MIT}`, 'Rust standard library (MIT OR Apache-2.0) https://github.com/rust-lang/rust');
  const intro = [
    'Licences of the Rust code in JSON Glass',
    '',
    'JSON Glass includes the crates listed below, unmodified. Each licence text follows the crates it',
    'applies to. The source code of every crate, including those under the Mozilla Public License 2.0,',
    'is available at the address beside its name.',
    '',
    'Generated by scripts/licences.mjs; do not edit.',
  ].join('\n');
  const sections = [...groups].map(([text, lines]) => `${RULE}\n${lines.join('\n')}\n${RULE}\n\n${text}`);
  return `${[intro, ...sections].join('\n\n')}\n`;
}

const contents = build();
if (process.argv.includes('--check')) {
  if (!existsSync(OUTPUT) || readFileSync(OUTPUT, 'utf8') !== contents) {
    console.error('LICENSES/rust-dependencies.txt is out of date. Run npm run licences and commit the result.');
    process.exit(1);
  }
  console.log('LICENSES/rust-dependencies.txt is up to date.');
} else {
  writeFileSync(OUTPUT, contents);
  console.log(`Wrote LICENSES/rust-dependencies.txt (${Math.round(contents.length / 1024)} KB).`);
}
