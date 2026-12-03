# Files the VM-597 findings (tasks.py) as backlog tasks with screenshots. Research tool, not product code.
#   python3 docs/research/ui-audit-2026-12-03/file.py [id …]     (run from the repo root inside a VibeMachine run)
# Idempotent: ids already in /tmp/audit/filed.json are skipped.
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(__file__))
from tasks import FOOT, TASKS  # noqa: E402

STATE = '/tmp/audit/filed.json'
filed = json.load(open(STATE)) if os.path.exists(STATE) else {}
only = set(sys.argv[1:])


def body(t, key):
    head = 'Checklist (one screen, cosmetics):' if t['kind'] == 'cosmetic' else 'What is wrong:'
    parts = [
        f"**Screen:** {t['screen']}",
        f"**Viewport / theme:** {t['variants']}",
        f"**{head}**\n{t['wrong']}",
        f"**Expected:** {t['expected']}",
        f"**Likely cause:** {t['cause']}",
        '**Acceptance:** ' + '; '.join(t['acc']) + ' (e2e at 1280 and 390 px).',
    ]
    return '\n\n'.join(parts) + FOOT + f"\n\nScreenshots: `vibem artifact ls --task {key}`"


def vibem(*args):
    r = subprocess.run(['vibem', *args], capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"vibem {' '.join(args[:2])} failed: {r.stderr.strip()[:400]}")
    return r.stdout


for t in TASKS:
    if t['id'] in filed or (only and t['id'] not in only):
        continue
    args = ['task', 'add', t['title'], '--backlog', '--json', '--type', 'bug', '--priority', str(t['prio']),
            '--label', ','.join(t['labels']), '--milestone', t['ms'], '-d', body(t, '<KEY>')]
    for a in t['acc']:
        args += ['--acc', a]
    out = json.loads(vibem(*args))
    key = out['key']
    filed[t['id']] = key
    json.dump(filed, open(STATE, 'w'), indent=1)
    vibem('task', 'set', key, '-d', body(t, key))
    for i, s in enumerate(t['shots']):
        if not os.path.exists(s):
            print(f'  missing {s}')
            continue
        kind = 'screenshot' if s.endswith('.png') else 'other'
        name = f"{t['id']}-{i + 1}-{os.path.basename(s)}"
        vibem('artifact', 'add', s, '--kind', kind, '--name', name, '--task', key)
    print(t['id'], key, t['title'][:80])
