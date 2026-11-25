// Input hygiene found by the testing session 2026-11-25 (5): free-text names/titles accept control characters
// (task 125). Names are printed one per line by the CLI and read in terminals by agents and the owner.
import { ApiTokenCreate, BodyText, InboxAnswerRequest, InboxCreate, NameText, TitleText } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { PasswordHasher } from '../src/auth/password.js';
import { AuthService } from '../src/auth/service.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

const fakeHasher: PasswordHasher = {
  hash: async (p) => `fake:${p}`,
  verify: async (h, p) => h === `fake:${p}`,
};

const CONTROL = ['a\u0000b', 'a\nb', 'a\rb', '\u001b[2Jcleared', 'bell\u0007', 'c1\u009bx'];

let mdb: MasterDatabase;
let app: FastifyInstance | undefined;

beforeEach(() => {
  mdb = memoryDb();
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  mdb.close();
});

describe('free-text control characters (task 125)', () => {
  it('accepts printable Unicode names and multi-line bodies (control)', () => {
    expect(NameText.safeParse('Проєкт 😀 #1').success).toBe(true);
    expect(TitleText.safeParse('Fix the «login» page').success).toBe(true);
    expect(BodyText.safeParse('line 1\n\tline 2\r\n').success).toBe(true);
    expect(ApiTokenCreate.safeParse({ scope: 'owner', name: 'ci token' }).success).toBe(true);
  });

  it('rejects control characters in names and titles (task 125)', () => {
    for (const s of CONTROL) {
      expect(NameText.safeParse(s).success, JSON.stringify(s)).toBe(false);
      expect(TitleText.safeParse(s).success, JSON.stringify(s)).toBe(false);
      expect(ApiTokenCreate.safeParse({ scope: 'owner', name: s }).success, JSON.stringify(s)).toBe(false);
    }
  });

  // Testing session 2026-11-25 (9): POST /inbox accepted ESC/NUL in options → 201.
  it('rejects control characters in inbox options, default, gate and answers (task 190)', () => {
    for (const s of CONTROL) {
      const opt = (o: object) => ({ type: 'question', title: 'q', options: [{ key: 'a', label: 'A', ...o }] });
      expect(InboxCreate.safeParse(opt({ key: s })).success, `key ${JSON.stringify(s)}`).toBe(false);
      expect(InboxCreate.safeParse(opt({ label: s })).success, `label ${JSON.stringify(s)}`).toBe(false);
    }
    expect(
      InboxCreate.safeParse({
        type: 'question',
        title: 'q',
        options: [{ key: 'a', label: 'A', description: '\u001b[2J' }],
      }).success,
    ).toBe(false);
    expect(InboxCreate.safeParse({ type: 'approval', title: 'q', gate: 'deploy\u001b[2J' }).success, 'gate').toBe(
      false,
    );
    expect(InboxAnswerRequest.safeParse({ text: 'ok\u001b[2J' }).success, 'answer text').toBe(false);
    expect(InboxAnswerRequest.safeParse({ option: 'a\u0000' }).success, 'answer option').toBe(false);
    expect(InboxAnswerRequest.safeParse({ text: 'line 1\nline 2' }).success, 'multi-line answer').toBe(true);
    expect(
      InboxCreate.safeParse({
        type: 'question',
        title: 'q',
        options: [{ key: 'a', label: 'A', description: 'multi\nline' }],
        default: 'a',
      }).success,
    ).toBe(true);
  });

  it('rejects terminal escape sequences in long bodies (task 125)', () => {
    expect(BodyText.safeParse('\u001b[2J\u001b[Hfake prompt').success).toBe(false);
    expect(BodyText.safeParse('nul\u0000').success).toBe(false);
  });

  it('POST /tokens rejects a control character in the name with 400 (task 125)', async () => {
    const env = loadEnv({ VIBEM_ROLE: 'master', VIBEM_TRUSTED_CIDRS: '127.0.0.1/32' });
    const auth = new AuthService({ repos: mdb.repos, hasher: fakeHasher, trustedCidrs: env.trustedCidrs });
    app = await buildApp({ env, logger: pino({ level: 'silent' }), db: mdb, auth });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tokens',
      remoteAddress: '127.0.0.1',
      payload: { scope: 'owner', name: 'ok\u001b]0;pwned\u0007' },
    });
    expect(res.statusCode).toBe(400);
  });
});
