#!/usr/bin/env node
// VM-1598 design tool: prints the README tables from measure.mjs's measurements.json.
//   node table.mjs <measurements.json> [breakdown]
import { readFileSync } from 'node:fs';
const [file, mode] = process.argv.slice(2);
const d = JSON.parse(readFileSync(file, 'utf8'));
const vps = ['448x998', '448x920', '412x915', '390x844'];
if (mode === 'breakdown') {
  for (const [screen, byVp] of Object.entries(d)) {
    const m = byVp['448x998'];
    if (!m) continue;
    const parts = [
      ...m.shell.map((s) => `${s.what.startsWith('Scheduler') ? 'scheduler banner' : s.what.startsWith('VibeMachine') || s.h < 60 ? 'app bar' : s.what.slice(0, 20)} ${s.h}`),
      ...m.page.map((p) => `${p.what.slice(0, 32)} ${p.h}`),
      `gaps/padding ${m.pageGaps}`,
      m.bottomBar ? `composer ${m.bottomBar}` : null,
      m.bottomNav ? `bottom nav ${m.bottomNav}` : null,
    ].filter(Boolean);
    console.log(`| ${screen} | ${m.contentTop} | ${parts.join(' · ')} |`);
  }
} else {
  console.log(`| Screen | ${vps.map((v) => `${v} chrome px · content % · items`).join(' | ')} | 448x998 after scroll |`);
  console.log(`|---|${vps.map(() => '---').join('|')}|---|`);
  for (const [screen, byVp] of Object.entries(d)) {
    const cells = vps.map((v) => {
      const m = byVp[v];
      if (!m) return '–';
      const items = m.itemsTotal ? ` · ${m.itemsFull}/${m.itemsTotal}` : '';
      return `${m.vh - m.contentPx} · **${m.contentPct} %**${items}`;
    });
    const s = byVp['448x998']?.scrolled;
    console.log(`| ${screen} | ${cells.join(' | ')} | ${s ? `${s.contentPct} %${s.mainScrolls ? '' : ' (no page scroll)'}` : '–'} |`);
  }
}
