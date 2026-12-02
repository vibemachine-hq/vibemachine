import json, glob, re, sys
p = '/home/agent/.local/share/vibemachine/node-prod/workspaces/vibe-machine/sessions/01M8TB1F4AA8GTV1ZHTZN23QY2/ws/docs/research/UI-AUDIT-2026-12.md'
s = open(p).read()
table_end = s.index('\n## Coverage')
existing = set(re.findall(r'\| (VM-\d+) \|', s))
n = max(int(x) for x in re.findall(r'^\| (\d+) \|', s, re.M))
rows = ''
for f in sys.argv[1:]:
    screen = None
    for it in json.load(open(f)):
        if not it.get('key') or it['key'] in existing: continue
        n += 1
        scr = it.get('screen') or re.match(r'Screen: ([^—`]+)', it['description']).group(1).strip()
        kind = ('cosmetics' if 'cosmetic' in it['title'].lower() or 'polish' in it['labels'] else 'bug') + f" P{it['priority']}"
        t = it['title'].replace('|', '/')
        t = re.sub(r'\s*\(cosmetics\)$', '', t)
        rows += f"| {n} | {scr} | {t} | {kind} | {it['key']} |\n"
s = s[:table_end].rstrip('\n') + '\n' + rows + s[table_end:]
open(p, 'w').write(s)
print(rows)
