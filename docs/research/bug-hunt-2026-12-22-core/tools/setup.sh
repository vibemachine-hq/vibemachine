#!/bin/sh
# VM-2222: prepares a run of the hunt (after `pnpm install`): /tmp/hunt with the lists the reviewer brief names.
set -eu
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
mkdir -p /tmp/hunt/logs
vibem task ls --type bug --filter 'created_at[gt]=2026-12-01' --limit 500 --all --fields key,status,priority,title >/tmp/hunt/bugs-dec.txt
grep -h '^### VM-' docs/research/bug-hunt-2026-12-15-core/findings.md | sed 's/^### //' >/tmp/hunt/known-1993.txt
git log --since=2026-12-14T18:00 --no-merges --pretty= --name-only -- packages/*/src scripts install.sh images .github |
  grep -v '\.test\.' | sort | uniq -c | sort -rn >/tmp/hunt/changed.txt
wc -l /tmp/hunt/*.txt
