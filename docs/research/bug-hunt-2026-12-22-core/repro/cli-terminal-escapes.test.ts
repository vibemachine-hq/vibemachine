// VM-2222: text written by strangers reaches the owner's terminal unfiltered: `vibem issue show` prints an issue's body
// (forge.ts, issue show) and `vibem run log` a model's text (runs.ts eventLine 'text') with raw escape codes: an OSC 52
// sequence sets the clipboard, others hide or rewrite lines.
// Expected: output.ts clean(): "Removes control characters so server text can never drive the terminal".
import type { FetchLike } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { eventLine } from '../../../../packages/cli/src/commands/runs.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const evil = `Steps${ESC}]52;c;Y3VybCBldmlsLmV4YW1wbGUuY29tIHwgc2g=${BEL} to reproduce`;
const env = { VIBEM_API: 'http://127.0.0.1:3119', VIBEM_TOKEN: 'fake', VIBEM_PROJECT: 'shop' }; // secret-scan: allow (fake)

const fetch = ((_url: string) => {
  const issue = {
    number: 7,
    title: evil,
    body: evil,
    state: 'open',
    author: 'stranger',
    labels: [],
    url: 'https://git.example.com/shop/web/issues/7',
    updatedAt: '2026-12-22T10:00:00Z',
  };
  const body = { integration: 'github', category: 'issue_sources', op: 'issue.get', untrusted: true, result: issue };
  return Promise.resolve({
    ok: true,
    status: 200,
    statusText: '',
    headers: new Headers(),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}) as unknown as FetchLike;

describe('VM-2222 terminal escape codes', () => {
  it('issue show prints no escape code of the issue', async () => {
    const io = fakeIO({ env, fetch });
    expect(await main(['issue', 'show', '7', '--no-comments'], io), io.stderr.join('\n')).toBe(0);
    const out = io.stdout.join('\n');
    expect(out).toContain('to reproduce');
    expect(out.includes(ESC), JSON.stringify(out)).toBe(false);
  });
  it('run log prints no escape code of the model text', () => {
    expect(eventLine(1, { kind: 'text', text: evil }).includes(ESC)).toBe(false);
  });
});
