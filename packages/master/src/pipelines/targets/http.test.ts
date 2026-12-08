/** The http pipeline target (task VM-848) against a local HTTP server on a test port. */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { PipelineStep } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stepContext } from '../../../test/pipeline-step-context.js';
import { freeTestPort } from '../../../test/ports.js';
import { HttpTarget } from './http.js';

let server: Server;
let base: string;
// A vault value the answer echoes right at the 4 KiB cut (VM-1272). secret-scan: allow
const CUT_SECRET = 'hook-secret-q7Lm2Xv9Rt4Wz8Kp'; // secret-scan: allow (fake)
let seen: { method: string; url: string; headers: IncomingMessage['headers']; body: string }[] = [];

beforeAll(async () => {
  const port = await freeTestPort();
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://192.0.2.1/elsewhere' }).end();
      } else if (req.url === '/secret-at-cut') {
        res.writeHead(200).end(`${'x'.repeat(4090)}${CUT_SECRET}${'z'.repeat(100)}`);
      } else if (req.url === '/big') {
        res.writeHead(200).end('x'.repeat(10_000));
      } else if (req.url === '/slow') {
        setTimeout(() => res.writeHead(200).end('late'), 3000);
      } else if (req.url?.startsWith('/missing')) {
        res.writeHead(503).end('down for maintenance');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      }
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  base = `http://127.0.0.1:${port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const step = (http: Record<string, unknown>): PipelineStep =>
  ({ name: 'notify', target: { http: { url: `${base}/`, ...http } } }) as PipelineStep;

describe('HttpTarget', () => {
  it('fills placeholders for their position, sends secret headers and logs status and answer', async () => {
    seen = [];
    const ctx = stepContext(
      step({
        method: 'POST',
        url: `${base}/hook/{{vars.ENV}}?ref={{trigger.ref}}&img={{steps.build.outputs.image}}`,
        headers: { Authorization: { secret: 'HOOK_TOKEN' }, 'X-Env': '{{vars.ENV}}' },
        body: { text: 'deployed {{steps.build.outputs.image}} to {{vars.ENV}}', n: 1 },
        expect_status: [200, 201],
      }),
      {
        env: { ENV: 'prod/eu & "x"' },
        outputs: { build: { image: 'web:1.2 "q"' } },
        secrets: { HOOK_TOKEN: 'Bearer hook-token-1' }, // secret-scan: allow (fake)
        run: { trigger: { type: 'tag', event_seq: 4, ref: 'refs/tags/v1', sha: 'abc', data: {} } },
      },
    );
    const res = await new HttpTarget().run(ctx);
    expect(res).toEqual({ exit_code: 0, output: 'status=200\n' });
    const req = seen[0]!;
    expect(req.method).toBe('POST');
    expect(req.url).toBe(
      `/hook/${encodeURIComponent('prod/eu & "x"')}?ref=${encodeURIComponent('refs/tags/v1')}&img=${encodeURIComponent('web:1.2 "q"')}`,
    );
    expect(req.headers.authorization).toBe('Bearer hook-token-1'); // secret-scan: allow (fake)
    expect(req.headers['x-env']).toBe('prod/eu & "x"');
    expect(req.headers['content-type']).toBe('application/json');
    expect(JSON.parse(req.body)).toEqual({ text: 'deployed web:1.2 "q" to prod/eu & "x"', n: 1 });
    expect(ctx.logged()).toContain('HTTP 200');
    expect(ctx.logged()).toContain('{"ok":true}');
    // The query is not logged (it may carry values).
    expect(ctx.logged()).not.toContain('ref=');
  });

  it('a string body is JSON-escaped; an unexpected status fails; redirects are not followed', async () => {
    seen = [];
    const json = stepContext(
      step({ method: 'PUT', body: '{"v": "{{vars.V}}"}', headers: { 'Content-Type': 'application/json' } }),
      {
        env: { V: 'a"b\nc' },
      },
    );
    await new HttpTarget().run(json);
    expect(JSON.parse(seen[0]!.body)).toEqual({ v: 'a"b\nc' });

    const down = stepContext(step({ url: `${base}/missing` }));
    // The error names the status (VM-1252).
    expect(await new HttpTarget().run(down)).toEqual({
      exit_code: 1,
      output: 'status=503\n',
      error: 'HTTP 503, expected 200',
    });
    expect(down.logged()).toContain('HTTP 503 Service Unavailable — expected 200');
    expect(down.logged()).toContain('down for maintenance');

    const redirect = stepContext(step({ url: `${base}/redirect` }));
    expect(await new HttpTarget().run(redirect)).toMatchObject({ exit_code: 1 });
    expect(redirect.logged()).toContain('(redirect to http://192.0.2.1/elsewhere not followed)');
    expect(seen.map((s) => s.url)).not.toContain('/elsewhere');
  });

  it('redacts the answer before its 4 KiB cut: no part of a secret crossing the cut is logged (VM-1272)', async () => {
    const ctx = stepContext(step({ url: `${base}/secret-at-cut` }), { secrets: { HOOK: CUT_SECRET } });
    await new HttpTarget().run(ctx);
    expect(ctx.logged()).toContain('x'.repeat(4090));
    expect(ctx.logged()).not.toContain(CUT_SECRET.slice(0, 4));
    expect(ctx.logged()).toContain('answer cut at 4 KiB');
  });

  it('logs at most 4 KiB of the answer; times out; aborts; refuses bad values', async () => {
    const big = stepContext(step({ url: `${base}/big` }));
    await new HttpTarget().run(big);
    expect(big.logged()).toContain('x'.repeat(4096));
    expect(big.logged()).not.toContain('x'.repeat(4097));
    expect(big.logged()).toContain('answer cut at 4 KiB');

    await expect(new HttpTarget().run(stepContext(step({ url: `${base}/slow`, timeout_seconds: 1 })))).rejects.toThrow(
      'no answer within 1 s',
    );
    const cancelled = stepContext(step({ url: `${base}/slow` }));
    setTimeout(() => cancelled.abort(), 100);
    await expect(new HttpTarget().run(cancelled)).rejects.toThrow('aborted');

    await expect(
      new HttpTarget().run(stepContext(step({ headers: { 'X-A': '{{vars.A}}' } }), { env: { A: 'x\r\nInjected: 1' } })),
    ).rejects.toThrow('header X-A: the value has a line break');
    await expect(new HttpTarget().run(stepContext(step({ url: `${base}/{{vars.NOPE}}` })))).rejects.toThrow(
      'placeholder {{vars.NOPE}} has no value in this run',
    );
    await expect(new HttpTarget().run(stepContext(step({ method: 'GET', body: 'x' })))).rejects.toThrow(
      'a GET request takes no body',
    );
    const closed = await freeTestPort();
    await expect(new HttpTarget().run(stepContext(step({ url: `http://127.0.0.1:${closed}/` })))).rejects.toThrow(
      'the request failed: ECONNREFUSED',
    );
    expect(new HttpTarget().validate(step({ via_node: 'pi' }))).toEqual([
      'via_node: this master has no node transport',
    ]);
  });
});
