// Config as code (SPEC §17.25, API.md "Projects"; task VM-24): `vibem project config-sync <project>` shows whether the
// project keeps `.vibemachine/project.yaml` in step with VibeMachine; `--on`/`--off` switch it, `--now` syncs at once.
import type { ConfigSyncStatus } from '@vibem/shared';
import { UsageError, type Command } from '../command.js';

export function configSyncLines(s: ConfigSyncStatus): string[] {
  const where = s.repo ? `${s.path} in repo ${s.repo}@${s.branch ?? '?'}` : `${s.path} (no workspace repo)`;
  const action =
    s.action === 'applied'
      ? 'applied the file’s changes'
      : s.action === 'committed'
        ? 'committed VibeMachine’s config'
        : s.action === 'waiting'
          ? 'waiting for an answer'
          : s.action === 'none'
            ? 'nothing to do'
            : null;
  return [
    `config sync: ${s.enabled ? s.status : 'off'} — ${where}`,
    ...(action ? [`this sync: ${action}`] : []),
    ...(s.error ? [`problem: ${s.error}`] : []),
    ...(s.item_id ? [`inbox item: ${s.item_id} (vibem inbox show ${s.item_id})`] : []),
    ...(s.synced_at ? [`last in sync: ${s.synced_at}${s.git_sha ? ` (blob ${s.git_sha.slice(0, 12)})` : ''}`] : []),
  ];
}

export const projectConfigSyncCommands: readonly Command[] = [
  {
    path: ['project', 'config-sync'],
    summary:
      'config as code (SPEC §17.25): status of the two-way sync with .vibemachine/project.yaml; --on/--off switch it, --now syncs at once',
    args: [{ name: 'project', required: true }],
    options: {
      on: { type: 'boolean', description: 'turn the sync on (config_sync.enabled)' },
      off: { type: 'boolean', description: 'turn the sync off' },
      milestones: { type: 'boolean', description: 'with --on: sync milestones too (config_sync.milestones)' },
      now: { type: 'boolean', description: 'sync now (also after --on)' },
    },
    async run(ctx) {
      const id = ctx.arg('project') as string;
      if (ctx.flag('on') && ctx.flag('off')) throw new UsageError('--on and --off exclude each other', ctx.command);
      if (ctx.flag('milestones') && !ctx.flag('on')) throw new UsageError('--milestones goes with --on', ctx.command);
      if (ctx.flag('on') || ctx.flag('off')) {
        await ctx.call('patchProjectConfig', {
          params: { id },
          body: {
            config_sync: ctx.flag('on')
              ? { enabled: true, ...(ctx.flag('milestones') ? { milestones: true } : {}) }
              : { enabled: false },
          },
        });
      }
      const sync = ctx.flag('now') || ctx.flag('on');
      const status = sync
        ? await ctx.call('runConfigSync', { params: { id } })
        : await ctx.call('getConfigSync', { params: { id } });
      // `conflict` and `approval` are no failure: the sync did its part and waits for the owner's answer (inbox item).
      const failed = sync && (status.status === 'error' || status.status === 'invalid');
      return ctx.printOutcome(status, failed, () => configSyncLines(status));
    },
  },
];
