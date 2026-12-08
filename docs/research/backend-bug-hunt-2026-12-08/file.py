# VM-1223: files the verified backend findings (findings.json next to this file) as backlog bug tasks, or appends a note
# with the new evidence to the open task named in `existing`. Research tool, not product code.
# Run from the repo root inside a run:
#   python3 -I docs/research/backend-bug-hunt-2026-12-08/file.py [--dry] [id …]
# Idempotent: ids recorded in filed.json (next to this file, committed) are skipped.
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, 'filed.json')
REL = 'docs/research/backend-bug-hunt-2026-12-08'
FOOT = (f'\n\nFound by the backend bug hunt VM-1223 (report docs/research/BACKEND-BUG-HUNT-2026-12-08.md). Reproduction '
        f'tests live in {REL}/repro/ and FAIL while the bug is there: '
        f'`VIBEM_TEST_WORKERS=1 pnpm vitest run -c {REL}/vitest.config.ts {REL}/repro/<file>`. Once fixed, move the test '
        'next to the code it covers (packages/<pkg>/test or src/**) so it guards the fix.')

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


def body(f):
    parts = [f"**Area:** {f['area']}", f"**Where:** {f['where']}", f"**What is wrong:**\n{f['wrong']}",
             f"**Reproduction:**\n{f['repro']}", f"**Impact:** {f['impact']}", f"**Expected:** {f['expected']}"]
    if f.get('fix_hint'):
        parts.append(f"**Fix hint:** {f['fix_hint']}")
    return '\n\n'.join(parts) + FOOT


for f in findings:
    if args and f['id'] not in args:
        continue
    if f['id'] in filed:
        print(f"skip {f['id']} (filed as {filed[f['id']]})")
        continue
    if f.get('existing'):
        key = f['existing']
        vibem('task', 'note', key, f"Backend bug hunt (VM-1223, 2026-12-08): {f['title']}\n\n" + body(f))
        print(f"{f['id']}: note on {key}")
    else:
        a = ['task', 'add', f['title'], '-d', body(f), '--type', 'bug', '--priority', str(f['priority']),
             '--milestone', f['milestone'], '--label', ','.join(['backend', *f.get('labels', [])]), '--backlog',
             '--json']
        for acc in f.get('acc', []):
            a += ['--acc', acc]
        key = json.loads(vibem(*a))['key']
        print(f"{f['id']}: {key}  {f['title']}")
    if not dry:
        filed[f['id']] = key
        json.dump(filed, open(STATE, 'w'), indent=1)
