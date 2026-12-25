// Simple mode of the Inbox cards and groups (VM-2202): what simple mode leaves out or folds, and that expert mode
// keeps every element and word as before.
import type { InboxItem } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { renderBothModes } from '../../ui/renderModes.js';
import { CardAnswers } from './CardAnswers.js';
import type { TaskGroup } from './grouping.js';
import { FyiBundle, TaskGroupView } from './InboxGroups.js';
import { Pills } from './ItemCard.js';

let n = 0;
const item = (over: Partial<InboxItem>): InboxItem => ({
  id: `01JSIMPLE0000000000000000${String(++n).padStart(1, '0')}`,
  version: 1,
  project_id: null,
  type: 'question',
  title: 'Which DB?',
  context: '',
  options: [
    { key: 'a', label: 'Postgres' },
    { key: 'b', label: 'SQLite' },
  ],
  default_option: null,
  urgency: 'normal',
  blocking: false,
  task_ids: [],
  run_id: null,
  gate: null,
  status: 'open',
  auto_resolve_after: null,
  auto_resolve_at: null,
  answer: null,
  thread: [],
  created_by: 'owner',
  created_at: '2026-12-06T12:00:00.000Z',
  ...over,
});
const inTwoDays = () => new Date(Date.now() + 2 * 86_400_000).toISOString();
const answers = (it: InboxItem) =>
  renderBothModes(<CardAnswers item={it} focused={false} armed={null} onAnswer={() => {}} onWords={() => {}} />);

describe('CardAnswers in both modes (VM-2202)', () => {
  it('an approval: the gate name is expert only, "Approvals never auto-answer" reads "Waits for you" in simple mode (VM-2507)', () => {
    const approval = item({
      type: 'approval',
      gate: 'deploy',
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
    });
    const { simple, expert } = answers(approval);
    expect(expert).toContain('gate <span class="font-mono text-tx2">deploy</span>');
    expect(expert).toMatch(/<span class="min-w-0 break-words">Approvals never auto-answer<\/span>/);
    expect(simple).not.toContain('deploy');
    expect(simple).not.toContain('Approvals never auto-answer');
    expect(simple).toMatch(/<span class="min-w-0 break-words">Waits for you<\/span>/);
    // The answer buttons stay.
    for (const html of [simple, expert]) expect(html).toContain('data-answer-key="approve"');
  });

  it('no default: "No default · waits for you" in expert mode, "Waits for you" as text in simple mode', () => {
    const { simple, expert } = answers(item({}));
    expect(expert).toContain('>No default · waits for you<');
    expect(simple).not.toContain('No default');
    expect(simple).toMatch(/<span class="min-w-0 break-words">Waits for you<\/span>/);
  });

  it('a deadline stays, in plain words: "OK\'d automatically in"; the letter names the answer in both modes', () => {
    const assumption = item({
      type: 'assumption',
      options: [
        { key: 'ok', label: 'OK' },
        { key: 'change', label: 'Change…' },
      ],
      default_option: 'ok',
      auto_resolve_at: inTwoDays(),
    });
    const a = answers(assumption);
    expect(a.expert).toMatch(/>confirms itself in \d/);
    expect(a.simple).toMatch(/>OK&#x27;d automatically in \d/);
    const question = answers(item({ default_option: 'a', auto_resolve_at: inTwoDays() }));
    expect(question.expert).toMatch(/>A · auto-answers in /);
    expect(question.simple).toMatch(/>A · auto-answers in /);
    expect(question.simple).not.toMatch(/>default</);
  });
});

describe('Inbox card pills in both modes (VM-2202)', () => {
  it('the low pill is expert only; urgent and blocking stay', () => {
    const low = renderBothModes(<Pills item={item({ urgency: 'low' })} />);
    expect(low.expert).toContain('>low</span>');
    expect(low.simple).not.toContain('>low<');
    const urgent = renderBothModes(<Pills item={item({ urgency: 'urgent', blocking: true })} />);
    for (const html of [urgent.simple, urgent.expert]) {
      expect(html).toContain('>urgent</span>');
      expect(html).toContain('>blocking</span>');
    }
  });
});

describe('Inbox groups in both modes (VM-2202)', () => {
  const group = (task: TaskGroup<InboxItem>['task'], count = 2): TaskGroup<InboxItem> => ({
    key: task ? `p1:${task.id}` : 'p1:none',
    task,
    needs: Array.from({ length: count }, () => item({})),
    fyi: [],
    oldest: '2026-12-06T12:00:00.000Z',
  });
  const task = { id: 't1', key: 'SHO-1', title: 'Checkout', status: 'in_progress' } as TaskGroup<InboxItem>['task'];
  const view = (g: TaskGroup<InboxItem>, flat = false) =>
    renderBothModes(
      <TaskGroupView group={g} platform={false} open onToggle={() => {}} flat={flat}>
        <p data-testid="card">card</p>
      </TaskGroupView>,
    );

  it('a task group: the head stays, the item count (for screen readers) is expert only', () => {
    for (const flat of [false, true]) {
      const { simple, expert } = view(group(task), flat);
      expect(expert).toContain('data-testid="task-counts"');
      expect(expert).toContain('2 items');
      expect(simple).not.toContain('task-counts');
      for (const html of [simple, expert]) {
        expect(html).toContain('SHO-1');
        expect(html).toContain('data-testid="card"');
      }
    }
  });

  it('one item: no head in either mode, the card names its task (VM-2760)', () => {
    for (const t of [task, null]) {
      const { simple, expert } = view(group(t, 1));
      for (const html of [simple, expert]) {
        expect(html).not.toContain('<button');
        expect(html).toContain('data-testid="card"');
      }
    }
  });

  it('no task: the "Not tied to a task" heading is expert only, the cards stay', () => {
    for (const flat of [false, true]) {
      const { simple, expert } = view(group(null), flat);
      expect(expert).toMatch(/Not tied to a task<\/span>/);
      expect(simple).not.toMatch(/Not tied to a task<\/span>/);
      expect(simple).toContain('data-testid="card"');
    }
  });

  it('the agent decisions bundle says "OK\'d automatically in" in simple mode', () => {
    const items = [item({ type: 'assumption', auto_resolve_at: inTwoDays() })];
    const { simple, expert } = renderBothModes(
      <FyiBundle items={items} task="SHO-1" shown={false} onToggle={() => {}} okAll={null} />,
    );
    expect(expert).toContain('confirms itself in');
    expect(simple).toContain('OK&#x27;d automatically in');
  });
});

it('the note typed before a held answer is open again after Undo; none = closed (VM-3029)', () => {
  const card = (keptNote: string) =>
    renderBothModes(
      <CardAnswers
        item={item({})}
        focused={false}
        armed={null}
        onAnswer={() => {}}
        onWords={() => {}}
        keptNote={keptNote}
      />,
    ).expert;
  expect(card('only for staging')).toMatch(/<textarea[^>]*>only for staging<\/textarea>/);
  expect(card('')).not.toContain('<textarea');
});
