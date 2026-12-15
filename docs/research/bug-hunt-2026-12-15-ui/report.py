#!/usr/bin/env python3
"""UI bug hunt VM-1994: builds the finding tables of findings.md from findings/*.json, artifacts.json (screenshot ->
artifact id, upload.py) and filed.json (finding id -> task key, written when a finding is filed). Prints Markdown;
findings.md embeds it between the BEGIN/END markers.  python3 -I docs/research/bug-hunt-2026-12-15-ui/report.py
"""
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
FINDINGS = os.path.join(HERE, 'findings')
arts = json.load(open(os.path.join(HERE, 'artifacts.json'))) if os.path.exists(os.path.join(HERE, 'artifacts.json')) else {}
filed = json.load(open(os.path.join(HERE, 'filed.json'))) if os.path.exists(os.path.join(HERE, 'filed.json')) else {}
ORDER = ['live', 'flows', 'errors', 'a11y', 'bulk', 'sweep']


def cell(text, limit=0):
    text = re.sub(r'\s+', ' ', str(text or '')).replace('|', '\\|').strip()
    return text if not limit or len(text) <= limit else text[: limit - 1] + '…'


def shots(item):
    out = []
    for s in item.get('shots', [])[:3]:
        name = os.path.basename(s)
        out.append(f'`{arts[s]}`' if s in arts else f'{name} (not uploaded)')
    return ', '.join(out) or '—'


areas = [a for a in ORDER if os.path.exists(os.path.join(FINDINGS, f'{a}.json'))]
out = []
out.append('| Id | Task | P | Screen | Width | Theme | Finding | Screenshot artifacts |')
out.append('|---|---|---|---|---|---|---|---|')
for area in areas:
    data = json.load(open(os.path.join(FINDINGS, f'{area}.json')))
    for f in data.get('findings', []):
        out.append(
            f"| {f['id']} | {filed.get(f['id'], 'to file')} | {cell(f.get('severity'))} | {cell(f.get('screen'), 70)} | "
            f"{cell(' '.join(f.get('viewports', [])))} | {cell(' '.join(f.get('themes', [])))} | "
            f"{cell(f.get('title'), 220)} | {shots(f)} |")
out.append('')
out.append('### Unconfirmed suspicions (not filed)')
out.append('')
for area in areas:
    data = json.load(open(os.path.join(FINDINGS, f'{area}.json')))
    for s in data.get('suspicions', []):
        out.append(f"- **{area}** · {cell(s.get('title'), 240)} — {cell(s.get('why_unconfirmed'), 260)}")
out.append('')
out.append('### Coverage per area')
out.append('')
for area in areas:
    data = json.load(open(os.path.join(FINDINGS, f'{area}.json')))
    out.append(f'**{area}**')
    out.append('')
    for c in data.get('covered', []):
        out.append(f'- {cell(c, 400)}')
    for c in data.get('not_covered', []):
        out.append(f'- not covered: {cell(c, 300)}')
    out.append('')
sys.stdout.write('\n'.join(out) + '\n')
