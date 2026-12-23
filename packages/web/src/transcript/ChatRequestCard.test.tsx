import type { ChatRequest } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatRequestCard, chatRequestBlocks } from './ChatRequestCard.js';
import { secretAnswerBody } from './SecretRequestCard.js';
import { mergeByTime } from './owner.js';
import type { Block } from './model.js';
import { answerBody, answerNote } from './chatRequestParts.js';
import { ComposerNoteProvider } from './composerNote.js';

const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  id: '01M96Z0000000000000000000A',
  project_id: '01M96Z0000000000000000000P',
  run_id: '01M96Z0000000000000000000R',
  kind: 'text',
  spec: { title: 'Which region?', text: 'For the **deploy**.', options: ['eu-west', 'us-east'] },
  state: 'pending',
  answer: null,
  summary: null,
  resolved_by: null,
  delivered_to: null,
  created_by: 'controller:01M96Z0000000000000000000P',
  created_at: '2026-12-06T12:00:00.000Z',
  resolved_at: null,
  expires_at: '2026-12-13T12:00:00.000Z',
  ...over,
});

const render = (r: ChatRequest) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <ChatRequestCard request={r} />
    </QueryClientProvider>,
  );

describe('chat request card (task VM-994)', () => {
  it('a pending request is a window: title, context, quick answers, a free answer, Dismiss', () => {
    const html = render(req());
    expect(html).toContain('data-state="pending"');
    expect(html).toContain('Request from the controller');
    expect(html).toContain('data-asks="true"');
    expect(html).toContain('border-ac');
    expect(html).toContain('Which region?');
    expect(html).toContain('deploy');
    expect(html).toContain('aria-label="Quick answers"');
    expect(html).toContain('>eu-west<');
    expect(html).toContain('aria-label="Answer: Which region?"');
    expect(html).toContain('Or write your own answer…');
    expect(html).toContain('Send answer');
    expect(html).toContain('Dismiss');
    // VM-1083: a quick answer is never wider than the card; the full text is its tooltip.
    expect(html).toMatch(/<button[^>]*title="eu-west"[^>]*class="[^"]*max-w-full/);
  });

  it('afterwards one line: the answer, or why there is none', () => {
    const answered = render(req({ state: 'answered', answer: { text: 'eu-west' }, summary: 'eu-west' }));
    expect(answered).toContain('data-state="answered"');
    expect(answered).toContain('answered: eu-west');
    expect(answered).not.toContain('Send answer');
    expect(render(req({ state: 'expired', summary: 'expired unanswered' }))).toContain('expired: expired unanswered');
  });

  it('sits in the transcript at the time it was asked', () => {
    const msg = (at: string, text: string): Block => ({ type: 'message', key: at, seq: 1, at, text });
    const blocks = mergeByTime(
      [msg('2026-12-06T11:59:00.000Z', 'before'), msg('2026-12-06T12:01:00.000Z', 'after')],
      chatRequestBlocks([req()]),
    );
    expect(blocks.map((b) => b.type)).toEqual(['message', 'chat_request', 'message']);
  });
});

