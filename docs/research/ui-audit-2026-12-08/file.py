# VM-1222: files the verified audit findings (findings.json next to this file) as backlog bug tasks with screenshots,
# or appends a note with the new evidence to the open task named in `existing`. Research tool, not product code.
# Run from the repo root inside a run:
#   python3 -I docs/research/ui-audit-2026-12-08/file.py [--dry] [id …]
# Idempotent: ids recorded in filed.json (next to this file, committed) are skipped.
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, 'filed.json')
FOOT = ('\n\nFound by UI bug hunt round 3, VM-1222 (report docs/research/UI-AUDIT-2026-12-08.md; throwaway master from '
        'tree 1c7c9d1a seeded with scripts/seed-ui.mjs + docs/research/ui-audit-2026-12-08/seed-widgets.mjs and '
        'seed-extra.mjs).')
VARIANT = {'light-d': '1280 light', 'dark-d': '1280 dark', 'light-p': '390 light', 'dark-p': '390 dark',
           'light-w1440': '1440 light', 'dark-w1440': '1440 dark', 'light-wide': '1920 light'}

args = [a for a in sys.argv[1:] if a != '--dry']
dry = '--dry' in sys.argv
filed = json.load(open(STATE)) if os.path.exists(STATE) else {}
findings = [f for f in json.load(open(os.path.join(HERE, 'findings.json'))) if not f.get('skip')]


def vibem(*a):
    if dry:
        print('  vibem', ' '.join(x if len(x) < 70 else x[:67] + '…' for x in a[:8]))
        return '{"key": "DRY-1"}'
    r = subprocess.run(['vibem', *a], capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"vibem {' '.join(a[:3])} failed: {(r.stderr or r.stdout).strip()[:600]}")
    return r.stdout


def attach(key, fid, shots):
    # Run tokens may not attach files to tasks they did not start (403), but a run artifact may be linked to any task
    # of the project (`vibem artifact add --task`, API.md POST /runs/:id/artifacts): the task's attachments list it.
    for n, s in enumerate(shots, 1):
        vibem('artifact', 'add', s, '--task', key, '--kind', 'screenshot', '--name', f'{fid}-{n}.png')


def body(f):
    parts = [f"**Screen:** {f['screen']} (`{f.get('path', '')}`)",
             f"**Viewport / theme:** {', '.join(VARIANT.get(v, v) for v in f.get('variants', []))}",
             f"**Steps:** {f['steps']}", f"**What is wrong:**\n{f['wrong']}", f"**Expected:** {f['expected']}"]
    if f.get('regression_of'):
        parts.insert(0, f"**Regression of {f['regression_of']}** (marked done).")
    if f.get('cause'):
        parts.append(f"**Likely cause (main):** {f['cause']}")
    if f.get('recheck'):
        parts.append(f"**Re-check on the re-seeded master (run 01M99N4Q; ids/values above may be from the first "
                     f"seed):** {f['recheck']}")
    return '\n\n'.join(parts) + FOOT


for f in findings:
    if args and f['id'] not in args:
        continue
    if f['id'] in filed:
        print(f"skip {f['id']} (filed as {filed[f['id']]})")
        continue
    shots = [s for s in f.get('screenshots', [])[:3] if os.path.exists(s)]
    if f.get('existing'):
        key = f['existing']
        note = f"Round 3 (UI audit VM-1222, 2026-12-08): {f['title']}\n\n" + body(f)
        vibem('task', 'note', key, note)
        attach(key, f['id'], shots)
        print(f"{f['id']}: note on {key}")
    else:
        a = ['task', 'add', f['title'], '-d', body(f), '--type', 'bug', '--priority', str(f['priority']),
             '--milestone', f['milestone'], '--label', ','.join(['ui', *f.get('labels', [])]), '--backlog', '--json']
        for acc in f.get('acc', []):
            a += ['--acc', acc]
        key = json.loads(vibem(*a))['key']
        attach(key, f['id'], shots)
        print(f"{f['id']}: {key}  {f['title']}")
    if not dry:
        filed[f['id']] = key
        json.dump(filed, open(STATE, 'w'), indent=1)
