# VM-1222: merges the re-check results of run 01M99N4Q (/tmp/audit/crops-<group>.json: fresh crops, updated paths and
# file:line causes, notes on the re-seeded master) and the dark/wide reviewer's findings
# (/tmp/audit/findings-darkwide.json, already lead-verified and given ids) into findings.json. Research tool.
#   python3 -I docs/research/ui-audit-2026-12-08/merge.py
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
PATH = os.path.join(HERE, 'findings.json')
findings = json.load(open(PATH))
by_id = {f['id']: f for f in findings}

for group in ('runs', 'globalproject', 'config'):
    src = f'/tmp/audit/crops-{group}.json'
    if not os.path.exists(src):
        continue
    for fid, r in json.load(open(src)).items():
        f = by_id[fid]
        if r.get('screenshots'):
            f['screenshots'] = r['screenshots']
        if r.get('path'):
            f['path'] = r['path']
        cause = (r.get('cause') or '').strip()
        if cause:
            f['cause'] = cause
        if r.get('note'):
            f['recheck'] = r['note']
        f['reproduces'] = r.get('reproduces')

extra = '/tmp/audit/findings-darkwide-verified.json'
if os.path.exists(extra):
    for f in json.load(open(extra)):
        if f['id'] in by_id:
            by_id[f['id']].update(f)
        else:
            findings.append(f)
            by_id[f['id']] = f

json.dump(findings, open(PATH, 'w'), indent=1, ensure_ascii=False)
print(len(findings), 'findings')
