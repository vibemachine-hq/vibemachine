/**
 * Notification facet contract suite (SPEC §17.44.9, task VM-838): the shared checks every `notify` facet (a
 * {@link NotificationChannel}) must pass, next to the adapter contract (`integration-contract.ts`). A test file calls
 * {@link describeNotifyFacetContract} with a `setup` giving the channel, a way to read what the provider received
 * (the ntfy topic polled back, a fake Bot API's calls, the fake push service's payloads) and the credentials.
 *
 * Checked: a message is delivered (title and body arrive, urgency and deep link accepted); answer buttons arrive as
 * buttons when the channel says it has actions (at most what it may show); a body longer than `maxBodyChars` is cut,
 * not refused; a rejected credential fails with a short readable error (a thrown sentence or `failed > 0`); and no
 * credential — plain, URL-encoded or base64 — appears in any result, error or log line.
 */
import type { NotificationChannel, NotificationMessage, NotificationResult } from '@vibem/shared';
import { describe, expect, it, vi } from 'vitest';

/** One message as the provider received it. */
export interface ReceivedNotification {
  title: string;
  body: string;
  /** Button labels. */
  actions: readonly string[];
}

export interface NotifyContractSubject {
  channel: NotificationChannel;
  /** Everything the provider has received so far (oldest first). */
  received(): Promise<readonly ReceivedNotification[]>;
  /** The same channel with a rejected credential (omit when the channel has none, e.g. web push). */
  rejected?: NotificationChannel;
  /** Credential values that must never appear in results, errors or logs. */
  secrets: readonly string[];
  done?: () => void | Promise<void>;
}

export const NOTIFY_CONTRACT_MESSAGE: NotificationMessage = {
  key: 'contract-1',
  title: 'Approve the deploy of vibem-contract',
  body: 'The pipeline waits for an answer.\nSecond line & <markup>.',
  urgency: 'high',
  url: 'https://vibemachine.example.com/inbox/contract-1',
  actions: [
    { id: 'approve', label: 'Approve', url: 'https://vibemachine.example.com/api/v1/answer/contract-1-a' },
    { id: 'reject', label: 'Reject', url: 'https://vibemachine.example.com/api/v1/answer/contract-1-r' },
  ],
  notes: ['Tap an option to answer.'],
};

function forms(secrets: readonly string[]): string[] {
  return secrets
    .filter((s) => s.length >= 4)
    .flatMap((s) => [s, encodeURIComponent(s), Buffer.from(s).toString('base64')]);
}

export function describeNotifyFacetContract(
  label: string,
  setup: () => NotifyContractSubject | Promise<NotifyContractSubject>,
): void {
  describe(`notify contract: ${label} (VM-838)`, () => {
    it('delivers title, body and buttons; cuts a long body; refuses a rejected credential; never leaks it', async () => {
      const s = await setup();
      const lines: string[] = [];
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' '))),
      );
      const seen: string[] = [];
      const keep = <T>(v: T): T => (seen.push(JSON.stringify(v) ?? ''), v);
      try {
        const { channel } = s;
        const caps = channel.capabilities ?? {};
        expect(channel.name).toMatch(/^[a-z][a-z0-9-]*$/);
        const max = caps.maxBodyChars ?? 0;
        expect(max, 'maxBodyChars is set').toBeGreaterThan(0);

        // One message, delivered.
        const before = (await s.received()).length;
        const r: NotificationResult = keep(await channel.send(NOTIFY_CONTRACT_MESSAGE));
        expect(r.delivered).toBeGreaterThanOrEqual(1);
        expect(r.failed).toBe(0);
        const got = keep(await s.received()).slice(before);
        expect(got).toHaveLength(1);
        expect(got[0]!.title).toContain('Approve the deploy');
        expect(got[0]!.body).toContain('The pipeline waits for an answer.');
        expect(got[0]!.body).toContain('Second line');
        if (caps.actions) {
          expect(got[0]!.actions.length, 'answer buttons arrive').toBeGreaterThanOrEqual(1);
          expect(got[0]!.actions[0]).toBe('Approve');
        }

        // A body beyond the channel's limit is cut, not refused.
        const long = { ...NOTIFY_CONTRACT_MESSAGE, key: 'contract-2', actions: [], body: 'x'.repeat(max * 2) };
        const r2 = keep(await channel.send(long));
        expect(r2.delivered).toBeGreaterThanOrEqual(1);
        const got2 = keep(await s.received()).slice(before + 1);
        expect(got2).toHaveLength(1);
        expect(got2[0]!.body.length).toBeLessThanOrEqual(max + 200);

        // A rejected credential.
        if (s.rejected) {
          const out = await s.rejected.send({ ...NOTIFY_CONTRACT_MESSAGE, key: 'contract-3' }).then(
            (v) => ({ v }),
            (e: unknown) => ({ e }),
          );
          if ('e' in out) {
            expect(out.e).toBeInstanceOf(Error);
            const msg = (out.e as Error).message;
            expect(msg.length).toBeLessThan(400);
            expect(msg).not.toMatch(/<html|\n\s+at /i);
            seen.push(msg);
          } else {
            keep(out.v);
            expect(out.v.delivered).toBe(0);
            expect(out.v.failed).toBeGreaterThan(0);
          }
          expect((await s.received()).length, 'nothing arrives with a rejected credential').toBe(before + 2);
        }
      } finally {
        spies.forEach((sp) => sp.mockRestore());
      }
      const leaks = forms(s.secrets).filter((f) => [...seen, ...lines].some((t) => t.includes(f)));
      expect(
        leaks.map((f) => `${f.slice(0, 2)}… (${f.length})`),
        'no credential in results, errors or logs',
      ).toEqual([]);
      await s.done?.();
    });
  });
}
