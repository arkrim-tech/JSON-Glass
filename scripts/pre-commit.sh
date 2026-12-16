#!/usr/bin/env bash
# The JSON Glass quality gate. Runs locally before every commit; there is no hosted CI.
#
# Gates, in order (the first failure stops the run with a non-zero exit):
#   0. branch      no direct commits to main; branch names are <type>/<slug>
#   1. docs        no absolute local paths in tracked Markdown
#   2. rustfmt     cargo fmt --check
#   3. clippy      cargo clippy with warnings denied
#   4. cargo test  all Rust unit tests
#   5. prettier    formatting of JavaScript, CSS, JSON and Markdown
#   6. eslint      JavaScript lint
#   7. unit tests  node --test over tests/unit
#   8. licences    LICENSES/rust-dependencies.txt matches Cargo.lock
#   9. e2e         the real application through WebDriver, only with FULL=1
#
# Reports are written to reports/ (ignored by git).
#
# Usage: bash scripts/pre-commit.sh           fast gates (0 to 8)
#        FULL=1 bash scripts/pre-commit.sh    all gates, including end-to-end tests

set -uo pipefail

cd "$(git rev-parse --show-toplevel 2>/dev/null || dirname "$0")" || exit 1
[ -f Cargo.toml ] || cd "$(dirname "$0")/.." || exit 1
export PATH="$HOME/.cargo/bin:$PATH"
mkdir -p reports

# Runs one gate: $1 = name, rest = command. Stops the hook when the command fails.
gate() {
  local name="$1"
  shift
  echo "▶ $name"
  if ! "$@"; then
    echo "❌ $name failed. Fix the cause and run bash scripts/pre-commit.sh again."
    exit 1
  fi
}

# Fails on main, and on branch names that are not <type>/<slug>.
verify_branch() {
  local branch
  branch=$(git symbolic-ref --quiet --short HEAD 2>/dev/null) || return 0
  if [ "$branch" = "main" ]; then
    echo "Commit on a branch named <type>/<slug> and merge it; do not commit to main directly."
    return 1
  fi
  if ! echo "$branch" | grep -Eq '^(feat|fix|docs|refactor|test|chore|perf|build)/[a-z0-9][a-z0-9._-]*$'; then
    echo "Branch \"$branch\" must be named <type>/<slug>, for example feat/tree-editing."
    return 1
  fi
}

# Fails when tracked Markdown contains an absolute path from someone's machine.
verify_no_absolute_paths() {
  local hits
  hits=$(git ls-files '*.md' | xargs -r grep -nE '(/home/[a-z]|/Users/[A-Za-z]|[A-Z]:\\\\Users\\\\)' || true)
  if [ -n "$hits" ]; then
    echo "Absolute local paths found in Markdown; use relative links:"
    echo "$hits"
    return 1
  fi
}

# Runs the Rust tests and keeps their output as a report.
run_cargo_tests() {
  cargo test --workspace --locked 2>&1 | tee reports/cargo-test.txt
  return "${PIPESTATUS[0]}"
}

# Runs the JavaScript unit tests with a JUnit report beside the console output.
run_unit_tests() {
  node --test --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=junit --test-reporter-destination=reports/unit.xml tests/unit/*.test.js
}

# Builds the application and runs the end-to-end tests against it.
run_e2e_tests() {
  cargo build --locked -p json-glass && node tests/e2e/run.mjs
}

gate "0. branch" verify_branch
gate "1. docs: no absolute paths" verify_no_absolute_paths
gate "2. rustfmt" cargo fmt --all -- --check
gate "3. clippy" cargo clippy --workspace --all-targets --locked -- -D warnings
gate "4. cargo test" run_cargo_tests
gate "5. prettier" npx --no-install prettier --check --log-level warn .
gate "6. eslint" npx --no-install eslint .
gate "7. unit tests" run_unit_tests
gate "8. licences" node scripts/licences.mjs --check
if [ "${FULL:-0}" = "1" ]; then
  gate "9. end-to-end tests" run_e2e_tests
  echo "✅ All gates passed (full run, including end-to-end tests)."
else
  echo "✅ Fast gates passed. Run FULL=1 bash scripts/pre-commit.sh before merging."
fi
