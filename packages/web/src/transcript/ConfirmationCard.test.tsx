// The card of a call that needs the owner's confirmation, in the chat (task VM-3111).
import type { ConfirmationCard as Card } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  cardSettled,
  cardWaits,
  ConfirmationCard,
  confirmationBlocks,
  confirmationOutcome,
  timeLeft,
} from './ConfirmationCard.js';
import { requestsPanel, RequestsPanelBody } from './RequestsButton.js';

const inMinutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();

const card = (over: Partial<Card> = {}): Card => ({
  id: '01M97Z0000000000000000000A',
  actor: 'controller:global',
  operation: 'execNode',
  method: 'POST',
  path: '/nodes/pi/exec',
  hash: 'abc123def456',
  state: 'pending',
  created_at: inMinutes(-1),
  expires_at: inMinutes(119.5),
  finished_at: null,
  result: null,
  reason: null,
  run_id: '01M97Z0000000000000000000R',
  title: 'Confirm: Run a shell command on a node (pi)',
  context: '- Request hash: `abc123def456`',
  item_status: 'open',
  why: 'The disk is 97 % full.',
  exec: { command: 'journalctl --vacuum-size=200M', node: 'pi', as: 'host' },
  answer: null,
  asked_again_at: null,
  group: null,
  ...over,
});

const text = (c: Card) =>
  renderToString(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <ConfirmationCard card={c} />
      </QueryClientProvider>
    </MemoryRouter>,
  )
    .replace(/<!-- -->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');

const answered = (option: string, t: string | null = null) => ({ option, text: t, at: inMinutes(0) });

describe('confirmation card (VM-3111)', () => {
  it('waiting: command, node, user, why, time left, Approve and Reject', () => {
    const t = text(card());
    expect(t).toContain('Run a command as root on pi');
    expect(t).toContain('root on the host');
    expect(t).toContain('journalctl --vacuum-size=200M');
    expect(t).toContain('The disk is 97 % full.');
    expect(t).toContain('1 h 59 min left');
    expect(t).toContain('Approve and run as root');
    expect(t).toContain('Reject…');
    // Not root: no root wording anywhere.
    const user = text(card({ exec: { command: 'uptime', node: 'pi', as: 'node' }, why: null }));
    expect(user).toContain('node user, no root');
    expect(user).not.toContain('as root');
    expect(user).toContain('The session gave no reason.');
  });

  it('a long command is folded and says how long it is; another call shows the inbox title', () => {
    const long = 'echo x; '.repeat(100) + 'rm -rf /srv/old';
    const t = text(card({ exec: { command: long, node: 'pi', as: 'host' } }));
    expect(t).not.toContain('rm -rf /srv/old');
    expect(t).toContain(`Show the full command (${long.length} characters)`);
    expect(text(card({ exec: null, title: 'Confirm: Archive a project (shop)' }))).toContain(
      'Confirm: Archive a project (shop)',
    );
  });

  it('an answer given in the Inbox counts at once; then running, result with exit code and job link', () => {
    const approved = card({ answer: answered('approve') });
    expect(cardWaits(approved)).toBe(false);
    expect(text(approved)).toContain('approved Starting…');
    expect(text(approved)).not.toContain('Approve and run');
    const job = { status: 202, body: null, job_id: 'J1' };
    const running = card({ state: 'done', answer: answered('approve'), result: job });
    expect(confirmationOutcome(running)?.label).toBe('running');
    expect(cardSettled(running)).toBe(false);
    const failed = card({
      state: 'done',
      answer: answered('approve'),
      result: { ...job, job_status: 'failed', exit_code: 3, output_tail: 'no space left' },
    });
    expect(cardSettled(failed)).toBe(true);
    const t = text(failed);
    expect(t).toContain('failed Exit code 3');
    expect(t).toContain('Open job');
    expect(t).toContain('no space left');
  });

  it('rejected shows the reason; expired offers Ask again once', () => {
    expect(text(card({ state: 'rejected', answer: answered('reject', 'not during the backup') }))).toContain(
      'rejected not during the backup',
    );
    const expired = text(card({ state: 'expired', expires_at: inMinutes(-1) }));
    expect(expired).toContain('It was not executed.');
    expect(expired).toContain('Ask again');
    expect(expired).toContain('nothing runs without your approval');
    expect(expired).not.toContain('Approve');
    const asked = text(card({ state: 'expired', asked_again_at: inMinutes(0) }));
    expect(asked).toContain('Asked again');
    expect(asked).not.toContain('Tells the session');
    // Past its time but not swept yet: no Approve any more.
    expect(text(card({ expires_at: inMinutes(-0.1) }))).not.toContain('Approve');
  });

  it('time left; the transcript row and the header count', () => {
    expect(timeLeft(inMinutes(4.5), Date.now())).toBe('4 min left');
    expect(timeLeft(inMinutes(0.5), Date.now())).toBe('under a minute left');
    expect(confirmationBlocks([card()])[0]).toMatchObject({
      type: 'confirmation',
      key: 'chat-request-01M97Z0000000000000000000A',
    });
    const panel = requestsPanel([], Date.now(), [card(), card({ id: 'B', state: 'done' })]);
    expect([panel.count, panel.confirmations.length]).toEqual([1, 1]);
  });

  it('the requests panel tells calls of the same title apart by their command, else the reason (VM-3113)', () => {
    const exec = (command: string) => ({ command, node: 'pi', as: 'host' as const });
    const cards = [
      card({ id: 'A', exec: exec('journalctl --vacuum-size=200M') }),
      card({ id: 'B', exec: exec('set -e\n  apt-get update') }),
      card({ id: 'C', exec: null, title: 'Confirm: Prune memory (shop)', why: 'Old notes' }),
      card({ id: 'D', exec: null, title: 'Confirm: Archive a project (shop)', why: null }),
      card({ id: 'E', exec: null, title: 'Confirm: Remove a repo from a project (shop / lib (old))', why: null }),
    ];
    const now = Date.now();
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <RequestsPanelBody panel={requestsPanel([], now, cards)} now={now} onJump={() => Promise.resolve(true)} />
      </QueryClientProvider>,
    );
    const rows = [...html.matchAll(/<button[^>]*chat-requests-confirmation.*?<\/button>/gs)].map((m) =>
      m[0]
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    );
    expect(rows).toEqual([
      'Run a command as root on pi 1 h 59 min left journalctl --vacuum-size=200M',
      'Run a command as root on pi 1 h 59 min left set -e apt-get update',
      'Confirm: Prune memory 1 h 59 min left shop Old notes',
      // The target has its own line, which no long action cuts (VM-3115).
      'Confirm: Archive a project 1 h 59 min left shop',
      'Confirm: Remove a repo from a project 1 h 59 min left shop / lib (old)',
    ]);
  });
});