describe('secret window (task VM-995)', () => {
  const secretReq = (over: Partial<ChatRequest> = {}) =>
    req({
      kind: 'secret',
      spec: {
        name: 'WEB1_SSH_KEY',
        scope: 'project',
        project: 'deploy',
        type: 'ssh_private_key',
        description: 'Deploy key for **web-1**',
        public_key_hint: 'authorized_keys of deploy@web-1',
      },
      ...over,
    });

  it('pending: name, scope, type, what it is for, paste/upload, generate and pick existing; never a value', () => {
    const html = render(secretReq());
    expect(html).toContain('data-kind="secret"');
    expect(html).toContain('Secret WEB1_SSH_KEY');
    expect(html).toContain('value="WEB1_SSH_KEY"');
    expect(html).toContain('Project deploy');
    expect(html).toContain('Global');
    expect(html).toContain('SSH private key');
    expect(html).toContain('web-1');
    expect(html).toContain('Only the name reaches the session; the value stays in the vault.');
    expect(html).toContain('Paste or upload');
    expect(html).toContain('Generate key pair');
    expect(html).toContain('Use existing secret');
    expect(html).toContain('Upload file');
    expect(html).toContain('<textarea'); // a key keeps its line breaks
    expect(html).toContain('Store secret');
    expect(html).toContain('Dismiss');
  });

  it('a token is one masked line and cannot be generated', () => {
    const html = render(
      secretReq({ spec: { name: 'API_TOKEN', scope: 'global', type: 'token', title: 'Token for the registry' } }),
    );
    expect(html).toContain('Token for the registry');
    expect(html).toContain('type="password"');
    expect(html).not.toContain('Generate key pair');
    // No project known: only global scope.
    expect(html).not.toContain('Project ');
  });

  it('answered with a generated key pair: the public key to copy, where it goes', () => {
    const publicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample vibemachine-web1_ssh_key';
    const html = render(
      secretReq({
        state: 'answered',
        answer: {
          name: 'WEB1_SSH_KEY',
          scope: 'project',
          type: 'ssh_private_key',
          project: 'deploy',
          public_key: publicKey,
        },
        summary: 'WEB1_SSH_KEY (project deploy, SSH private key, key pair generated)',
      }),
    );
    expect(html).toContain('answered: WEB1_SSH_KEY (project deploy, SSH private key, key pair generated)');
    expect(html).toContain('data-testid="secret-public-key"');
    expect(html).toContain('Public key — add it to authorized_keys of deploy@web-1:');
    expect(html).toContain(publicKey);
    expect(html).toContain('aria-label="Copy public key"');
    expect(html).not.toContain('Store secret');
  });

  it('the submitted answer: a value under secret.value, a key pair to generate, or an existing name', () => {
    expect(secretAnswerBody('paste', 'API_TOKEN', 'project', { value: 's3cr3t' })).toEqual({
      source: 'value',
      name: 'API_TOKEN',
      scope: 'project',
      secret: { value: 's3cr3t' },
    });
    expect(secretAnswerBody('paste', 'API_TOKEN', 'project', null)).toBeNull();
    expect(secretAnswerBody('paste', 'API_TOKEN', 'project', { value: '   ' })).toBeNull();
    expect(secretAnswerBody('paste', '1BAD NAME', 'project', { value: 'x' })).toBeNull();
    expect(secretAnswerBody('generate', 'KEY', 'global', null)).toEqual({
      source: 'generate',
      name: 'KEY',
      scope: 'global',
    });
    expect(secretAnswerBody('existing', 'IGNORED', 'project', { secret: 'SHARED' })).toEqual({
      source: 'existing',
      name: 'SHARED',
    });
    expect(secretAnswerBody('existing', 'X', 'project', null)).toBeNull();
  });
});

describe("the composer's text as the owner's note with a widget answer (task VM-1417)", () => {
  const inChat = (r: ChatRequest, text: string) =>
    renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <ComposerNoteProvider value={{ text, clear: () => undefined }}>
          <ChatRequestCard request={r} />
        </ComposerNoteProvider>
      </QueryClientProvider>,
    );

  it('the note goes with the answers of widget kinds, never with a secret or a login', () => {
    expect(answerNote('questions', '  keep it short  ')).toBe('keep it short');
    for (const kind of ['text', 'plan', 'diff', 'owner_action', 'form'] as const)
      expect(answerNote(kind, 'n')).toBe('n');
    expect(answerNote('secret', 'n')).toBeNull();
    expect(answerNote('login', 'n')).toBeNull();
    expect(answerNote('questions', '   ')).toBeNull();
    expect(answerNote('questions', undefined)).toBeNull();
    expect(answerBody({ text: 'eu' }, 'n')).toEqual({ answer: { text: 'eu' }, note: 'n' });
    expect(answerBody({ text: 'eu' }, null)).toEqual({ answer: { text: 'eu' } });
  });

  it('a pending window says the composer text goes with its answer; empty composer, secret: no hint', () => {
    const html = inChat(req(), 'and use the cheaper tier');
    expect(html).toContain('data-testid="answer-note-hint"');
    expect(html).toContain('and use the cheaper tier');
    expect(inChat(req(), '  ')).not.toContain('answer-note-hint');
    expect(render(req())).not.toContain('answer-note-hint');
    const secret = req({ kind: 'secret', spec: { title: 'Token', name: 'WEB_TOKEN', type: 'token' } });
    expect(inChat(secret, 'hello')).not.toContain('answer-note-hint');
  });

  it('an answered window shows the note under its answer', () => {
    const html = render(
      req({
        state: 'answered',
        answer: { text: 'eu-west', note: 'and keep <the> old bucket' },
        summary: 'eu-west',
        resolved_by: 'owner',
        resolved_at: '2026-12-06T12:05:00.000Z',
      }),
    );
    expect(html).toContain('data-testid="answer-note"');
    expect(html).toContain('and keep &lt;the&gt; old bucket');
  });
});
