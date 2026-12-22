#!/bin/bash
# shoot.sh <path> <shot> [txt]: the page at 1280 and 390 px.
cd "$(dirname "$0")"
VIEW=phone P="$1" SHOT="$2" node walk.mjs steps/surface.mjs >/dev/null 2>&1
P="$1" SHOT="$2" TXT=$3 node walk.mjs steps/surface.mjs 2>&1 | grep -v "Service Worker"
