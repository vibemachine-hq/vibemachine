#!/usr/bin/env python3
"""UI looks audit VM-2224: files one backlog task per checked finding of findings/*.json (owner decision 2026-12-22: the
owner reviews the list first; 2026-12-23: at most 200 tasks for the whole audit).

A finding is filed when it has "checked": true and is not in filed.json yet. Its screenshots become artifacts of VM-2224
(artifacts.json: path -> id) and are attached to the new task. A refusal because of similar tasks is printed: decide, then set
"not_duplicate": true and run it again for that id. Run with python3 -I from the repo root:
  python3 -I docs/research/ui-looks-2026-12-22/file.py [--dry] [--upload] [ID ...]
--upload only uploads the screenshots (they outlive the run's files; the task gets them by artifact id).
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
os.chdir(os.path.join(HERE, '../../..'))
ARTS = os.path.join(HERE, 'artifacts.json')
FILED = os.path.join(HERE, 'filed.json')
BUILD = 'f95ae1d5f'  # no product change since: also the build of LIVE-*
LIMIT = 200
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
    code, out, err = run(['vibem', 'artifact', 'add', path, '--task', 'VM-2224', '--kind', 'screenshot', '--name',
                          f'looks-{fid.lower()}-{os.path.basename(path)}', '--json'])
    if code != 0:
        print(f'  upload failed {path}: {err.strip()[:200]}', file=sys.stderr)
        return None
    arts[path] = json.loads(out)['id']
    save()
    return arts[path]


def text(v):
    return '\n'.join(v) if isinstance(v, list) else str(v or '').strip()


def describe(f, ids):
    shots = ', '.join(f'{i} ({os.path.basename(p)})' for p, i in ids) or 'none'
    parts = [
        f"Found by the UI looks audit VM-2224 on build {BUILD} (develop), on a seeded throwaway master. Report and tools: "
        f"docs/research/ui-looks-2026-12-22/ (finding {f['id']}).",
        f"Where: {text(f['screen'])} ({text(f['path'])})\nWidth: {text(f.get('widths')) or 'any'} px · Theme: "
        f"{text(f.get('themes')) or 'any'} · Interface mode: {text(f.get('mode')) or 'any'}",
        f"What is wrong:\n{text(f['wrong'])}",
        f"What it should look like:\n{text(f['propose'])}",
    ]
    if f.get('cause'):
        parts.append(f"In the code (read, not changed): {text(f['cause'])}")
    parts.append(f"Screenshots: {shots}. They are artifacts of VM-2224.")
    if f.get('regression_of'):
        parts.append(f"This was fixed before in {f['regression_of']} and is back.")
    if f.get('dup'):
        parts.append(f"Duplicate check: {text(f['dup'])}")
    return '\n\n'.join(parts)


todo = []
for name in sorted(os.listdir(os.path.join(HERE, 'findings'))):
    for f in json.load(open(os.path.join(HERE, 'findings', name))).get('findings', []):
        if f.get('checked') and f['id'] not in filed and (not args or f['id'] in args):
            todo.append(f)
todo.sort(key=lambda f: f['severity'])
for f in todo:
    prio = f['severity'].upper().lstrip('P')[:1]
    if dry:
        print(f"{f['id']}: P{prio} {f['title'][:120]} | {len(f['shots'])} shots | {f.get('paths')}")
        continue
    if '--upload' in sys.argv:
        print(f['id'], [upload(f['id'], p) for p in f['shots'][:3]])
        continue
    if len(set(filed.values())) >= LIMIT:
        print(f"{f['id']}: limit of {LIMIT} tasks reached, not filed")
        continue
    ids = [(p, i) for p, i in ((p, upload(f['id'], p)) for p in f['shots'][:3]) if i]
    with tempfile.NamedTemporaryFile('w', suffix='.md', delete=False) as tmp:
        tmp.write(describe(f, ids))
    cmd = ['vibem', 'task', 'add', f['title'].strip(), '--backlog', '--type', 'bug', '--priority', prio, '--milestone', 'M33',
           '--label', 'ui', '--label', 'looks', '-d', f'@{tmp.name}', '--acc', text(f['propose'])[:900], '--json']
    for g in f.get('paths', []):
        cmd += ['--paths', g]
    for p, _ in ids:
        if os.path.exists(p):  # a later run has only the artifact
            cmd += ['--attach', p]
    if f.get('not_duplicate'):
        cmd.append('--not-duplicate')
    code, out, err = run(cmd)
    os.unlink(tmp.name)
    if code != 0:
        print(f"{f['id']}: NOT FILED ({code}) {(err or out).strip()[:900]}")
        if 'guard_exceeded' in err + out:
            break  # refused calls count too: the next run files the rest
        continue
    data = json.loads(out)
    filed[f['id']] = data.get('key') or data.get('task', {}).get('key')
    save()
    print(f"{f['id']}: {filed[f['id']]} P{prio} {f['title'][:100]}")
print(f'{len(set(filed.values()))} of {LIMIT} filed in total')
