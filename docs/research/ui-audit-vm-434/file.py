# VM-434: files the audit findings (findings-*.json next to this file) as backlog tasks with screenshots, or appends
# them to the open task named in `existing`. Research tool, not product code. Run from the repo root inside a run:
#   python3 -I docs/research/ui-audit-vm-434/file.py [--dry] [id …]
# Idempotent: ids recorded in filed.json (next to this file, committed) are skipped.
import glob
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, 'filed.json')
M5 = 'M5'
FOOT = ('\n\nFound by the UI audit follow-up VM-434 (report docs/research/UI-AUDIT-VM-434.md; throwaway masters from this '
        'build: scripts/seed-ui.mjs + docs/research/ui-audit-vm-434/seed-bulk.mjs, live replay node live-node.sh).')
VARIANT = {'light-d': '1280 light', 'dark-d': '1280 dark', 'light-p': '390 light', 'dark-p': '390 dark',
           'light-w1440': '1440 light', 'dark-w1440': '1440 dark', 'light-wide': '1920 light'}

args = [a for a in sys.argv[1:] if a != '--dry']
dry = '--dry' in sys.argv
filed = json.load(open(STATE)) if os.path.exists(STATE) else {}
findings = []
for path in sorted(glob.glob(os.path.join(HERE, 'findings-*.json'))):
    for f in json.load(open(path)):
        if f.get('skip'):
            continue
        findings.append(f)


def vibem(*a):
    if dry:
        print('  vibem', ' '.join(x if len(x) < 60 else x[:57] + '…' for x in a[:6]))
        return '{"key": "DRY-1", "version": 1, "description": ""}'
    r = subprocess.run(['vibem', *a], capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"vibem {' '.join(a[:3])} failed: {r.stderr.strip()[:400]}")
    return r.stdout


def variants(f):
    return ', '.join(VARIANT.get(v, v) for v in f.get('variants', []))


def body(f, key):
    head = 'Checklist (one screen, cosmetics):' if f['kind'] == 'cosmetic' else 'What is wrong:'
    parts = [f"**Screen:** {f['screen']} (`{f.get('path', '')}`)", f"**Viewport / theme:** {variants(f)}",
             f"**{head}**\n{f['wrong']}", f"**Expected:** {f['expected']}"]
    if f.get('cause'):
        parts.append(f"**Likely cause:** {f['cause']}")
    if f.get('acc'):
        parts.append('**Acceptance:** ' + '; '.join(f['acc']) + '.')
    return '\n\n'.join(parts) + FOOT + f'\n\nScreenshots: `vibem artifact ls --task {key}`'


def attach(f, key):
    for i, s in enumerate(f.get('screenshots', [])[:3]):
        if not os.path.exists(s):
            print(f'  missing {s}')
            continue
        vibem('artifact', 'add', s, '--kind', 'screenshot', '--name', f"vm434-{f['id']}-{i + 1}-{os.path.basename(s)}",
              '--task', key)


for f in findings:
    fid = f['id']
    if fid in filed or (args and fid not in args):
        continue
    ex = f.get('existing')
    if ex and ex.startswith('VM-'):
        t = json.loads(vibem('task', 'show', ex, '--json'))
        new = f['kind'] == 'cosmetic' and not f.get('evidence_only')
        item = f"- [ ] {'New item: ' if new else 'Still seen / more evidence: '}{f['title']}. {f['wrong']}"
        if new:
            item += f" Expected: {f['expected']}" + (f" Cause: {f['cause']}." if f.get('cause') else '')
        item += f" ({f['screen']}; {variants(f)})"
        desc = (t.get('description') or '') + '\n\n## UI audit follow-up VM-434 (2026-12-03)\n\n' + item + \
            f"\n\nReport: docs/research/UI-AUDIT-VM-434.md. Screenshots: `vibem artifact ls --task {ex}`"
        vibem('task', 'set', ex, '--if-version', str(t['version']), '-d', desc)
        attach(f, ex)
        filed[fid] = ex
    elif ex:
        print(f'skip {fid}: folded into {ex}')
        continue
    else:
        labels = ','.join(f.get('labels') or ['ui'])
        a = ['task', 'add', f['title'], '--backlog', '--json', '--type', 'bug', '--priority', str(f['priority']),
             '--label', labels, '--milestone', f.get('milestone', M5), '-d', body(f, '<KEY>')]
        for c in f.get('acc') or []:
            a += ['--acc', c]
        key = json.loads(vibem(*a))['key']
        filed[fid] = key
        if not dry:
            json.dump(filed, open(STATE, 'w'), indent=1)
        vibem('task', 'set', key, '-d', body(f, key))
        attach(f, key)
    if not dry:
        json.dump(filed, open(STATE, 'w'), indent=1)
    print(fid, filed[fid], f['title'][:90])
