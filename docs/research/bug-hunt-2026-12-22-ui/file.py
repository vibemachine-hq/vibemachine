#!/usr/bin/env python3
"""UI bug hunt VM-2223: files one bug task per confirmed finding of findings/*.json, in the backlog
(owner decision 2026-12-22: the owner reviews the list first).

For each finding (not "verified": false, not "duplicate_of", not "merged_into", not filed yet) it uploads the finding's
screenshots as artifacts of VM-2223 (artifacts.json: path -> artifact id), then files the bug in M33 with labels ui and
bug-hunt, the repro, the artifact ids and the screenshots attached, and records finding id -> task key in filed.json.
A refusal because similar tasks exist (similar_tasks) is printed and skipped: decide, then set "not_duplicate": true
on the finding (with the reason in "dup") and run it again for that id. Run with python3 -I from the repo root:
  python3 -I docs/research/bug-hunt-2026-12-22-ui/file.py [--dry] [ID ...]
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
FINDINGS = os.path.join(HERE, 'findings')
os.chdir(os.path.join(HERE, '../../..'))  # screenshot paths are relative to the repo root
ARTS = os.path.join(HERE, 'artifacts.json')
FILED = os.path.join(HERE, 'filed.json')
ORDER = ['simple', 'connect', 'repos', 'nodes', 'links', 'errors', 'settings', 'work', 'flows', 'lead']
BUILD = 'ddd27e9e0'
MILESTONE = 'M33'

args = [a for a in sys.argv[1:] if not a.startswith('--')]
dry = '--dry' in sys.argv
arts = json.load(open(ARTS)) if os.path.exists(ARTS) else {}
filed = json.load(open(FILED)) if os.path.exists(FILED) else {}


def save():
    json.dump(arts, open(ARTS, 'w'), indent=1)
    json.dump(filed, open(FILED, 'w'), indent=1)


def run(cmd):
    res = subprocess.run(cmd, capture_output=True, text=True)
    return res.returncode, res.stdout, res.stderr


def upload(fid, path):
    if path in arts:
        return arts[path]
    if not os.path.exists(path):
        print(f'  missing screenshot {path}', file=sys.stderr)
        return None
    name = f'hunt-{fid.lower()}-{os.path.basename(path)}'
    code, out, err = run(['vibem', 'artifact', 'add', path, '--task', 'VM-2223', '--kind', 'screenshot', '--name', name,
                          '--json'])
    if code != 0:
        print(f'  upload failed {path}: {err.strip()[:200]}', file=sys.stderr)
        return None
    try:
        arts[path] = json.loads(out)['id']
    except (ValueError, KeyError):
        arts[path] = out.strip()[:80]
    save()
    return arts[path]


def text(v):
    return ', '.join(v) if isinstance(v, list) else str(v or '').strip()


def describe(area, f, ids):
    shots = ', '.join(f'{i} ({os.path.basename(p)})' for p, i in ids) or 'none'
    parts = [
        f"Found by the UI bug hunt VM-2223 on build {BUILD} (develop): a seeded throwaway master (scripts/seed-ui.mjs), "
        f"Chromium at 1280 x 860 and 390 x 844 (touch). Setup and tooling: docs/research/bug-hunt-2026-12-22-ui/ "
        f"(finding {f['id']} in findings/{area}.json).",
        f"Screen: {text(f.get('screen'))}\nWidth: {text(f.get('viewports')) or 'any'} px · Theme: "
        f"{text(f.get('themes')) or 'any'} · Interface mode: {text(f.get('mode')) or 'any'}",
        f"Steps:\n{text(f.get('steps'))}",
        f"Expected: {text(f.get('expected'))}",
        f"Actual: {text(f.get('actual'))}",
    ]
    if f.get('cause'):
        parts.append(f"Cause (read in the code, not fixed): {text(f['cause'])}")
    parts.append(f"Screenshots: {shots} (artifacts of VM-2223, also attached here).")
    if f.get('regression_of'):
        parts.append(f"Regression of {f['regression_of']}.")
    if f.get('dup'):
        parts.append(f"Duplicate check: {text(f['dup'])}")
    return '\n\n'.join(parts)


todo = []
for area in ORDER:
    path = os.path.join(FINDINGS, f'{area}.json')
    if not os.path.exists(path):
        continue
    for f in json.load(open(path)).get('findings', []):
        if args and f['id'] not in args:
            continue
        if f['id'] in filed or f.get('verified') is False or f.get('duplicate_of') or f.get('merged_into'):
            continue
        todo.append((area, f))

for area, f in todo:
    prio = str(f.get('severity', 'P3')).upper().lstrip('P')[:1]
    if prio not in '0123':
        prio = '3'
    title = f['title'].strip()
    if dry:
        print(f"{f['id']}: P{prio} {title[:110]} | shots {len(f.get('shots', []))} | paths {f.get('paths', [])}")
        continue
    ids = [(p, upload(f['id'], p)) for p in f.get('shots', [])[:3]]
    ids = [(p, i) for p, i in ids if i]
    with tempfile.NamedTemporaryFile('w', suffix='.md', delete=False) as tmp:
        tmp.write(describe(area, f, ids))
    cmd = ['vibem', 'task', 'add', title, '--backlog', '--type', 'bug', '--priority', prio, '--milestone', MILESTONE,
           '--label', 'ui', '--label', 'bug-hunt', '-d', f'@{tmp.name}', '--json']
    if f.get('expected'):
        cmd += ['--acc', text(f['expected'])[:900]]
    for g in f.get('paths', []):
        cmd += ['--paths', g]
    for p, _ in ids:
        cmd += ['--attach', p]
    if f.get('not_duplicate'):
        cmd.append('--not-duplicate')
    code, out, err = run(cmd)
    os.unlink(tmp.name)
    if code != 0:
        print(f"{f['id']}: NOT FILED ({code}) {(err or out).strip()[:900]}")
        continue
    try:
        data = json.loads(out)
        key = data.get('key') or data.get('task', {}).get('key')
    except ValueError:
        key = out.strip().split()[0] if out.strip() else None
    filed[f['id']] = key
    for other in f.get('merged', []):
        filed[other] = key
    save()
    print(f"{f['id']}: {key} P{prio} {title[:100]}")
print(f'{len(filed)} filed in total')
