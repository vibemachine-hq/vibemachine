#!/usr/bin/env python3
"""UI bug hunt VM-2223: builds the finding tables of findings.md from findings/*.json, artifacts.json (screenshot ->
artifact id, upload.py) and filed.json (finding id -> task key, written when a finding is filed). Prints Markdown;
findings.md embeds it between the BEGIN/END markers.  python3 -I docs/research/bug-hunt-2026-12-22-ui/report.py
"""
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
FINDINGS = os.path.join(HERE, 'findings')
arts = json.load(open(os.path.join(HERE, 'artifacts.json'))) if os.path.exists(os.path.join(HERE, 'artifacts.json')) else {}
filed = json.load(open(os.path.join(HERE, 'filed.json'))) if os.path.exists(os.path.join(HERE, 'filed.json')) else {}
ORDER = ['simple', 'connect', 'repos', 'nodes', 'links', 'errors', 'settings', 'work', 'flows', 'lead']


def cell(text, limit=0):
    text = re.sub(r'\s+', ' ', str(text or '')).replace('|', '\\|').strip()
    return text if not limit or len(text) <= limit else text[: limit - 1] + '…'


def shots(item):
    out = []
    for s in item.get('shots', [])[:3]:
        name = os.path.basename(s)
        out.append(f'`{arts[s]}`' if s in arts else f'{name} (not uploaded)')
    return ', '.join(out) or '—'


def task(f):
    if f.get('duplicate_of'):
        return f"{f['duplicate_of']} (same bug, noted there)"
    if f.get('merged_into'):
        return f"{filed.get(f['id'], filed.get(f['merged_into'], '?'))} (with {f['merged_into']})"
    key = filed.get(f['id'])
    if key and any(key == filed.get(o) for o in f.get('merged', [])):
        return f"{key} (with {', '.join(f['merged'])})"
    return key or 'not filed'


areas = [a for a in ORDER if os.path.exists(os.path.join(FINDINGS, f'{a}.json'))]
out = []
out.append('| Id | Task | P | Screen | Width | Theme | Mode | Finding | Screenshot artifacts |')
out.append('|---|---|---|---|---|---|---|---|---|')
for area in areas:
    data = json.load(open(os.path.join(FINDINGS, f'{area}.json')))
    for f in data.get('findings', []):
        out.append(
            f"| {f['id']} | {task(f)} | {cell(f.get('severity'))} | {cell(f.get('screen'), 70)} | "
            f"{cell(', '.join(f.get('viewports', [])))} | {cell(', '.join(f.get('themes', [])))} | {cell(f.get('mode'))} | "
            f"{cell(f.get('title'), 220)} | {shots(f)} |")
out.append('')
out.append('### Unconfirmed suspicions (not filed)')
out.append('')
for area in areas:
    data = json.load(open(os.path.join(FINDINGS, f'{area}.json')))
    for s in data.get('suspicions', []):
        s = s if isinstance(s, dict) else {'title': s, 'why_unconfirmed': ''}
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
if '--write' not in sys.argv:
    sys.stdout.write('\n'.join(out) + '\n')

# --write: splice the tables into findings.md between the BEGIN/END markers.
if '--write' in sys.argv:
    md = os.path.join(HERE, 'findings.md')
    doc = open(md).read()
    begin, end = '<!-- BEGIN report.py -->', '<!-- END report.py -->'
    # The summary paragraph: filed tasks by priority, findings that wait, suspicions.
    allf = [(a, f) for a in areas for f in json.load(open(os.path.join(FINDINGS, f'{a}.json'))).get('findings', [])]
    keys = {}
    for _, f in allf:
        k = filed.get(f['id'])
        if k and not f.get('duplicate_of'):
            keys.setdefault(k, f.get('severity', 'P3'))
    by = {p: sum(1 for v in keys.values() if v == p) for p in ('P1', 'P2', 'P3')}
    waiting = [f['id'] for _, f in allf if not filed.get(f['id']) and not f.get('duplicate_of') and f.get('verified') is not False]
    susp = sum(len(json.load(open(os.path.join(FINDINGS, f'{a}.json'))).get('suspicions', [])) for a in areas)
    summary = (f"**{len(keys)} bug tasks filed** in the backlog of M33 (labels `ui`, `bug-hunt`) for {sum(1 for _, f in allf if filed.get(f['id']))} "
               f"confirmed findings: {by['P1']} P1, {by['P2']} P2, {by['P3']} P3. ")
    summary += (f"{len(waiting)} confirmed finding{'s' if len(waiting) != 1 else ''} wait{'s' if len(waiting) == 1 else ''} "
                f"unfiled (the run's task guard): {', '.join(waiting)}. " if waiting else '')
    summary += f"{susp} unconfirmed suspicions are listed apart and not filed."
    if '<!-- BEGIN summary -->' in doc:
        h, rest = doc.split('<!-- BEGIN summary -->', 1)
        doc = h + '<!-- BEGIN summary -->\n' + summary + '\n<!-- END summary -->' + rest.split('<!-- END summary -->', 1)[1]
    if begin in doc and end in doc:
        head, rest = doc.split(begin, 1)
        tail = rest.split(end, 1)[1]
        open(md, 'w').write(head + begin + '\n' + '\n'.join(out) + '\n' + end + tail)
        print('findings.md updated', file=sys.stderr)
