// The `smtp` (email) and `webhook` notification adapters (task VM-841) on the adapter contract (SPEC §17.44.9) and the
// notify facet contract:
//  - email against an in-process SMTP server (test/fake-smtp.ts: STARTTLS with a throwaway certificate, AUTH, a
//    recipient rule) in the normal gate, and live against the throwaway Mailpit of the integration test kit (runs
//    only, its SMTP port is not published):
//      node scripts/it-services.mjs run mailpit -- pnpm vitest run packages/master/test/notify-email-webhook.contract.test.ts
//  - the webhook against a local receiver that checks the signature itself and 503s first to exercise retries.
// Scenarios: ok = the right login / secret; missing_scopes = a recipient the server refuses; unauthorized = a wrong
// password / signing secret; unreachable = refused.
import { createHmac } from 'node:crypto';
import type { IntegrationConfig } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emailContent, SmtpIntegrationAdapter, smtpTarget } from '../src/integrations/notify-smtp.js';
import { buildMessage, encodeHeader, sendMail, smtpSession, SmtpError } from '../src/integrations/smtp-client.js';
import { WEBHOOK_ATTEMPTS, WebhookIntegrationAdapter, webhookSignature } from '../src/integrations/notify-webhook.js';
import { fakeSmtp, webhookReceiver, type FakeReceiver, type FakeSmtp } from './fake-smtp.js';
import { contractConfig, describeIntegrationAdapterContract, type ContractScenario } from './integration-contract.js';
import { describeNotifyFacetContract } from './notify-contract.js';

const USER = { name: 'vibem-mailer', password: 'smtp-password-not-real-0001' }; // secret-scan: allow (fake)
const WRONG = 'smtp-password-wrong-not-real-01'; // secret-scan: allow (fake)
const FROM = 'vibemachine@mail.example.com';
const TO = ['owner@mail.example.com'];

/** Nothing listens on port 1 (a free test port could be taken by the next test server). */
const unused = 1;
let smtp: FakeSmtp;
beforeAll(async () => {
  smtp = await fakeSmtp({ user: USER, domains: ['mail.example.com'], sender: FROM });
});
afterAll(() => smtp.close());

const mailKinds = { name: 'smtp', kinds: ['notify'] as const };
const mailConfig = (password: string, to = TO, port = smtp.port): IntegrationConfig =>
  contractConfig(mailKinds, password, {
    url: `smtp://${port === unused ? '127.0.0.1' : 'localhost'}:${port}`,
    settings: { from: FROM, to, allow_self_signed: true },
    auth: { method: 'basic', username: USER.name },
  });

// ── Email ──────────────────────────────────────────────────────────────────

describeIntegrationAdapterContract('smtp against an in-process SMTP server (STARTTLS, AUTH)', {
  setup(scenario: ContractScenario) {
    const adapter = new SmtpIntegrationAdapter({ timeoutMs: 5_000 });
    switch (scenario) {
      case 'ok':
        return { adapter, config: mailConfig(USER.password) };
      case 'missing_scopes':
        return {
          adapter,
          config: mailConfig(USER.password, [...TO, 'someone@elsewhere.example.org']),
          missing: { capability: 'send', scopes: ['rcpt:someone@elsewhere.example.org'] },
        };
      case 'unauthorized':
        return { adapter, config: mailConfig(WRONG) };
      case 'unreachable':
        return { adapter, config: mailConfig(USER.password, TO, unused) };
    }
  },
});

describeNotifyFacetContract('smtp against an in-process SMTP server', () => {
  const adapter = new SmtpIntegrationAdapter({ timeoutMs: 5_000 });
  return {
    channel: adapter.facets.notify(mailConfig(USER.password)),
    rejected: adapter.facets.notify(mailConfig(WRONG)),
    received: () =>
      Promise.resolve(
        smtp.mails.map((m) => ({ title: m.subject.replace(/^\[urgent\] /, ''), body: m.text, actions: [] })),
      ),
    secrets: [USER.password, WRONG],
  };
});

