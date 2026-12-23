#!/usr/bin/env python3
"""UI coverage audit VM-2225: files the tasks of tasks.json as backlog features in M33 and records their keys in filed.json.

Each task: id, title, priority, need, today, place, api, mode, phone, acc[], paths, deps[] (ids of tasks.json or task keys), size.
`vibem task similar` runs first for every task; its best hits are printed, so a duplicate is seen before anything is filed.
  python3 -I docs/research/ui-coverage-2026-12-22/tools/file.py --similar [ID ...]     only the duplicate check
  python3 -I docs/research/ui-coverage-2026-12-22/tools/file.py [--dry] [ID ...]       files what filed.json does not have yet
"""
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
FILED = os.path.join(HERE, 'filed.json')
tasks = json.load(open(os.path.join(HERE, 'tasks.json')))
filed = json.load(open(FILED)) if os.path.exists(FILED) else {}
want = [a for a in sys.argv[1:] if not a.startswith('--')]
todo = [t for t in tasks if t['id'] not in filed and (not want or t['id'] in want)]


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    return r.returncode, r.stdout, r.stderr


def text(t):
    return '\n\n'.join([
        f"Found by the UI coverage audit VM-2225 on build ffdbd83df (docs/research/ui-coverage-2026-12-22/findings.md, {t['id']}).",
        f"Need: {t['need']}",
        f"Today: {t['today']}",
        f"Place in the UI: {t['place']}",
        f"API: {t['api']}",
        f"Mode: {t['mode']}",
        f"Phone (390 px): {t.get('phone', 'the same form in one column, buttons at least 44 px high, no sideways scrolling.')}",
        "Rights: the existing rights and confirmations stay as they are; the control is hidden or disabled with the reason for who may not use it.",
    ])


if '--similar' in sys.argv:
    def sim(t):
        return t, run(['vibem', 'task', 'similar', t['title'], '-d', t['need'], '-n', '3'])[1]
    with ThreadPoolExecutor(4) as pool:
        for t, out in pool.map(sim, todo):
            print(f"## {t['id']} {t['title']}")
            print('\n'.join('   ' + x[:170] for x in out.strip().split('\n')[:3]))
    sys.exit()

for t in todo:
    cmd = ['vibem', 'task', 'add', t['title'], '-d', text(t), '--type', 'feature', '--priority', str(t['priority']), '--size',
           t.get('size', 'M'), '--milestone', 'M33', '--label', 'ui,ui-coverage', '--mode', 'any', '--backlog', '--json']
    for a in t['acc']:
        cmd += ['--acc', a]
    if t.get('paths'):
        cmd += ['--paths', t['paths']]
    deps = [d if d.startswith('VM-') else filed[d] for d in t.get('deps', []) if d.startswith('VM-') or d in filed]
    if len(deps) != len(t.get('deps', [])):
        print(f"{t['id']}: a dependency is not filed yet, skipped")
        continue
    if deps:
        cmd += ['--dep', ','.join(deps)]
    if '--dry' in sys.argv:
        print(t['id'], t['title'], 'deps', deps)
        continue
    code, out, err = run(cmd)
    if code != 0:
        print(f"{t['id']} REFUSED: {(err or out).strip()[:400]}")
        continue
    filed[t['id']] = json.loads(out)['key']
    json.dump(filed, open(FILED, 'w'), indent=1)
    print(t['id'], filed[t['id']], t['title'])
print(len(filed), 'filed in all')
