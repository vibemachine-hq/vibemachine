// VM-1150: delivery messages read back, and answers as readable lines for the chat's answer row.
import { describe, expect, it } from 'vitest';
import { ChatRequestFormSpec, ChatRequestQuestionsSpec } from './chat-request-forms.js';
import { ChatRequestPlanSpec } from './chat-request-plan.js';
import {
  answerNoteOf,
  CHAT_ANSWER_NOTE_KINDS,
  ChatRequestAnswerBody,
  chatRequestAnswerLines,
  chatRequestDismissedMessage,
  chatRequestMessage,
  followUpExpiredMessage,
  followUpMessage,
  parseChatRequestMessage,
} from './chat-request.js';

const ID = '01M9841QFTFPR8PNW6DTQHQ0VP';
const questions = ChatRequestQuestionsSpec.parse({
  title: 'Inbox: 2 decisions',
  questions: [
    { id: 'nightly_heavy', question: 'Nightly heavy suite?', options: ['Not yet', 'Now'] },
    { id: 'smoke_accounts', question: 'Smoke accounts?', options: ['Later', 'Now'] },
    { id: 'notes', question: 'Anything else?' },
  ],
});
const answer = {
  answers: { nightly_heavy: { selected: ['Not yet'] }, smoke_accounts: { selected: [], other: 'VM-861 first' } },
};

describe('parseChatRequestMessage (VM-1150)', () => {
  it('reads an answer message back: id, kind, verb, title, summary and the JSON answer', () => {
    const text = chatRequestMessage({ id: ID, kind: 'questions', spec: questions }, answer);
    expect(parseChatRequestMessage(text)).toEqual({
      request_id: ID,
      kind: 'questions',
      verb: 'answered',
      title: 'Inbox: 2 decisions',
      summary: 'nightly_heavy: Not yet · smoke_accounts: Other: VM-861 first · 1 unanswered',
      answer,
      before: '',
    });
  });

  it('keeps text the master put in front (controller notes) apart', () => {
    const text = `Outcomes of your approved calls:\n- ok\n\n${chatRequestMessage({ id: ID, kind: 'text', spec: { title: 'Region?' } }, { text: 'eu' })}`;
    const got = parseChatRequestMessage(text);
    expect(got).toMatchObject({
      request_id: ID,
      kind: 'text',
      title: 'Region?',
      summary: 'eu',
      answer: { text: 'eu' },
    });
    expect(got?.before).toBe('Outcomes of your approved calls:\n- ok');
  });

  it('reads follow-ups, their expiry and dismissals (no JSON)', () => {
    const spec = {
      when: { on: 'time', at: '2026-12-07T10:00:00.000Z' },
      instruction: 'Check the deploy',
      title: 'Deploy check',
    };
    const fired = followUpMessage(
      { id: ID, spec },
      { fired_at: '2026-12-07T10:00:00.000Z', met: true, note: 'time reached' },
    );
    expect(parseChatRequestMessage(fired)).toMatchObject({
      kind: 'follow_up',
      verb: 'fired',
      title: 'Deploy check',
      summary: 'time reached',
      answer: null,
    });
    const expired = followUpExpiredMessage({ id: ID, spec, expires_at: '2026-12-08T00:00:00.000Z' });
    expect(parseChatRequestMessage(expired)).toMatchObject({
      kind: 'follow_up',
      verb: 'expired',
      title: 'Deploy check',
    });
    const dismissed = chatRequestDismissedMessage({ id: ID, kind: 'questions', spec: questions }, 'not now');
    expect(parseChatRequestMessage(dismissed)).toMatchObject({
      kind: null,
      verb: 'dismissed',
      title: 'Inbox: 2 decisions',
      summary: 'the owner dismissed it: not now',
    });
  });

  it('is null for an ordinary message, also one quoting a prefix mid-line', () => {
    expect(parseChatRequestMessage('hello')).toBeNull();
    expect(parseChatRequestMessage(`see [chat request ${ID} answered] x`)).toBeNull();
  });
});