describe('smtp adapter and client (VM-841)', () => {
  it('sends over STARTTLS with a login: multipart text + HTML, escaped, encoded subject, link and options', async () => {
    const before = smtp.mails.length;
    const r = await new SmtpIntegrationAdapter().facets.notify(mailConfig(USER.password)).send({
      key: 'k1',
      title: 'Prüfung <now>',
      body: 'Line one & two\n.leading dot',
      urgency: 'high',
      url: 'https://vibemachine.example.com/inbox?item=k1',
      notes: ['Answer in VibeMachine (open the link).'],
      actions: [
        { id: 'a', label: 'Redis' },
        { id: 'b', label: 'Memory' },
      ],
    });
    expect(r).toMatchObject({ delivered: 1, failed: 0, refs: [expect.stringMatching(/^<.+@mail\.example\.com>$/)] });
    const m = smtp.mails[before]!;
    expect(m).toMatchObject({ from: FROM, to: TO, secure: true, subject: '[urgent] Prüfung <now>' });
    expect(m.text).toContain('Line one & two\n.leading dot');
    expect(m.text).toContain('Options: Redis · Memory');
    expect(m.text).toContain('Open in VibeMachine: https://vibemachine.example.com/inbox?item=k1');
    expect(m.html).toContain('<a href="https://vibemachine.example.com/inbox?item=k1">Prüfung &lt;now&gt;</a>');
    expect(m.html).toContain('Line one &amp; two');
    expect(m.raw).toMatch(/^X-VibeMachine-Key: k1$/m);
    expect(smtp.log).not.toContain(expect.stringContaining(USER.password));
  });

  it('test names the login and server; a refused sender misses from:; the password never shows', async () => {
    const a = new SmtpIntegrationAdapter({ timeoutMs: 5_000 });
    const ok = await a.test(mailConfig(USER.password));
    expect(ok).toMatchObject({ ok: true, identity: `vibem-mailer at localhost:${smtp.port} (starttls)` });
    const before = smtp.mails.length;
    const cfg = mailConfig(USER.password);
    const other = { ...cfg, settings: { ...cfg.settings, from: 'other@mail.example.com' } };
    const r = await a.test(other);
    expect(r.capabilities.find((c) => c.name === 'send')).toMatchObject({
      ok: false,
      missing_scopes: ['from:other@mail.example.com'],
    });
    expect(smtp.mails.length).toBe(before); // Test delivers nothing
    const bad = await a.health(mailConfig(WRONG));
    expect(bad).toMatchObject({ ok: false, revoked: true, error: expect.stringMatching(/rejected the login \(.*535/) });
    expect(JSON.stringify(bad)).not.toContain(WRONG);
  });

  it('implicit TLS, LOGIN-only auth and plain relays; STARTTLS required when asked; untrusted certificates refused', async () => {
    const tls = await fakeSmtp({ implicitTls: true, user: USER });
    try {
      const r = await sendMail(
        {
          host: 'localhost',
          port: tls.port,
          security: 'tls',
          username: USER.name,
          password: USER.password,
          ca: tls.cert,
        },
        { from: FROM, to: TO },
        (id) => buildMessage({ from: FROM, to: TO, subject: 's', text: 't', html: '<p>t</p>', messageId: id }),
      );
      expect(r.accepted).toEqual(TO);
      expect(tls.mails[0]).toMatchObject({ secure: true, subject: 's', text: 't' });
      // Not trusted and not allowed: refused.
      const err = await smtpSession({ host: 'localhost', port: tls.port, security: 'tls', timeoutMs: 3_000 }, () =>
        Promise.resolve(),
      ).catch((e: SmtpError) => e);
      expect(err).toBeInstanceOf(SmtpError);
      expect((err as SmtpError).stage).toBe('connect');
    } finally {
      await tls.close();
    }
    const plain = await fakeSmtp({ starttls: false });
    try {
      const err = await smtpSession({ host: '127.0.0.1', port: plain.port, security: 'starttls' }, () =>
        Promise.resolve(),
      ).catch((e: SmtpError) => e);
      expect(String(err)).toMatch(/does not offer STARTTLS/);
      const r = await sendMail(
        { host: '127.0.0.1', port: plain.port, security: 'none' },
        { from: FROM, to: TO },
        (id) => buildMessage({ from: FROM, to: TO, subject: 'relay', text: 'x', html: 'x', messageId: id }),
      );
      expect(r.accepted).toEqual(TO);
      expect(plain.mails[0]).toMatchObject({ secure: false, subject: 'relay' });
    } finally {
      await plain.close();
    }
  });

  it('a recipient the server refuses is reported; all refused fails', async () => {
    const ch = new SmtpIntegrationAdapter().facets.notify(
      mailConfig(USER.password, [...TO, 'x@elsewhere.example.org']),
    );
    expect(await ch.send({ key: 'k', title: 't', body: 'b', urgency: 'low' })).toMatchObject({
      delivered: 1,
      failed: 1,
    });
    const none = new SmtpIntegrationAdapter().facets.notify(mailConfig(USER.password, ['x@elsewhere.example.org']));
    await expect(none.send({ key: 'k', title: 't', body: 'b', urgency: 'low' })).rejects.toThrow(
      /refused every recipient/,
    );
  });

  it('targets and content helpers', () => {
    const base = { auth: { method: 'none', secret: null, username: null, extra: {} } as never };
    expect(
      smtpTarget({
        ...base,
        url: 'smtps://mail.example.com',
        settings: { from: FROM, to: 'a@x.example, b@x.example' },
      }),
    ).toMatchObject({
      options: { host: 'mail.example.com', port: 465, security: 'tls' },
      envelope: { to: ['a@x.example', 'b@x.example'] },
    });
    expect(smtpTarget({ ...base, url: 'smtp://mail.example.com', settings: { from: FROM, to: TO } })).toMatchObject({
      options: { port: 587, security: 'starttls' },
    });
    expect(smtpTarget({ ...base, url: 'https://mail.example.com', settings: {} })).toMatchObject({
      error: expect.stringMatching(/smtp:\/\//),
    });
    expect(smtpTarget({ ...base, url: 'smtp://m.example.com', settings: { from: FROM, to: ['nope'] } })).toMatchObject({
      error: expect.stringMatching(/not an email address/),
    });
    expect(encodeHeader('plain')).toBe('plain');
    expect(encodeHeader('Grüße')).toBe(`=?UTF-8?B?${Buffer.from('Grüße').toString('base64')}?=`);
    expect(
      emailContent({ key: 'k', title: 'T', body: 'x'.repeat(30_000), urgency: 'normal' }).text.length,
    ).toBeLessThan(20_200);
  });
});

const MAILPIT_URL = process.env.VIBEM_IT_MAILPIT_URL;
const MAILPIT_HOST = process.env.VIBEM_IT_MAILPIT_SMTP_HOST;
const MAILPIT_PORT = Number(process.env.VIBEM_IT_MAILPIT_SMTP_PORT);
if (MAILPIT_URL && MAILPIT_HOST && Number.isFinite(MAILPIT_PORT) && MAILPIT_PORT > 0) {
  const live = (to = TO): IntegrationConfig =>
    contractConfig(mailKinds, '', {
      url: `smtp://${MAILPIT_HOST}:${MAILPIT_PORT}`,
      settings: { from: FROM, to, security: 'none' },
      auth: { method: 'none', secret: null },
    });
  describeIntegrationAdapterContract('smtp live against Mailpit (scripts/it-services.mjs run mailpit)', {
    setup(scenario: ContractScenario) {
      const adapter = new SmtpIntegrationAdapter({ timeoutMs: 10_000 });
      if (scenario === 'ok') return { adapter, config: live() };
      if (scenario === 'unreachable') {
        const cfg = live();
        return { adapter, config: { ...cfg, url: `smtp://${MAILPIT_HOST}:1` } };
      }
      return null; // Mailpit accepts every login and recipient
    },
  });
  describeNotifyFacetContract('smtp live against Mailpit', () => ({
    channel: new SmtpIntegrationAdapter({ timeoutMs: 10_000 }).facets.notify(live()),
    async received() {
      const list = (await (await fetch(`${MAILPIT_URL}/api/v1/messages?limit=50`)).json()) as {
        messages: { ID: string; Subject: string }[];
      };
      const out = [];
      for (const m of [...list.messages].reverse()) {
        const full = (await (await fetch(`${MAILPIT_URL}/api/v1/message/${m.ID}`)).json()) as {
          Text: string;
          HTML: string;
        };
        out.push({ title: m.Subject.replace(/^\[urgent\] /, ''), body: full.Text, actions: [] });
      }
      return out;
    },
    secrets: [],
  }));
  it('Mailpit gets the HTML and text parts', async () => {
    await new SmtpIntegrationAdapter().facets.notify(live()).send({
      key: 'mp',
      title: 'Mailpit check',
      body: 'Body & more',
      urgency: 'normal',
      url: 'https://vibemachine.example.com/x',
    });
    const list = (await (
      await fetch(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent('subject:"Mailpit check"')}`)
    ).json()) as {
      messages: { ID: string }[];
    };
    const full = (await (await fetch(`${MAILPIT_URL}/api/v1/message/${list.messages[0]!.ID}`)).json()) as {
      Text: string;
      HTML: string;
      From: { Address: string };
    };
    expect(full.From.Address).toBe(FROM);
    expect(full.Text).toContain('Body & more');
    expect(full.HTML).toContain('Body &amp; more');
    expect(full.HTML).toContain('<a href="https://vibemachine.example.com/x">Mailpit check</a>');
  });
}

// ── Webhook ────────────────────────────────────────────────────────────────

const SECRET = 'webhook-signing-secret-not-real-0001'; // secret-scan: allow (fake)
const WRONG_SECRET = 'webhook-signing-secret-wrong-00001'; // secret-scan: allow (fake)
const hookKinds = { name: 'webhook', kinds: ['notify'] as const };
const hookConfig = (url: string, secret: string) => contractConfig(hookKinds, secret, { url });
const instant = { sleep: () => Promise.resolve() };

let receiver: FakeReceiver;
beforeAll(async () => {
  receiver = await webhookReceiver({ secret: SECRET });
});
afterAll(() => receiver.close());

describeIntegrationAdapterContract('webhook against a local signature-checking receiver', {
  setup(scenario: ContractScenario) {
    const adapter = new WebhookIntegrationAdapter(instant);
    switch (scenario) {
      case 'ok':
        return { adapter, config: hookConfig(receiver.url, SECRET) };
      case 'missing_scopes':
        return null; // a receiver has no scopes
      case 'unauthorized':
        return { adapter, config: hookConfig(receiver.url, WRONG_SECRET) };
      case 'unreachable':
        return { adapter, config: hookConfig(`http://127.0.0.1:${unused}/hook`, SECRET) };
    }
  },
});

describeNotifyFacetContract('webhook against a local signature-checking receiver', () => {
  const adapter = new WebhookIntegrationAdapter(instant);
  return {
    channel: adapter.facets.notify(hookConfig(receiver.url, SECRET)),
    rejected: adapter.facets.notify(hookConfig(receiver.url, WRONG_SECRET)),
    received: () =>
      Promise.resolve(
        receiver.received
          .filter((d) => d.event === 'notification')
          .map((d) => ({
            title: String(d.body.title),
            body: String(d.body.body),
            actions: (d.body.options as { label: string }[]).map((o) => o.label),
          })),
      ),
    secrets: [SECRET, WRONG_SECRET],
  };
});

describe('webhook adapter (VM-841)', () => {
  it('signs the payload; the receiver verifies it independently; the fields are documented', async () => {
    const r = await webhookReceiver({ secret: SECRET });
    try {
      const out = await new WebhookIntegrationAdapter(instant).facets.notify(hookConfig(r.url, SECRET)).send({
        key: '01M9ITEM00000000000000000A',
        title: 'Pick a cache',
        body: 'Redis or memory?',
        urgency: 'normal',
        url: 'https://vibemachine.example.com/inbox?item=01M9ITEM00000000000000000A',
        notes: ['Answer in VibeMachine (open the link).'],
        actions: [{ id: 'redis', label: 'Redis' }],
        project_id: '01M9PROJ00000000000000000A',
      });
      expect(r.received).toHaveLength(1);
      const d = r.received[0]!;
      expect(out.refs).toEqual([d.delivery]);
      expect(d.body).toEqual({
        event: 'notification',
        delivery: d.delivery,
        sent_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        key: '01M9ITEM00000000000000000A',
        title: 'Pick a cache',
        body: 'Redis or memory?',
        urgency: 'normal',
        url: 'https://vibemachine.example.com/inbox?item=01M9ITEM00000000000000000A',
        notes: ['Answer in VibeMachine (open the link).'],
        options: [{ id: 'redis', label: 'Redis' }],
        project_id: '01M9PROJ00000000000000000A',
      });
      // The documented scheme: HMAC-SHA256 over "<timestamp>.<body>", hex, prefixed.
      expect(webhookSignature('k', '1700000000', '{}')).toBe(
        `sha256=${createHmac('sha256', 'k').update('1700000000.{}').digest('hex')}`,
      );
    } finally {
      await r.close();
    }
  });

  it('retries 503 with the same delivery id, then succeeds; gives up after the attempts with a clear error', async () => {
    const flaky = await webhookReceiver({ secret: SECRET, failFirst: 2 });
    const down = await webhookReceiver({ secret: SECRET, status: 500 });
    const waits: number[] = [];
    const sleep = (ms: number) => (waits.push(ms), Promise.resolve());
    try {
      await new WebhookIntegrationAdapter({ sleep }).facets
        .notify(hookConfig(flaky.url, SECRET))
        .send({ key: 'k', title: 't', body: 'b', urgency: 'low' });
      expect(flaky.attempts.map((a) => a.status)).toEqual([503, 503, 204]);
      expect(new Set(flaky.attempts.map((a) => a.delivery)).size).toBe(1);
      expect(waits).toEqual([0, 0]); // Retry-After: 0
      const err = await new WebhookIntegrationAdapter({ sleep }).facets
        .notify(hookConfig(down.url, SECRET))
        .send({ key: 'k', title: 't', body: 'b', urgency: 'low' })
        .catch((e: Error) => e);
      expect(String(err)).toMatch(
        new RegExp(`answered 500: configured answer \\(.*/hooks/vibemachine, ${WEBHOOK_ATTEMPTS} attempts\\)`),
      );
      expect(waits.slice(2)).toEqual([1_000, 4_000]);
      // A refused signature is final: one attempt.
      const before = flaky.attempts.length;
      await new WebhookIntegrationAdapter({ sleep }).facets
        .notify(hookConfig(flaky.url, WRONG_SECRET))
        .send({ key: 'k', title: 't', body: 'b', urgency: 'low' })
        .catch(() => undefined);
      expect(flaky.attempts.length - before).toBe(1);
    } finally {
      await flaky.close();
      await down.close();
    }
  });

  it('test pings; a gone receiver is revoked; short secrets and non-http URLs are refused; no credential in errors', async () => {
    const gone = await webhookReceiver({ secret: SECRET, status: 410 });
    try {
      const a = new WebhookIntegrationAdapter(instant);
      expect(await a.test(hookConfig(receiver.url, SECRET))).toMatchObject({ ok: true });
      expect(receiver.received.at(-1)).toMatchObject({ event: 'ping' });
      expect(await a.health(hookConfig(gone.url, SECRET))).toMatchObject({
        ok: false,
        revoked: true,
        error: expect.stringMatching(/gone/),
      });
      expect(await a.test(hookConfig(receiver.url, 'short'))).toMatchObject({
        error: expect.stringMatching(/16 characters/),
      });
      expect(await a.test(hookConfig('ftp://x.example.com', SECRET))).toMatchObject({
        error: expect.stringMatching(/http/),
      });
      const withCreds = await a.test(hookConfig(`http://user:pw-in-url@127.0.0.1:${unused}/h?token=q-secret`, SECRET));
      expect(JSON.stringify(withCreds)).not.toMatch(/pw-in-url|q-secret/);
    } finally {
      await gone.close();
    }
  });
});
