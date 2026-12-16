# JSON Glass

A local-first desktop app for working with JSON: a JSON Schema validator, a JSON-LD validator and
a JSON pretty printer and editor in one window. You open a folder as a _vault_ and work on its
files in tabs, with a file explorer, a command palette and a live problems panel.

Built with Rust and [Tauri 2](https://tauri.app/). The user interface is plain JavaScript, HTML
and CSS with no framework, no runtime dependencies and no build step.

![Schema validation in the dark theme](./docs/images/schema-validation.png)

| Split view                                  | Light theme                                   |
| ------------------------------------------- | --------------------------------------------- |
| ![Split view](./docs/images/split-view.png) | ![Light theme](./docs/images/light-theme.png) |

## What it does

- **Edit JSON** with syntax highlighting, bracket pairing, automatic indentation, and source,
  tree and split views. The tree view shows types and sizes, and selecting a node jumps to its
  source.
- **Pretty print** with 2 spaces, 4 spaces or tabs, **minify**, and **sort keys**. Formatting
  keeps number spelling and string escapes exactly as written.
- **Report syntax errors** with the line, the column and a plain-language message, including
  common slips such as trailing commas, single quotes and comments.
- **Validate against JSON Schema** (drafts 4, 6, 7, 2019-09 and 2020-12). Each violation is
  underlined in the source and listed with its JSON Pointer. A schema is found in one of three
  ways:
  1. the file's own `$schema` property points at a schema in the vault or at a known `$id`;
  2. the file is associated with a schema (right-click a schema in the explorer, or run _Choose a schema for this file_);
  3. the file is itself a schema, and is checked against its meta-schema.
- **Validate JSON-LD**: any file with an `@context` is expanded with a JSON-LD 1.1 processor.
  Invalid contexts, invalid keywords and properties that no context defines (usually typos) are
  reported at their position.
- **Check vocabulary terms**: a property, type or identifier in the namespace of a well-known
  vocabulary must be a term that vocabulary defines, so `prov:wasGeneratedby` gets a warning
  with _Did you mean "prov:wasGeneratedBy"?_ (a suggestion appears when a defined term is
  close enough). The bundled term lists cover PROV-O, PREMIS 3 and
  the Library of Congress preservation vocabularies (event type, event outcome, event related
  agent role, cryptographic hash functions), DCMI Metadata Terms and Type Vocabulary, the
  Security Vocabulary, FOAF, Schema.org, SKOS, RDF, RDF Schema and the XML Schema datatypes.
  Term definitions in an inline `@context` are checked the same way.
- **Search the vault**, jump to any file with fuzzy search, and run every action from the
  command palette.
- **Dark and light themes**, adjustable font size and indentation, optional format on save.

## Install

Installers for JSON Glass 0.1.0 are attached to the
[v0.1.0 release](https://github.com/arkrim-tech/JSON-Glass/releases/tag/v0.1.0). Download the one
for your system:

| System                               | File                              | How to install                                             |
| ------------------------------------ | --------------------------------- | ---------------------------------------------------------- |
| macOS (Apple silicon and Intel)      | `JSON.Glass_0.1.0_universal.dmg`  | Open the file and drag JSON Glass to Applications.         |
| Windows 10 or 11, 64-bit             | `JSON.Glass_0.1.0_x64-setup.exe`  | Run the installer.                                         |
| Windows, for managed deployment      | `JSON.Glass_0.1.0_x64_en-US.msi`  | Run the installer, or deploy it with your management tool. |
| Debian, Ubuntu and derivatives       | `JSON.Glass_0.1.0_amd64.deb`      | `sudo apt install ./JSON.Glass_0.1.0_amd64.deb`            |
| Fedora, RHEL, openSUSE               | `JSON.Glass-0.1.0-1.x86_64.rpm`   | `sudo dnf install ./JSON.Glass-0.1.0-1.x86_64.rpm`         |
| Any 64-bit Linux, without installing | `JSON.Glass_0.1.0_amd64.AppImage` | `chmod +x JSON.Glass_0.1.0_amd64.AppImage`, then run it.   |

The installers are not signed yet, so the system warns on first start:

- **macOS:** right-click the app and choose _Open_, or allow it under _System Settings_, then
  _Privacy & Security_.
- **Windows:** in the SmartScreen dialog choose _More info_, then _Run anyway_.

The Linux packages are covered by the end-to-end tests. The macOS and Windows installers are
built by the release workflow and have not been tested on those systems yet; please report
problems. Windows needs the WebView2 runtime, which Windows 11 includes and the installer
fetches when it is missing.

## Privacy and offline use

JSON Glass works fully offline. There is no account and no telemetry. Files are read and written
only inside the vault folder you open.

Validation always uses a local copy of each linked vocabulary (a remote JSON-LD context or
`$schema` URL). JSON Glass looks for it in this order:

1. a vault file mapped to the URL in the vault configuration, or a vault schema whose `$id` is
   the URL;
2. a copy downloaded earlier into `.json-glass/cache` in the vault;
3. one of the contexts bundled with the app: schema.org and the W3ID Security Vocabulary v1
   and v2; see [NOTICE.md](./NOTICE.md).

The Problems panel lists each linked vocabulary under _Linked vocabularies_ with the copy it uses.
Once per session it asks the URL whether a newer version exists. This is the app's only network
traffic. When the server gave the cached copy an ETag or date, the request sends it, so an
unchanged vocabulary is not transferred again. Servers that give neither, and copies bundled with
the app, need the whole document (at most 5 MiB) to compare; it is held in memory only. A check
follows redirects and a JSON-LD `Link` alternate to other public hosts, but never from `https` to
`http` or into your local network. The panel then shows _Up to date_, _Update available_ with
_Download update_, or _Not downloaded yet_ with _Download_. Nothing is saved until you click.
When the server cannot be reached the panel shows _Connection error_ and validation goes on with
the local copy. Vocabularies mapped to a vault file are never checked online.

Turn the checks off under _Settings → Linked vocabularies → Check online for updates_. The command
_Check linked vocabularies online now_ checks again on request.

## Vault configuration

Schema associations and URL mappings live in `.json-glass/config.json` inside the vault, so they
travel with the folder. Manage them in **Vault settings** (command palette: _Vault settings_, or
the _Vault settings…_ button in Settings): add, edit, reorder and remove schema associations,
and map remote URLs to local copies. The dialog checks each row before it saves. _Edit
config.json_ opens the file itself, creating it first if the vault has none; saving it from the
editor applies the change at once. To use a comma inside a file pattern, write `\,`.

```json
{
  "schemas": [{ "fileMatch": ["data/*.json", "people/**/*.json"], "schema": "schemas/person.schema.json" }],
  "contexts": {
    "https://example.org/contexts/v1": "contexts/example-v1.jsonld"
  }
}
```

- `schemas`: the first rule whose `fileMatch` glob matches a file's vault-relative path wins.
  `*` matches within one folder and `**` matches across folders.
- `contexts`: maps a remote context or schema URL to a file in the vault. A document whose
  `@context` (or `$schema`) names a mapped URL is checked against the local copy; nothing is
  compared with what the URL serves.

When a document names a remote context that has no local copy, JSON-LD validation is skipped
with a warning. The Problems panel offers _Download_ (see above), and shows the URL with _Map to a
vault file…_, which saves the mapping in one step. A declared `$schema` URL that is not in the
vault gets the same buttons.

Downloaded copies live in `.json-glass/cache`, with an `index.json` that records each URL's file,
SHA-256, ETag and download time. A copy whose file no longer matches its SHA-256 is ignored.
Delete the folder to clear the cache.

[`examples/sample-vault`](./examples/sample-vault) is a small vault to try: it contains valid and
invalid files for both JSON Schema and JSON-LD.

## Keyboard shortcuts

`Mod` is Ctrl on Linux and Windows and Cmd on macOS.

| Action                           | Shortcut            |
| -------------------------------- | ------------------- |
| Command palette                  | Mod+P               |
| Go to file                       | Mod+O               |
| New file                         | Mod+N               |
| Save / Save all                  | Mod+S / Mod+Shift+S |
| Close tab                        | Mod+W               |
| Format document                  | Shift+Alt+F         |
| Cycle source / split / tree view | Mod+E               |
| Search in vault                  | Mod+Shift+F         |
| Toggle left / right sidebar      | Mod+B / Mod+Shift+B |
| Settings                         | Mod+,               |

## Build from source

### Prerequisites

- [Rust](https://rustup.rs/) through rustup. The toolchain version is pinned in
  [`rust-toolchain.toml`](./rust-toolchain.toml) and installs itself.
- [Node.js](https://nodejs.org/) 22 or later (development tooling only).
- The Tauri 2 system prerequisites for your platform, listed at
  <https://tauri.app/start/prerequisites/>: WebKitGTK 4.1 on Linux, the Xcode command line
  tools on macOS, and the Microsoft C++ Build Tools and WebView2 on Windows.

On Debian or Ubuntu, one script installs everything, including what the end-to-end tests need:

```bash
bash scripts/setup-dev-environment.sh
```

On other systems, install the prerequisites above and then run:

```bash
npm ci
```

### Run and build

Install the development tools once per clone. This step provides the `tauri` command that the
other scripts use:

```bash
npm ci
```

Run the app in development mode:

```bash
npm run dev
```

The first start compiles the Rust side and takes a few minutes; later starts are quick. In the
app, choose _Open folder as vault_ and pick `examples/sample-vault` to try it.

#### If it does not start

| Message                                   | Cause and fix                                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `sh: tauri: command not found`            | The development tools are not installed in this clone. Run `npm ci`, then `npm run dev` again.                     |
| `cargo: command not found` or `rustup`... | Rust is not installed. Install it from <https://rustup.rs/> and open a new terminal.                               |
| A compiler or linker error on macOS       | The Xcode command line tools are missing. Run `xcode-select --install`.                                            |
| A missing `webkit2gtk` or `gtk` package   | The Linux system packages are missing. Run `bash scripts/setup-dev-environment.sh` or see the Tauri prerequisites. |

Build the release binary and the installers for the current platform (written to
`target/release/bundle/`):

```bash
npm run build
```

### Windows installer from Linux

The Windows installer can be cross-built on Debian or Ubuntu. Install the cross toolchain once:

```bash
sudo apt-get install -y nsis mingw-w64 lld llvm
```

```bash
rustup target add x86_64-pc-windows-gnu
```

Then build the installer (written to `target/x86_64-pc-windows-gnu/release/bundle/nsis/`):

```bash
npm run build:windows
```

The installer is unsigned and has not been run on Windows by the test suite. A build made on
Windows itself with `npm run build` also produces an `.msi`.

### macOS

macOS bundles (`.app` and `.dmg`) can only be built on a Mac, because they need Apple's SDK and
tools. The release workflow below builds them on a hosted Mac.

## Releases

[`release.yml`](./.github/workflows/release.yml) builds the installers on GitHub-hosted Linux,
Windows and macOS machines and attaches them to a **draft** release: `.deb`, `.rpm` and AppImage
for Linux, `.exe` and `.msi` for Windows, and a universal `.dmg` for macOS. It runs when a
version tag such as `v0.1.0` is pushed, or by hand from the repository's _Actions_ tab
(_Release_, then _Run workflow_). A manual run takes the version from `package.json`.

Nothing is published automatically. Review the draft under _Releases_ and publish it yourself;
publishing a draft from a manual run creates the tag.

The installers are unsigned, so Windows SmartScreen and macOS Gatekeeper warn on first run.
Signing needs a Windows code-signing certificate and an Apple Developer ID, added as repository
secrets; that is not set up yet. The workflow builds installers only: lint and tests stay local.

## Tests

Run the quick quality gate (formatting, lint, Rust tests and JavaScript unit tests). The
pre-commit hook runs the same gate:

```bash
npm test
```

Run the full gate, which also builds the app and runs the end-to-end tests against the real
binary:

```bash
npm run test:full
```

Run one suite on its own:

```bash
cargo test --workspace
```

```bash
npm run test:unit
```

```bash
npm run test:e2e
```

The end-to-end tests drive the built application through WebDriver (`tauri-driver`) on Linux,
where they start their own virtual display. They have not been run on Windows, and macOS has no
WebDriver for the system web view.

Reports are written to `reports/`: `cargo-test.txt`, `unit.xml` (JUnit) and
`e2e/results.json` with screenshots beside it.

### Vocabulary term lists

The vocabulary term lists in
[`crates/json-glass-core/vocabularies/terms.json`](./crates/json-glass-core/vocabularies/terms.json)
are generated from each vocabulary's published RDF, with two exceptions: the XML Schema
datatypes, which have no RDF and are listed from the specification in the script, and terms that
a bundled context maps into a vocabulary (the legacy security and schema.org terms), which are
added so that documents using those contexts get no warnings. To refresh them (this downloads the
sources):

```sh
npm run vocabularies
```

### Dependency licences

[`LICENSES/rust-dependencies.txt`](./LICENSES/rust-dependencies.txt) holds the licence texts of the
Rust crates in the application. The quality gate fails when it does not match `Cargo.lock`. To
refresh it after a dependency change:

```sh
npm run licences
```

## Project layout

| Path                                                 | Contents                                                                                              |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [`crates/json-glass-core`](./crates/json-glass-core) | Parser, formatter, validators, vault file access and the vocabulary cache index. No UI, no network.   |
| [`src-tauri`](./src-tauri)                           | The Tauri 2 desktop host and its commands.                                                            |
| [`ui`](./ui)                                         | The user interface: plain ES modules, HTML and CSS.                                                   |
| [`tests`](./tests)                                   | JavaScript unit tests and the end-to-end suite.                                                       |
| [`scripts`](./scripts)                               | Setup script, the local quality gate, and the vocabulary term list and dependency licence generators. |

See [AGENTS.md](./AGENTS.md) for the contribution workflow and [CHANGELOG.md](./CHANGELOG.md)
for release notes.

## Licence

MIT. See [LICENSE](./LICENSE) and [NOTICE.md](./NOTICE.md). The installers include both, with the
W3C, Microsoft WebView2 and Rust dependency licence texts; in the app, open _About_, then
_Licences_. Creative Commons licences, such as the one for the Schema.org context, are linked from
NOTICE.md.
