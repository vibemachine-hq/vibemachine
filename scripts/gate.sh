#!/usr/bin/env bash
# VibeMachine quality gate: format check, lint, typecheck, unit tests, licence check, secret scan, public-tree check,
# build, UI e2e, dependency audit, performance budgets.
# Usage: scripts/gate.sh [--fast]   (--fast skips the build)
# Runs every step even after a failure and prints a summary; exits non-zero if any step failed. The performance
# budgets (scripts/perf-budget.mjs --fast, decision 43) only warn: a regression > 20 % vs perf/baseline.json shows as
# "warn" in the summary and never fails the gate (with --fast they use the last build's dist/).
# The secret scan (scripts/secret-scan.mjs, task 242) fails the gate on a secret-looking value in fixtures or staged
# files. The dependency audit (`pnpm audit --prod`, task 242) only warns: advisories or an unreachable registry show
# as "warn"; skip it with VIBEM_GATE_AUDIT=0. The public-tree check (scripts/public-tree-check.mjs, task VM-57) fails
# the gate when a hashed deny-listed value (private emails, LAN ranges, host names, tooling paths) is in the tree.
# The migrations check (scripts/migrations-check.mjs, task VM-455) fails on an out-of-order or misnumbered drizzle
# journal and warns (in the summary) when the branch's new migrations are stamped before the merge target's newest.
# The tree files check (scripts/tree-files-check.mjs, task VM-678) fails on a core dump, Python bytecode (VM-636), paths differing only in case (VM-2173) or a file above 5 MiB in the
# tree; it runs before the format check, which cannot read files above 2 GiB.
# The docs paths check (scripts/docs-ui-paths.mjs, task VM-1667) fails on an `A › B` UI path in README, INSTALL* or
# OPERATIONS that names no navigation entry, settings section or integrations tab, and (scripts/docs-links.mjs, task
# VM-2119) on a relative link, image or #anchor in the docs that names no file or heading.
# CI mode (VIBEM_GATE_CI=1, task VM-60; set by .github/workflows/ci.yml): the same steps off the Pi, except the UI e2e
# suite and the performance budgets (their baseline is the 8 GB arm64 board), which are off unless VIBEM_GATE_E2E /
# VIBEM_GATE_PERF ask for them; on GitHub Actions each step is a collapsible log group and the summary goes to the job
# summary. Without the flag the gate is unchanged.
# Steps (task VM-1497): VIBEM_GATE_STEPS=install,lint,… runs only the named steps (names as in the summary, also audit
# and perf; an unknown name fails); the GitHub workflows run the gate as parallel jobs this way. Unset = every step.
set -uo pipefail
cd "$(dirname "$0")/.."

export PATH="$HOME/.local/bin:$PATH"
if ! command -v pnpm >/dev/null; then
  echo "pnpm missing: run 'corepack enable --install-directory ~/.local/bin'" >&2
  exit 2
fi

fast=0
[[ "${1:-}" == "--fast" ]] && fast=1
ci=0
[[ "${VIBEM_GATE_CI:-0}" == "1" ]] && ci=1
if [[ $ci -eq 1 ]]; then
  : "${VIBEM_GATE_E2E:=0}" "${VIBEM_GATE_PERF:=0}"
  echo "gate: CI mode (e2e ${VIBEM_GATE_E2E}, perf ${VIBEM_GATE_PERF})"
fi
gha=0
[[ $ci -eq 1 && "${GITHUB_ACTIONS:-}" == "true" ]] && gha=1
group() { if [[ $gha -eq 1 ]]; then echo "::group::gate: $1"; else echo "━━ gate: $1"; fi; }
endgroup() { [[ $gha -eq 1 ]] && echo "::endgroup::"; return 0; }

steps=(
  "install|pnpm install --frozen-lockfile --prefer-offline"
  "files|node scripts/tree-files-check.mjs"
  "format|pnpm -s format:check"
  "lint|pnpm -s lint"
  "typecheck|pnpm -s typecheck"
  "test|pnpm -s test"
  "licence|pnpm -s license:check"
  "secrets|node scripts/secret-scan.mjs --staged"
  "public-tree|node scripts/public-tree-check.mjs"
  "migrations|node scripts/migrations-check.mjs"
  "docs-paths|node scripts/docs-ui-paths.mjs && node scripts/docs-links.mjs"
)
[[ $fast -eq 0 ]] && steps+=("build|pnpm -s build")
# UI e2e suite (task 73): every M4 screen at 1280/390 px in headless Chromium against a seeded throwaway master on a
# 3101–3119 port; needs the build, so not with --fast. Tiers (VM-1437, scripts/e2e-select.mjs + e2e/affected.json): the
# default `smoke` runs every @smoke test plus the tests the change affects (each once; smoke only when they cannot be
# told, e.g. no diff); VIBEM_GATE_E2E=all runs the full suite (the GitHub Nightly gate), =0 skips. The summary line
# names the tier, the test count and why. Screenshots: /var/tmp/VibeMachine-shots/e2e.
[[ $fast -eq 0 && "${VIBEM_GATE_E2E:-1}" != "0" ]] && steps+=("e2e|node scripts/e2e-select.mjs --run")

