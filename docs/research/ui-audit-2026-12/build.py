#!/usr/bin/env python3
"""Helpers to turn reviewer findings into task items. Usage inside other scripts."""
import json, os, re
VAR = {'light-d': '1280 light', 'dark-d': '1280 dark', 'light-p': '390 light', 'dark-p': '390 dark', 'light-wide': '1920 light', 'dark-wide': '1920 dark'}
def variants(f):
    return ', '.join(VAR.get(v, v) for v in f.get('variants', []))
def shotname(path, prefix):
    b = os.path.basename(path).rsplit('.', 1)[0]
    m = re.search(r'/audit(-empty)?/(light|dark)-(d|p|wide)/', path)
    tag = f"{'empty-' if m and m.group(1) else ''}{m.group(2)}-{m.group(3)}" if m else os.path.basename(os.path.dirname(path))
    return f"{prefix}-{b}-{tag}"[:80]
def bug(f, milestone, labels, acc, title=None, priority=None, extra=''):
    d = (f"Screen: {f['screen']} — `{f['path']}` (UI audit VM-350). Seen at: {variants(f)}.\n\n"
         f"**What is wrong**: {f['wrong']}\n\n**Expected**: {f['expected']}\n\n")
    if f.get('cause'): d += f"**Likely cause**: {f['cause']}\n\n"
    d += extra
    d += f"Acceptance: {acc}\n"
    pfx = re.sub(r'[^a-z0-9]+', '-', (title or f['title']).lower())[:30].strip('-')
    return {'title': title or f['title'], 'type': 'bug', 'priority': priority or f['priority'], 'milestone': milestone,
            'labels': labels, 'description': d, 'acc': [acc],
            'shots': [[s, shotname(s, pfx)] for s in f['screenshots'] if os.path.exists(s)][:4]}
def checklist(title, screen, path, items, milestone, labels, acc, priority=3, intro='', expected=''):
    d = f"Screen: {screen} — `{path}` — cosmetic checklist (UI audit VM-350).\n\n" + intro
    shots = []
    for f in items:
        d += f"- [ ] **{f['title']}** ({variants(f)}): {f['wrong']} Expected: {f['expected']}"
        if f.get('cause'): d += f" Cause: {f['cause']}."
        d += "\n"
        pfx = re.sub(r'[^a-z0-9]+', '-', f['title'].lower())[:24].strip('-')
        for s in f['screenshots'][:2]:
            if os.path.exists(s) and s not in [x[0] for x in shots]: shots.append([s, shotname(s, pfx)])
    d += "\n" + expected + f"Acceptance: {acc}\n"
    return {'title': title, 'type': 'bug', 'priority': priority, 'milestone': milestone, 'labels': labels,
            'description': d, 'acc': [acc], 'shots': shots[:8]}
