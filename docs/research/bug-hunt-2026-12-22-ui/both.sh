#!/bin/bash
# UI bug hunt VM-2223: sends the JavaScript on stdin to two drivers at once (4101: master 3101, desktop light; 4102: master
# 3102, phone dark) and prints both answers. In scope too: W (desktop or phone, for shot names), D (the dialog), ish(text, max).
D="$(cd "$(dirname "$0")" && pwd)"
{ echo "const W = base.endsWith(\"3101\") ? \"desktop\" : \"phone\"; const D = page.getByRole(\"dialog\"); const ish = (s,n=300)=>s.replace(/\\n+/g,\" | \").slice(0,n);"; cat; } > /tmp/piece.js
$D/do.sh 4101 < /tmp/piece.js > /tmp/o-a & $D/do.sh 4102 < /tmp/piece.js > /tmp/o-b & wait
echo "== A 1280 light"; head -c ${M:-2500} /tmp/o-a; echo "== B 390 dark"; head -c ${M:-2500} /tmp/o-b
