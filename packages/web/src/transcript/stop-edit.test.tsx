// Stop the reply in progress and edit the last sent message (task VM-1415): the edited/superseded owner blocks, the
// stopped divider, the collapsed earlier answer, which message may be edited, the Stop button and the Edit button.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { editedMessage, type Run, type RunInputList, type RunInputRecord } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ControllerChat } from '../pages/controller/ControllerChat.js';
import { Composer } from '../ui/Composer.js';
import { withSuperseded, type Block } from './model.js';
import { deliveryKey, editableInput, mergeByTime, ownerBlocks, stoppedBlocks } from './owner.js';
import { OwnerEditProvider } from './ownerEdit.js';
import { TranscriptView } from './Transcript.js';

const rec = (id: string, state: RunInputRecord['state'], extra: Partial<RunInputRecord> = {}): RunInputRecord => ({
  id,
  run_id: 'R1',
  text: `text ${id}`,
  actor: 'owner',
  state,
  created_at: '2026-12-09T10:00:00.000Z',
  delivered_at: state === 'delivered' ? '2026-12-09T10:00:00.000Z' : null,
  dropped_at: null,
  drop_reason: null,
  ...extra,
});
const typed = (type: string, id: string, ts: string, data: Record<string, unknown>, actor = 'owner') => ({
  id,
  type,
  ts,
  actor,
  data,
});
const reply = (at: string, text: string): Block => ({ type: 'message', key: `m-${at}`, seq: 1, at, text });
const tool = (at: string): Block =>
  ({
    type: 'tool',
    key: `t-${at}`,
    seq: 1,
    at,
    name: 'Bash',
    label: 'Bash',
    args: 'ls',
    input: {},
    vibem: false,
  }) as Block;

/** A message, its stopped answer, then the edited message and its answer. */
function editedChat(): Block[] {
  const owner = ownerBlocks([
    typed('run.input', 'E1', '2026-12-09T10:00:00.000Z', { input_id: 'I1', text: 'deploy shop' }),
    typed('run.input', 'E2', '2026-12-09T10:02:00.000Z', {
      input_id: 'I2',
      text: editedMessage('deploy shop to staging'),
      supersedes: 'I1',
    }),
    typed('run.input.superseded', 'E3', '2026-12-09T10:02:00.000Z', { input_id: 'I1', by: 'I2', stopped: true }),
  ]);
  const stops = stoppedBlocks([
    { id: 'S1', ts: '2026-12-09T10:01:59.000Z', actor: 'owner', data: { stopped_at: '2026-12-09T10:01:58.000Z' } },
  ]);
  return mergeByTime(
    [
      reply('2026-12-09T10:00:30.000Z', 'Deploying to prod…'),
      tool('2026-12-09T10:00:40.000Z'),
      reply('2026-12-09T10:03:00.000Z', 'Deployed to staging.'),
    ],
    [...owner, ...stops].sort((a, b) => a.at.localeCompare(b.at)),
  );
}

describe('edited and superseded messages (task VM-1415)', () => {
  it('strips the line for the session from an edited message and links the old one to it', () => {
    const blocks = editedChat().filter((b) => b.type === 'owner');
    expect(blocks.map((b) => b.type === 'owner' && [b.inputId, b.text, !!b.edited, b.supersededBy ?? null])).toEqual([
      ['I1', 'deploy shop', false, 'I2'],
      ['I2', 'deploy shop to staging', true, null],
    ]);
  });

  it('collapses the answer to the old message, its stopped divider included, up to the edited one', () => {
    const view = withSuperseded(editedChat());
    expect(view.map((b) => b.type)).toEqual(['owner', 'superseded', 'owner', 'message']);
    const s = view[1] as Extract<Block, { type: 'superseded' }>;
    expect(s.stopped).toBe(true);
    expect(s.blocks.map((b) => b.type)).toEqual(['message', 'tool', 'stopped']);
    // Nothing superseded: unchanged.
    const plain = [reply('2026-12-09T10:00:30.000Z', 'hi')];
    expect(withSuperseded(plain)).toEqual(plain);
  });

  it('renders the earlier answer collapsed, the old message as replaced and the new one as edited', () => {
    const html = renderToString(<TranscriptView blocks={editedChat()} />);
    expect(html).toContain('data-superseded-answer');
    expect(html).toContain('Earlier answer');
    expect(html).toMatch(/superseded by your edit · stopped · 1 message, 1 tool call/);
    expect(html).not.toContain('Deploying to prod');
    expect(html).toContain('Deployed to staging.');
    expect(html).toContain('replaced by an edit');
    expect(html).toContain('>edited<');
    expect(html).not.toContain('[The owner edited');
    // Opened, it shows what was written.
    const open = renderToString(<TranscriptView blocks={editedChat()} defaultExpanded={['superseded-input-E1']} />);
    expect(open).toContain('Deploying to prod');
  });

  it('a stopped reply without an edit keeps its answer, followed by a divider', () => {
    const blocks = mergeByTime(
      [reply('2026-12-09T10:00:30.000Z', 'Half an answer')],
      stoppedBlocks([{ id: 'S1', ts: '2026-12-09T10:01:00.000Z', actor: 'owner', data: {} }]),
    );
    const html = renderToString(<TranscriptView blocks={blocks} />);
    expect(html).toContain('Half an answer');
    expect(html).toContain('Reply stopped');
    expect(html).not.toContain('Earlier answer');
  });
});

