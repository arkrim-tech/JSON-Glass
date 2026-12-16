# Contributing to JSON Glass

These rules apply to people and to AI agents.

## Workflow

- **One branch per change**, named `<type>/<slug>` with a Conventional Commits type
  (`feat/tree-editing`, `fix/tab-order`). Do not commit to `main` directly; merge with
  `--no-ff` once the gate passes.
- **Conventional Commits** for every commit message.
- **Semantic Versioning 2.0.0** for releases. The version lives in the workspace
  [`Cargo.toml`](./Cargo.toml), [`package.json`](./package.json) and
  [`src-tauri/tauri.conf.json`](./src-tauri/tauri.conf.json); change all three together and add
  a [CHANGELOG.md](./CHANGELOG.md) entry.
- **The quality gate is local.** [`scripts/pre-commit.sh`](./scripts/pre-commit.sh) runs as the
  pre-commit hook. Run `npm run test:full` before merging anything that touches the UI or the
  host. Lint and tests never move to hosted CI. The only hosted workflow is
  [`release.yml`](./.github/workflows/release.yml), which builds installers; do not add others.

## Design rules

- **Generic JSON app.** JSON Glass works with any JSON, JSON Schema or JSON-LD. Files, contexts, schemas
  and code that serve one project or record format do not belong in this repository.
- **Offline and private.** The app has no telemetry and works fully offline. Its only network
  traffic is the linked-vocabulary check in [`src-tauri/src/remote.rs`](./src-tauri/src/remote.rs):
  a size-limited GET of a context or schema URL that an open document names, conditional when the
  server gave the local copy an ETag or date. It may follow redirects and a JSON-LD `Link`
  alternate to other public hosts. The user can turn automatic checks off. A changed document is
  held in memory; it is saved in the vault only when the user asks. The core never touches the
  network. Do not add any other network access, and no dependency that phones home.
- **Vault confinement.** Every file operation goes through `Vault` in
  [`crates/json-glass-core`](./crates/json-glass-core), which refuses paths outside the opened
  folder. The UI never touches the file system directly.
- **Least privilege.** The web view gets only the Tauri capabilities in
  [`src-tauri/capabilities`](./src-tauri/capabilities) and a strict content security policy.
- **No UI framework and no UI build step.** [`ui`](./ui) is plain ES modules. npm packages are
  development tooling only.
- **Core stays pure.** `json-glass-core` has no UI and no Tauri dependency and is tested on its
  own.
- **Tests with every change.** Rust unit tests for the core and host, `node --test` unit tests
  for pure UI logic, and an end-to-end test for user-visible behaviour.
- **Document everything public**: Rust doc comments and JSDoc.
- **Small functions, bounded loops, no swallowed errors.** Logs go to stdout.
- **Documentation uses relative links** and platform-neutral instructions. Every command in the
  README must have been run.
