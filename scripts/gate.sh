#!/usr/bin/env bash
# VibeMachine quality gate: format check, lint, typecheck, unit tests, licence check, build.
# Usage: scripts/gate.sh [--fast]   (--fast skips the build)
# Runs every step even after a failure and prints a summary; exits non-zero if any step failed.
set -uo pipefail
cd "$(dirname "$0")/.."

export PATH="$HOME/.local/bin:$PATH"
if ! command -v pnpm >/dev/null; then
  echo "pnpm missing: run 'corepack enable --install-directory ~/.local/bin'" >&2
  exit 2
fi

fast=0
[[ "${1:-}" == "--fast" ]] && fast=1

steps=(
  "install|pnpm install --frozen-lockfile --prefer-offline"
  "format|pnpm -s format:check"
  "lint|pnpm -s lint"
  "typecheck|pnpm -s typecheck"
  "test|pnpm -s test"
  "licence|pnpm -s license:check"
)
[[ $fast -eq 0 ]] && steps+=("build|pnpm -s build")

declare -a results=()
failed=0
for step in "${steps[@]}"; do
  name="${step%%|*}"
  cmd="${step#*|}"
  echo "━━ gate: $name ($cmd)"
  start=$(date +%s)
  if bash -c "$cmd"; then
    results+=("ok    $name ($(( $(date +%s) - start ))s)")
  else
    results+=("FAIL  $name ($(( $(date +%s) - start ))s)")
    failed=1
    # Without dependencies nothing else can run meaningfully.
    [[ "$name" == "install" ]] && break
  fi
done

echo "━━ gate summary"
printf '  %s\n' "${results[@]}"
if [[ $failed -ne 0 ]]; then
  echo "gate: FAILED"
  exit 1
fi
echo "gate: green"
