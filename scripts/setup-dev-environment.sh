#!/usr/bin/env bash
# Development environment setup for JSON Glass. Safe to run again at any time.
#
# Installs what a build and a full test run need:
#   1. Linux only: the WebKitGTK and GTK development packages Tauri 2 links against, plus
#      Xvfb and WebKitWebDriver for the end-to-end tests (apt-based distributions).
#      macOS and Windows need no system packages beyond the platform toolchain; see README.
#   2. The Rust toolchain pinned in rust-toolchain.toml (through rustup).
#   3. tauri-driver, the WebDriver bridge used by the end-to-end tests.
#   4. npm development tooling (npm ci) and the locked Cargo dependencies (cargo fetch).
#   5. The pre-commit hook.
#
# Every step logs to stdout. A failed required step stops the script with a non-zero exit.
#
# Usage: bash scripts/setup-dev-environment.sh        (from anywhere)
#        JSON_GLASS_SETUP_PREWARM=1 bash scripts/...  (also compile the workspace once)

set -euo pipefail

cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"

LINUX_PACKAGES="libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev libxdo-dev build-essential pkg-config file xvfb webkit2gtk-driver dbus-x11 rpm"

# Prints a log line with an RFC 3339 UTC timestamp.
log() {
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"
}

# Installs the Linux system packages with apt-get, using sudo when not root.
install_linux_packages() {
  if ! command -v apt-get >/dev/null 2>&1; then
    log "apt-get not found: install the Tauri 2 prerequisites for your distribution by hand (see README)."
    return 0
  fi
  local sudo=""
  if [ "$(id -u)" -ne 0 ]; then sudo="sudo"; fi
  # shellcheck disable=SC2086 # the package list is intentionally word-split
  $sudo env DEBIAN_FRONTEND=noninteractive apt-get update -qq
  # shellcheck disable=SC2086
  $sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends $LINUX_PACKAGES
}

# Installs the pinned Rust toolchain named by rust-toolchain.toml.
install_rust_toolchain() {
  if ! command -v rustup >/dev/null 2>&1; then
    log "rustup not found: install it from https://rustup.rs/ and run this script again."
    return 1
  fi
  rustup toolchain install
}

# Installs tauri-driver unless it is already on PATH.
install_tauri_driver() {
  if command -v tauri-driver >/dev/null 2>&1; then
    log "tauri-driver already installed"
    return 0
  fi
  cargo install tauri-driver --locked
}

# Links the pre-commit hook into this clone, when it is a git clone.
install_git_hook() {
  if [ ! -d .git ]; then
    log "not a git clone: pre-commit hook not installed"
    return 0
  fi
  ln -sf ../../scripts/pre-commit.sh .git/hooks/pre-commit
}

main() {
  log "JSON Glass development environment setup"
  if [ "$(uname -s)" = "Linux" ]; then
    log "step 1/5: Linux system packages"
    install_linux_packages
  else
    log "step 1/5: skipped (no system packages needed on $(uname -s))"
  fi
  log "step 2/5: Rust toolchain"
  install_rust_toolchain
  log "step 3/5: tauri-driver"
  install_tauri_driver
  log "step 4/5: npm ci and cargo fetch"
  npm ci --no-audit --no-fund
  cargo fetch --locked
  log "step 5/5: pre-commit hook"
  install_git_hook
  if [ "${JSON_GLASS_SETUP_PREWARM:-0}" = "1" ]; then
    log "pre-warm: cargo build --workspace --tests --locked"
    cargo build --workspace --tests --locked || log "pre-warm build failed; continuing (the first build will take longer)"
  fi
  log "setup complete"
}

main
