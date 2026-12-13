#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/w3c/rdf-tests.git}"
TARGET_DIR="${TARGET_DIR:-third_party/w3c-sparql11-test-suite}"
readonly SUITE_COMMIT=5d724d7c47aa213e62d396e914093b80c734fb34
readonly QUERY_MANIFEST=sparql/sparql11/manifest-sparql11-query.ttl

verify_suite() {
  local directory="$1"
  if [[ ! -d "$directory/.git" ]] ||
    [[ "$(git -C "$directory" rev-parse HEAD 2>/dev/null)" != "$SUITE_COMMIT" ]] ||
    [[ ! -f "$directory/$QUERY_MANIFEST" ]] ||
    ! git -C "$directory" diff --quiet HEAD -- sparql/sparql11; then
    printf 'Expected a clean W3C SPARQL 1.1 checkout at %s in %s\n' "$SUITE_COMMIT" "$directory" >&2
    return 1
  fi
}

if [[ -e "$TARGET_DIR" || -L "$TARGET_DIR" ]]; then
  verify_suite "$TARGET_DIR"
else
  parent="$(dirname "$TARGET_DIR")"
  mkdir -p "$parent"
  scratch="$(mktemp -d "$parent/.w3c-sparql11.XXXXXX")"
  trap 'rm -rf "$scratch"' EXIT
  git -C "$scratch" init --quiet
  git -C "$scratch" fetch --quiet --depth 1 "$REPO_URL" "$SUITE_COMMIT"
  git -C "$scratch" checkout --quiet --detach FETCH_HEAD
  verify_suite "$scratch"
  if [[ -e "$TARGET_DIR" || -L "$TARGET_DIR" ]]; then
    verify_suite "$TARGET_DIR"
  else
    mv "$scratch" "$TARGET_DIR"
  fi
fi
printf 'W3C SPARQL 1.1 query suite %s at %s\n' "$SUITE_COMMIT" "$TARGET_DIR"
