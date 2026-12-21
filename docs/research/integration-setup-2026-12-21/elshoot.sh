#!/bin/bash
# elshoot.sh <path> <near text> <shot> [txt]: the viewport around an element at 1280 and 390 px.
cd "$(dirname "$0")"
VIEW=phone P="$1" NEAR="$2" SHOT="$3" node walk.mjs steps/elshot.mjs >/dev/null 2>&1
P="$1" NEAR="$2" SHOT="$3" TXT=$4 node walk.mjs steps/elshot.mjs 2>&1 | grep -v "Service Worker\|browser log"
