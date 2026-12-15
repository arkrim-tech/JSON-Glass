# Changelog

All notable changes to JSON Glass are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added

- A release workflow builds Linux, Windows and macOS installers into a draft GitHub release.
- `npm run build:windows` cross-builds the Windows installer from Linux.
- Vault settings dialog to add, edit and remove schema associations and remote URL mappings, and
  to reorder schema associations, with per-row checks before saving.
- The Problems panel names a remote context or `$schema` URL that is not available offline and
  offers to map it to a vault file.
- Linked vocabularies: the Problems panel lists every remote context and schema a document
  uses, with the local copy it validates against. JSON Glass checks each URL online once per
  session (a conditional GET when the server supports it; can be turned off in Settings), offers _Download_ or _Download update_
  when the cache in `.json-glass/cache` is missing or out of date, and reports a connection error
  while validating with the cached copy when the server cannot be reached. Contexts served as
  HTML with a JSON-LD `Link` alternate (schema.org) are followed.
- Command _Check linked vocabularies online now_.

### Changed

- A downloaded copy of a context takes precedence over the bundled one, so a newer published
  version can replace it.

- The host refuses vault settings with empty patterns, relative mapping URLs or paths outside
  the vault.
- The host library is built as a Rust library only; the mobile library types are gone.

### Fixed

- Saving `.json-glass/config.json` from the editor now applies the new settings without
  reopening the vault.

## 0.1.0 - 2026-12-11

First release.

### Added

- Vault-based workspace: file explorer, tabs, command palette, quick file switcher, vault
  search, status bar, settings, dark and light themes.
- JSON editor with syntax highlighting, bracket pairing, automatic indentation, and source,
  tree and split views.
- Lossless formatting: pretty print (2 spaces, 4 spaces or tabs), minify, sort keys, optional
  format on save.
- Syntax checking with located, plain-language errors.
- JSON Schema validation (drafts 4, 6, 7, 2019-09, 2020-12) through a declared `$schema`, a
  per-vault association or the meta-schema, with violations located in the source.
- JSON-LD 1.1 validation by expansion, reporting invalid contexts and undefined properties.
  Bundled contexts for schema.org, ActivityStreams 2.0 and Verifiable Credentials v1 and v2.
- Fully offline operation; file access confined to the opened vault.

### Known limits

- Remote schemas and contexts are not downloaded; map them to vault files instead.
- The tree view is read-only.
- Files changed by other programs are picked up on reload, not automatically.
- Installers are unsigned.
