# VM-597: append round-2 evidence / checklist items to open tasks (description section + screenshots). Research tool.
#   python3 docs/research/ui-audit-2026-12-03/evidence.py      (idempotent via /tmp/audit/evidence.json)
import json, os, subprocess
F = {}
for g in 'abcde':
    for i, f in enumerate(json.load(open(f'/tmp/audit/findings-{g}.json')), 1):
        F[f'{g}{i}'] = f
# finding ids per open task: evidence of an open item, or a new checklist item for that screen's cosmetics task
MAP = {
    'VM-572': ['a13'], 'VM-409': ['a14'], 'VM-414': ['a15'], 'VM-384': ['a16'], 'VM-425': ['b6', 'b3', 'b4'],
    'VM-423': ['b7', 'c4'], 'VM-413': ['b8'], 'VM-373': ['c2'], 'VM-412': ['c3'], 'VM-422': ['d3'],
    'VM-415': ['d10'], 'VM-547': ['e16'], 'VM-431': ['e17', 'e9', 'e10', 'e11', 'e12', 'e13', 'e15'],
    'VM-383': ['a7', 'a9'], 'VM-381': ['a8'], 'VM-379': ['a10'], 'VM-380': ['a11'],
    'VM-430': ['d5', 'd6', 'd7', 'd8', 'd9'], 'VM-433': ['e14'],
}
STATE = '/tmp/audit/evidence.json'
done = json.load(open(STATE)) if os.path.exists(STATE) else {}
def run(*a):
    r = subprocess.run(['vibem', *a], capture_output=True, text=True)
    if r.returncode: raise SystemExit(f'{a[:3]}: {r.stderr[:300]}')
    return r.stdout
for key, ids in MAP.items():
    if key in done: continue
    t = json.loads(run('task', 'show', key, '--json'))
    lines = ['', '', '## Round 2 (UI audit VM-597, 2026-12-03)', '']
    for fid in ids:
        f = F[fid]
        new = not f.get('existing')
        item = f"- [ ] {'New item: ' if new else 'Still seen / more evidence: '}{f['title']}. {f['wrong']}"
        if new: item += f" Expected: {f['expected']}" + (f" Cause: {f['cause']}." if f.get('cause') else '')
        item += f" ({f['screen']}; {', '.join(f['variants'])})"
        lines.append(item)
    lines.append('')
    lines.append('Report: docs/research/UI-AUDIT-2026-12-03.md. Screenshots: `vibem artifact ls --task ' + key + '`')
    desc = (t.get('description') or '') + '\n'.join(lines)
    run('task', 'set', key, '--if-version', str(t['version']), '-d', desc)
    n = 0
    for fid in ids:
        for s in F[fid]['screenshots'][:2]:
            if os.path.exists(s) and s.endswith('.png'):
                run('artifact', 'add', s, '--kind', 'screenshot', '--name', f'vm597-{fid}-{os.path.basename(s)}', '--task', key); n += 1
    done[key] = ids
    json.dump(done, open(STATE, 'w'), indent=1)
    print(key, ids, 'shots', n)