# VIBEM_GATE_STEPS: only the listed steps (task VM-1497).
only="${VIBEM_GATE_STEPS:-}"
only="${only// /}"
selected() { [[ -z "$only" || ",$only," == *",$1,"* ]]; }
if [[ -n "$only" ]]; then
  known=",install,files,format,lint,typecheck,test,licence,secrets,public-tree,migrations,docs-paths,build,e2e,audit,perf,"
  IFS=',' read -ra wanted <<<"$only"
  for w in "${wanted[@]}"; do
    [[ -z "$w" || "$known" == *",$w,"* ]] && continue
    echo "gate: unknown step '$w' in VIBEM_GATE_STEPS (known: ${known:1:-1})" >&2
    exit 2
  done
  kept=()
  for step in "${steps[@]}"; do selected "${step%%|*}" && kept+=("$step"); done
  steps=("${kept[@]}")
  echo "gate: steps ${only}"
fi

declare -a results=()
note_file=$(mktemp); export VIBEM_GATE_NOTE_FILE="$note_file"; trap 'rm -f "$note_file"' EXIT
failed=0
for step in "${steps[@]}"; do
  name="${step%%|*}"
  cmd="${step#*|}"
  group "$name ($cmd)"
  start=$(date +%s)
  : >"$note_file"
  if bash -c "$cmd"; then
    endgroup
    results+=("ok    $name ($(( $(date +%s) - start ))s)$(sed -n '1s/^/ — /p' "$note_file")")
  else
    endgroup
    [[ $gha -eq 1 ]] && echo "::error title=gate: $name failed::$cmd"
    results+=("FAIL  $name ($(( $(date +%s) - start ))s)$(sed -n '1s/^/ — /p' "$note_file")")
    failed=1
    # Without dependencies nothing else can run meaningfully.
    [[ "$name" == "install" ]] && break
  fi
done

# Dependency audit of production dependencies: warnings only, never a failure; offline-tolerant (task 242).
if [[ "${VIBEM_GATE_AUDIT:-1}" != "0" ]] && selected audit; then
  group "audit (pnpm audit --prod)"
  start=$(date +%s)
  audit_out=$(timeout 60 pnpm audit --prod --config.fetch-retries=0 --config.fetch-timeout=15000 2>&1)
  audit_rc=$?
  echo "$audit_out"
  endgroup
  found=$(grep -oE '[0-9]+ vulnerabilit(y|ies) found' <<<"$audit_out" | head -n1)
  if [[ -n "$found" ]]; then
    results+=("warn  audit: $found ($(( $(date +%s) - start ))s)")
  elif [[ $audit_rc -eq 0 ]]; then
    results+=("ok    audit ($(( $(date +%s) - start ))s)")
  else
    results+=("warn  audit: unavailable ($(( $(date +%s) - start ))s)")
  fi
fi

# Performance budgets: report + warnings, never a failure (task 228).
if [[ "${VIBEM_GATE_PERF:-1}" != "0" ]] && selected perf; then
  group "perf (node scripts/perf-budget.mjs --fast)"
  start=$(date +%s)
  perf_out=$(node scripts/perf-budget.mjs --fast 2>&1)
  echo "$perf_out"
  endgroup
  warns=$(grep -c '^WARN' <<<"$perf_out" || true)
  # Timings over budget on a busy node are not regressions (VM-2112): named, not warned.
  busy=$(grep -c '^BUSY' <<<"$perf_out" || true)
  if grep -q '^perf-budget:' <<<"$perf_out"; then
    results+=("warn  perf: measurement failed ($(( $(date +%s) - start ))s)")
  elif [[ "$warns" -gt 0 ]]; then
    results+=("warn  perf: $warns regression(s) > 20 % ($(( $(date +%s) - start ))s)")
  elif [[ "$busy" -gt 0 ]]; then
    results+=("ok    perf: busy node, $busy timing(s) over budget not judged ($(( $(date +%s) - start ))s)")
  else
    results+=("ok    perf ($(( $(date +%s) - start ))s)")
  fi
fi

echo "━━ gate summary"
printf '  %s\n' "${results[@]}"
if [[ $gha -eq 1 && -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    echo "### Gate${only:+ ($only)}: $([[ $failed -ne 0 ]] && echo FAILED || echo green)"
    echo '```'
    printf '%s\n' "${results[@]}"
    echo '```'
  } >>"$GITHUB_STEP_SUMMARY"
fi
if [[ $failed -ne 0 ]]; then
  echo "gate: FAILED"
  exit 1
fi
echo "gate: green"
