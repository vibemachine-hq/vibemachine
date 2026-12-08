// The master log ring (task VM-892): pino lines as log lines, kept up to its size, redacted when read, followed.
import { describe, expect, it } from 'vitest';
import { MasterLogRing } from './master-log.js';

const line = (level: number, msg: string, extra: object = {}) =>
  JSON.stringify({ level, time: '2026-12-08T10:00:00.000Z', svc: 'vibem-master', pid: 1, msg, ...extra });

describe('MasterLogRing (VM-892)', () => {
  it('turns pino lines into log lines: level, time, message and the other fields', () => {
    const ring = new MasterLogRing();
    ring.stream.write(`${line(30, 'listening', { port: 3100 })}\n${line(40, 'slow request')}\n`);
    ring.push(line(50, 'push failed', { err: { message: 'boom' } }));
    ring.push(line(20, 'debug detail'));
    ring.push('plain text, not JSON');
    expect(ring.tail(10)).toEqual([
      { seq: 1, at: '2026-12-08T10:00:00.000Z', level: 'info', text: 'listening {"port":3100}' },
      { seq: 2, at: '2026-12-08T10:00:00.000Z', level: 'warn', text: 'slow request' },
      { seq: 3, at: '2026-12-08T10:00:00.000Z', level: 'error', text: 'push failed {"err":{"message":"boom"}}' },
      { seq: 4, at: '2026-12-08T10:00:00.000Z', level: 'info', text: 'debug detail' },
      expect.objectContaining({ seq: 5, level: 'info', text: 'plain text, not JSON' }),
    ]);
    expect(ring.tail(10, 'warn').map((l) => l.seq)).toEqual([2, 3]);
    expect(ring.tail(2).map((l) => l.seq)).toEqual([4, 5]);
  });

  it('keeps the newest lines, cuts long ones and redacts when read', () => {
    const secrets = new Set<string>();
    const ring = new MasterLogRing({
      keep: 3,
      redact: (t) => [...secrets].reduce((s, x) => s.split(x).join('[REDACTED]'), t),
    });
    for (let i = 1; i <= 5; i++) ring.push(line(30, `line ${i} token-abc`));
    ring.push(line(30, 'x'.repeat(5000)));
    secrets.add('token-abc');
    const lines = ring.tail(10);
    expect(lines.map((l) => l.seq)).toEqual([4, 5, 6]);
    expect(lines[0]!.text).toBe('line 4 [REDACTED]');
    expect(lines[2]!.text).toHaveLength(2000);
  });

  it('follows: the last lines, then new ones of the level; close ends every follow', async () => {
    const ring = new MasterLogRing();
    ring.push(line(30, 'one'));
    ring.push(line(40, 'two'));
    const out = ring.follow(1, 'warn');
    const got: string[] = [];
    out.on('data', (c: Buffer) => got.push(c.toString()));
    const ended = new Promise((r) => out.on('end', r));
    ring.push(line(30, 'info, filtered'));
    ring.push(line(50, 'three'));
    expect(ring.followers).toBe(1);
    ring.close();
    await ended;
    expect(
      got
        .join('')
        .split('\n')
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as { text: string }).text),
    ).toEqual(['two', 'three']);
    expect(ring.followers).toBe(0);
  });
});
