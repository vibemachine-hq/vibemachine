#!/usr/bin/env python3
"""UI bug hunt VM-1994: uploads every screenshot a finding references as an artifact of VM-1994 (they outlive the run's
/tmp) and records path -> artifact id in artifacts.json next to this file. Already uploaded paths are skipped, so a
killed run resumes. Run with python3 -I from the repo root:  python3 -I docs/research/bug-hunt-2026-12-15-ui/upload.py
"""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
FINDINGS = os.path.join(HERE, 'findings')
OUT = os.path.join(HERE, 'artifacts.json')

done = json.load(open(OUT)) if os.path.exists(OUT) else {}
paths = []
for name in sorted(os.listdir(FINDINGS)):
    if not name.endswith('.json'):
        continue
    data = json.load(open(os.path.join(FINDINGS, name)))
    for item in data.get('findings', []) + data.get('suspicions', []):
        for shot in item.get('shots', [])[:3]:
            if shot not in paths:
                paths.append(shot)
for path in paths:
    if path in done or not os.path.exists(path):
        continue
    area = path.split('/')[-2]
    res = subprocess.run(
        ['vibem', 'artifact', 'add', path, '--task', 'VM-1994', '--kind', 'screenshot', '--name',
         f'hunt-{area}-{os.path.basename(path)}', '--json'],
        capture_output=True, text=True)
    if res.returncode != 0:
        print('failed', path, res.stderr.strip()[:200], file=sys.stderr)
        continue
    try:
        done[path] = json.loads(res.stdout)['id']
    except (ValueError, KeyError):
        done[path] = res.stdout.strip()[:80]
    json.dump(done, open(OUT, 'w'), indent=1)
    print(done[path], path)
print(f'{len(done)} uploaded, {len([p for p in paths if p not in done])} missing or failed')