describe('chatRequestAnswerLines (VM-1150)', () => {
  it('questions: one line per question in spec order, labelled by the question', () => {
    expect(chatRequestAnswerLines('questions', answer, questions)).toEqual([
      { label: 'Nightly heavy suite?', value: 'Not yet' },
      { label: 'Smoke accounts?', value: 'Other: VM-861 first' },
      { label: 'Anything else?', value: 'unanswered' },
    ]);
    // Without the stored request (Run page): the ids.
    expect(chatRequestAnswerLines('questions', answer)).toEqual([
      { label: 'nightly_heavy', value: 'Not yet' },
      { label: 'smoke_accounts', value: 'Other: VM-861 first' },
    ]);
  });

  it('form: label and value per field; files by name', () => {
    const spec = ChatRequestFormSpec.parse({
      title: 'Target',
      fields: [
        { id: 'host', label: 'Host', type: 'text' },
        { id: 'dry', label: 'Dry run', type: 'toggle' },
      ],
    });
    expect(chatRequestAnswerLines('form', { values: { host: 'gitea.example.com', dry: true } }, spec)).toEqual([
      { label: 'Host', value: 'gitea.example.com' },
      { label: 'Dry run', value: 'yes' },
    ]);
  });

  it('plan: approved (edited) and declined items', () => {
    const spec = ChatRequestPlanSpec.parse({
      title: 'Plan',
      items: [
        { id: 'a', kind: 'task', title: 'Create task A' },
        { id: 'b', kind: 'task', title: 'Create task B' },
      ],
    });
    const got = chatRequestAnswerLines(
      'plan',
      {
        approved: [{ id: 'a', kind: 'task', title: 'Create task A2', fields: {}, edited: ['title'] }],
        declined: ['b'],
      },
      spec,
    );
    expect(got).toEqual([
      { label: 'Create task A2', value: 'approved (edited)' },
      { label: 'Create task B', value: 'declined' },
    ]);
  });

  it('other kinds: the one-line summary; secrets by name only; unknown shapes fall back', () => {
    expect(
      chatRequestAnswerLines('secret', { name: 'WEB1_TOKEN', scope: 'project', type: 'token', project: 'demo' }),
    ).toEqual([{ label: '', value: 'WEB1_TOKEN (project demo, Token)' }]);
    expect(chatRequestAnswerLines('text', { text: 'eu' })).toEqual([{ label: '', value: 'eu' }]);
    expect(chatRequestAnswerLines(null, null, undefined, 'fired: time reached')).toEqual([
      { label: '', value: 'fired: time reached' },
    ]);
    expect(chatRequestAnswerLines('questions', { nope: 1 }, undefined, 'x')).toEqual([{ label: '', value: 'x' }]);
    expect(chatRequestAnswerLines('text', null)).toEqual([]);
  });
});

describe("the owner's note with an answer (VM-1417)", () => {
  it('is the last readable line and part of the summary line the session reads', () => {
    const answer = { decision: 'rejected', reason: 'too wide', note: 'try the staging group first' };
    expect(chatRequestAnswerLines('owner_action', answer).at(-1)).toEqual({
      label: 'Note',
      value: 'try the staging group first',
    });
    const msg = chatRequestMessage(
      { id: '01M9841QFTFPR8PNW6DTQHQ0VP', kind: 'text', spec: { title: 'Region?' } },
      {
        text: 'eu',
        note: 'cheapest',
      },
    );
    expect(msg.split('\n')[0]).toMatch(/Region\? → eu · owner's note: cheapest$/);
    expect(parseChatRequestMessage(msg)?.answer).toEqual({ text: 'eu', note: 'cheapest' });
    expect(answerNoteOf({ text: 'eu' })).toBeNull();
    expect(answerNoteOf(null)).toBeNull();
  });

  it('the body takes a trimmed note; secrets and logins take none', () => {
    expect(ChatRequestAnswerBody.parse({ answer: {}, note: '  hi ' }).note).toBe('hi');
    expect(ChatRequestAnswerBody.safeParse({ answer: {}, note: '   ' }).success).toBe(false);
    expect(CHAT_ANSWER_NOTE_KINDS).not.toContain('secret');
    expect(CHAT_ANSWER_NOTE_KINDS).not.toContain('login');
  });
});
