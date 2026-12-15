#!/usr/bin/env bash
# Guard: verify the app-ts Docker build context (repo root, app-ts/Dockerfile)
# never includes local env/config/secret files, and still includes runtime files.
# Uses a tiny synthetic context + the repo .dockerignore so it is fast and does
# not need the real secret files to exist (CI has none of them).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v docker >/dev/null 2>&1; then
  echo "[build-context-guard] ERROR: docker is required" >&2
  exit 1
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp .dockerignore "$TMP/.dockerignore"

# Forbidden paths: each must be excluded from the build context.
FORBIDDEN=(
  ".env"
  "app-ts/.env"
  "app-ts/.env.production.local"
  "app-ts/config/local.yaml"
  "app-ts/test/agent-eval/docker/opencode_go_key.txt"
  "app-ts/test/README.md"
  "app-ts/test/agent-eval/leak.test.ts"
  "app-ts/logs/app-ts.log"
)
# Required paths: the image still needs these at runtime.
REQUIRED=(
  "app-ts/package.json"
  "app-ts/src/index.ts"
  "app-ts/prompts/agents/main.md"
)

canary() {
  local rel="$1"
  mkdir -p "$TMP/$(dirname "$rel")"
  printf 'build-context-canary\n' > "$TMP/$rel"
}
for rel in "${FORBIDDEN[@]}" "${REQUIRED[@]}"; do canary "$rel"; done

probe() {
  local rel="$1" tag="$2" df="$TMP/Dockerfile.probe"
  printf 'FROM scratch\nCOPY %s /probe\n' "$rel" > "$df"
  if docker build --no-cache -q -f "$df" -t "$tag" "$TMP" >/dev/null 2>&1; then
    docker rmi "$tag" >/dev/null 2>&1 || true
    return 0
  fi
  return 1
}

fail=0
for rel in "${FORBIDDEN[@]}"; do
  if probe "$rel" "mb-build-context-leak-probe"; then
    echo "[build-context-guard] FAIL: forbidden path entered the build context: $rel" >&2
    fail=1
  else
    echo "[build-context-guard] ok (excluded): $rel"
  fi
done

for rel in "${REQUIRED[@]}"; do
  if probe "$rel" "mb-build-context-required-probe"; then
    echo "[build-context-guard] ok (included): $rel"
  else
    echo "[build-context-guard] FAIL: required path was excluded: $rel" >&2
    fail=1
  fi
done

if [ "$fail" -ne 0 ]; then
  echo "[build-context-guard] FAILED" >&2
  exit 1
fi
echo "[build-context-guard] PASS: secret files excluded, runtime files included"
