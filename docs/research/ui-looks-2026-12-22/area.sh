#!/bin/bash
# UI looks audit VM-2224: fold and tall shots of the screens that match a regex, at 1280 and 390 px, four processes.
#   [P=3101] [M=expert|simple] [T=light|dark] [W="1280 390"] ./area.sh '<regex>'
# Keep it to about 25 screens and 3 tabs a process: with 20 or more tabs at once the master answers late and the shots show "Loading".
cd "$(dirname "$0")" || exit 1
for w in ${W:-1280 390}; do for s in 0 1; do
  timeout 58 node shoot.mjs "${P:-3101}" "${M:-expert}" "${T:-light}" "$w" --bulk --tall --tabs 3 --shard $s/2 --only "$1" &
done; done
wait
