// Requests from runs in a controller's chat (task VM-3159, API.md "Runs"): the controller reads its cards and says what
// became of each; its ordinary reply goes into the card's thread by itself.
import type { ControllerEvent } from '@vibem/shared';
import { UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';
import { line, oneLine } from '../output.js';
import { textArg } from './inbox.js';

const cardLine = (e: ControllerEvent) =>
  line(e.id, e.kind, e.state, e.urgent && 'urgent', oneLine(e.title), e.note && `→ ${oneLine(e.note)}`);

const idArg = [{ name: 'id', required: true }] as const;
const noteOpt = { type: 'string', short: 'm', value: '<text|-|@file>' } as const;

async function setState(ctx: Context, state: 'in_work' | 'done' | 'declined' | 'needs_you'): Promise<void> {
  const note = (await textArg(ctx, ctx.str('message')))?.trim();
  if (state === 'needs_you' && !note) {
    throw new UsageError('-m is required: what the owner has to decide or do', ctx.command);
  }
  const tell = state !== 'needs_you' && state !== 'in_work' && ctx.flag('tell-owner');
  const e = await ctx.call('updateControllerEvent', {
    params: { id: ctx.arg('id') as string },
    body: { state, ...(note ? { note } : {}), ...(tell ? { tell_owner: true } : {}) },
  });
  ctx.print(e, () => [cardLine(e)]);
}

const tellOpt = {
  type: 'boolean',
  description: "show the note in the owner's conversation (something they asked for is finished)",
} as const;

export const controllerEventCommands: Command[] = [
  {
    path: ['controller', 'event', 'ls'],
    summary: "the requests from runs in a controller session's chat",
    options: { run: { type: 'string', value: '<id>', description: 'the session (default $VIBEM_RUN_ID)' } },
    async run(ctx) {
      const id = ctx.str('run') ?? ctx.io.env.VIBEM_RUN_ID;
      if (!id) throw new UsageError('no session: pass --run <id>', ctx.command);
      const r = await ctx.call('getRunControllerEvents', { params: { id } });
      ctx.print(r, () => (r.items.length ? r.items.map(cardLine) : ['no requests from runs']));
    },
  },
  {
    path: ['controller', 'event', 'show'],
    summary: 'one request from a run: what was asked, its state and its thread',
    args: [...idArg],
    async run(ctx) {
      const e = await ctx.call('getControllerEvent', { params: { id: ctx.arg('id') as string } });
      ctx.print(e, () => [cardLine(e), '', e.text, ...e.thread.flatMap((m) => ['', `${m.at} ${m.by}:`, m.text])]);
    },
  },
  {
    path: ['controller', 'event', 'done'],
    summary: 'a request from a run is done (one with an open inbox item: answer the item instead)',
    args: [...idArg],
    options: { message: { ...noteOpt, description: 'the outcome in a line' }, 'tell-owner': tellOpt },
    write: 'unversioned',
    run: (ctx) => setState(ctx, 'done'),
  },
  {
    path: ['controller', 'event', 'declined'],
    summary: 'a request from a run is not done, with why',
    args: [...idArg],
    options: { message: { ...noteOpt, description: 'why' }, 'tell-owner': tellOpt },
    write: 'unversioned',
    run: (ctx) => setState(ctx, 'declined'),
  },
  {
    path: ['controller', 'event', 'needs-you'],
    summary: 'the owner has to decide or do something: shown in their conversation and pushed',
    args: [...idArg],
    options: { message: { ...noteOpt, description: 'what to decide or do, with your recommendation' } },
    write: 'unversioned',
    run: (ctx) => setState(ctx, 'needs_you'),
  },
  {
    path: ['controller', 'event', 'working'],
    summary: 'a request from a run goes on after this turn (a job, a merge)',
    args: [...idArg],
    options: { message: { ...noteOpt, description: 'what you wait for' } },
    write: 'unversioned',
    run: (ctx) => setState(ctx, 'in_work'),
  },
];
