#!/bin/sh
# VM-2222: saves the whole hunt folder, private/ included, as an artifact of the task (private, unlike this repo).
# Use it for work in progress instead of a commit: candidates are committed only after their second read.
set -eu
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
out="/tmp/hunt/hunt-snapshot-$(date -u +%H%M).tgz"
tar czf "$out" -C docs/research bug-hunt-2026-12-22-core
vibem artifact add "$out" --task VM-2222 --name "$(basename "$out")" --json | sed -n 's/.*"id": *"\([^"]*\)".*/snapshot artifact \1/p' | head -1
