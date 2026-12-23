#!/bin/bash
# UI bug hunt VM-2223: sends the JavaScript on stdin to a running drive.mjs.  do.sh <listen-port> <<'JS' … JS
exec curl -s --max-time "${T:-100}" --data-binary @- "http://127.0.0.1:$1/"
