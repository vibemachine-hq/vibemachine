/**
 * Test helpers (task 65): recorded provider fixtures of `@vibem/agent-adapters` turned into a stored transcript the
 * way the node and master do it (one entry per output line, the adapter's events, the raw line). Used by tests only;
 * the adapters are imported from source because the web package does not depend on them.
 */
import type { AgentEvent } from '@vibem/shared';
import { ClaudeCodeAdapter } from '../../../agent-adapters/src/claude.js';
import { CodexAdapter } from '../../../agent-adapters/src/codex.js';
import claudeLimit from '../../../agent-adapters/test/fixtures/claude/usage-limit.jsonl?raw';
import claudeTool from '../../../agent-adapters/test/fixtures/claude/tool-call.jsonl?raw';
import codexAuth from '../../../agent-adapters/test/fixtures/codex/auth-failed.jsonl?raw';
import codexRecorded from '../../../agent-adapters/test/fixtures/codex/recorded-tool-call.jsonl?raw';
import codexTool from '../../../agent-adapters/test/fixtures/codex/tool-call.jsonl?raw';
import { emptyFacts, foldRaw, type RawFacts, type TranscriptItem } from './model.js';

export const FIXTURES = { claudeTool, claudeLimit, codexTool, codexRecorded, codexAuth };

export const AT = '2026-11-25T09:35:38.000Z';
const NOW = new Date('2026-11-25T10:00:00Z');

/** A fixture as the master stores it: every line with its seq and the adapter's events. */
export function transcriptOf(
  jsonl: string,
  parse: (line: string) => AgentEvent[],
): { items: TranscriptItem[]; facts: RawFacts; lines: { seq: number; at: string; line: string }[] } {
  const lines = jsonl
    .split('\n')
    .filter((l) => l.trim())
    .map((line, i) => ({ seq: i + 1, at: AT, line }));
  const items = lines
    .map((l) => ({ seq: l.seq, at: l.at, events: parse(l.line) as unknown as TranscriptItem['events'] }))
    .filter((e) => e.events.length > 0);
  const facts = emptyFacts();
  for (const l of lines) foldRaw(facts, l.seq, l.at, l.line);
  return { items, facts, lines };
}

export function claudeFixture(jsonl: string = claudeTool) {
  const adapter = new ClaudeCodeAdapter({ now: () => NOW });
  return transcriptOf(jsonl, (l) => adapter.parse(l));
}

export function codexFixture(jsonl: string = codexTool) {
  const adapter = new CodexAdapter({ now: () => NOW });
  return transcriptOf(jsonl, (l) => adapter.parse(l));
}

/** A long synthetic transcript of `events` events (messages, tool calls with edits and results, usage). */
export function syntheticTranscript(events: number): { items: TranscriptItem[]; facts: RawFacts } {
  const items: TranscriptItem[] = [];
  const facts = emptyFacts();
  for (let seq = 1; items.length < events; seq++) {
    const ev = syntheticEvent(seq);
    items.push({ seq, at: AT, events: [ev] });
    if (ev.kind === 'tool') {
      facts.callIds.set(seq, [`t${seq}`]);
      facts.results.set(`t${seq}`, { ok: seq % 20 !== 1, text: `output of step ${seq}\n`, images: [] });
    }
  }
  return { items, facts };
}

function syntheticEvent(seq: number): TranscriptItem['events'][number] {
  switch (seq % 7) {
    case 0:
      return {
        kind: 'text',
        text: `Step ${seq}: checked the **checkout** flow.\n\n- VAT per country\n- \`pnpm test\` green`,
      };
    case 1:
      return { kind: 'tool', name: 'Bash', input: { command: `pnpm vitest run src/step-${seq}.test.ts` } };
    case 2:
      return {
        kind: 'tool',
        name: 'Edit',
        input: { file_path: `src/f${seq}.ts`, old_string: `const v = ${seq};`, new_string: `const v = ${seq + 1};` },
      };
    case 3:
      return { kind: 'tool', name: 'Read', input: { file_path: `src/f${seq}.ts` } };
    case 4:
      return {
        kind: 'usage',
        model: 'claude-opus-5-5',
        usage: { input: 1200, output: 300, cache_read: 9000, cache_write: 0, requests: 1 },
      };
    case 5:
      return { kind: 'text', text: `Looking at \`src/f${seq}.ts\` next.` };
    default:
      return { kind: 'tool', name: 'Grep', input: { pattern: `step${seq}`, path: 'src' } };
  }
}