describe('which message may be edited (task VM-1415)', () => {
  it("is the owner's last delivered message while nothing is queued", () => {
    expect(editableInput([rec('I1', 'delivered'), rec('I2', 'delivered')])?.id).toBe('I2');
    // A dropped message after it does not count.
    expect(editableInput([rec('I1', 'delivered'), rec('I2', 'dropped')])?.id).toBe('I1');
    // Queued ones are edited in the queue.
    expect(editableInput([rec('I1', 'delivered'), rec('I2', 'queued')])).toBeNull();
    // Someone else's, or an answer to a chat request, is not the owner's message to edit.
    expect(editableInput([rec('I1', 'delivered', { actor: 'controller:global' })])).toBeNull();
    expect(
      editableInput([rec('I1', 'delivered', { text: '[chat request 01ABC answered] Pick one\n\n```json\n{}\n```' })]),
    ).toBeNull();
    expect(editableInput([])).toBeNull();
    expect(editableInput(undefined)).toBeNull();
  });

  it('shows Edit on that bubble only', () => {
    const blocks = ownerBlocks([
      typed('run.input', 'E1', '2026-12-09T10:00:00.000Z', { input_id: 'I1', text: 'first' }),
      typed('run.input', 'E2', '2026-12-09T10:01:00.000Z', { input_id: 'I2', text: 'second' }),
    ]);
    const edit = (editing: string | null) =>
      renderToString(
        <OwnerEditProvider value={{ inputId: 'I2', editing, start: () => undefined }}>
          <TranscriptView blocks={blocks} />
        </OwnerEditProvider>,
      );
    expect(edit(null).match(/aria-label="Edit message"/g)).toHaveLength(1);
    // While it is edited the bubble says so instead.
    const editing = edit('I2');
    expect(editing).not.toContain('aria-label="Edit message"');
    expect(editing).toContain('editing…');
    // Without the provider (the Run page): no Edit.
    expect(renderToString(<TranscriptView blocks={blocks} />)).not.toContain('Edit message');
  });
});

const composer = (stop: boolean, stopping = false) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <Composer
        value=""
        onChange={() => undefined}
        onSend={() => undefined}
        {...(stop ? { onStop: () => undefined, stopping } : {})}
      />
    </QueryClientProvider>,
  );

describe('Stop button (task VM-1415)', () => {
  it('the composer shows Stop beside Send only with onStop', () => {
    expect(composer(true)).toContain('aria-label="Stop reply"');
    expect(composer(true)).toContain('aria-label="Send"');
    expect(composer(false)).not.toContain('Stop reply');
    expect(composer(true, true)).toContain('Stopping…');
  });

  const chat = (status: Run['status'], busy: boolean) => {
    const c = new QueryClient();
    c.setQueryData(['controller', 'p'], { id: 'R1', status, provider: 'claude', model: 'claude-opus-5-5' } as Run);
    c.setQueryData(['runs', 'R1', 'inputs'], []);
    c.setQueryData(deliveryKey('R1'), { busy, items: [rec('I1', 'delivered')] } satisfies RunInputList);
    return renderToString(
      <QueryClientProvider client={c}>
        <ControllerChat
          queryKey={['controller', 'p']}
          load={() => Promise.reject(new Error('unused'))}
          send={() => Promise.reject(new Error('unused'))}
          scope="controller:shop"
          intro={<p>Intro</p>}
          placeholder="Message"
        />
      </QueryClientProvider>,
    );
  };

  it('the chat offers Stop while a turn runs, and not between turns', () => {
    expect(chat('running', true)).toContain('aria-label="Stop reply"');
    expect(chat('running', false)).not.toContain('Stop reply');
    expect(chat('idle', false)).not.toContain('Stop reply');
  });
});
