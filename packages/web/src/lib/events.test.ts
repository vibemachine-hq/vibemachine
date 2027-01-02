// Live updates (VM-2094): a refused events socket is told apart from a master that is down by a REST health probe.
import { describe, expect, it } from 'vitest';
import { domainsOf, domainTypeOf, masterReachable, notLiveMark, POLL_MS, PROBE_AFTER, unwrapEvent } from './events.js';

describe('masterReachable (VM-2094)', () => {
  const answer = (status: number) => (async () => new Response('{}', { status })) as unknown as typeof fetch;
  it('a health answer means up; an error status or a network failure means down', async () => {
    expect(await masterReachable(answer(200))).toBe(true);
    expect(await masterReachable(answer(502))).toBe(false);
    const fail = (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    expect(await masterReachable(fail)).toBe(false);
  });
  it('probes after a few failed attempts and polls at a modest pace', () => {
    expect(PROBE_AFTER).toBeGreaterThanOrEqual(2);
    expect(POLL_MS).toBeGreaterThanOrEqual(10_000);
  });
});

describe('notLiveMark (VM-2177)', () => {
  it('names a dropped or refused socket, nothing while live or connecting', () => {
    expect(notLiveMark('reconnecting')).toBe('reconnecting');
    expect(notLiveMark('degraded')).toBe('polling');
    expect(notLiveMark('live')).toBeNull();
    expect(notLiveMark('connecting')).toBeNull();
  });
});

describe('unwrapEvent: listeners see the event, not its activity envelope (VM-2632)', () => {
  it('takes type and payload from the activity row and keeps the rest', () => {
    const row = { type: 'run.idle', project_id: 'P1', summary: 'chat is idle', data: { run_id: 'R1' } };
    expect(unwrapEvent({ seq: 7, type: 'activity', project_id: 'P1', data: row })).toEqual({
      seq: 7,
      type: 'run.idle',
      project_id: 'P1',
      data: { run_id: 'R1' },
    });
  });
  it('leaves events with a type of their own and unreadable rows alone', () => {
    const typed = { type: 'run.event', data: { type: 'x', entries: [] } };
    expect(unwrapEvent(typed)).toBe(typed);
    for (const data of [null, undefined, {}]) expect(unwrapEvent({ type: 'activity', data }).type).toBe('activity');
  });
});

describe('domainsOf: every page follows the events of what it lists (VM-2550)', () => {
  // The master wraps types that are no WebSocket type of their own as `activity`.
  const touched = (type: string) => domainsOf(domainTypeOf({ type: 'activity', data: { type } }));
  it.each([
    ['lane.closed', ['lanes', 'tasks', 'scheduler']],
    ['task.updated', ['lanes']],
    ['run.ended', ['lanes', 'diagnoses']],
    ['diagnosis.done', ['diagnoses']],
    ['pipeline.created', ['pipelines', 'integrations']],
    ['pipeline.started', ['pipelines']],
    ['build.installed', ['builds']],
    ['secret.put', ['secrets', 'pipelines', 'projects']],
    ['skill.created', ['skills']],
    ['test_machine.removed', ['test-machines']],
    ['token.revoked', ['tokens']],
    ['node.status', ['nodes', 'tokens']],
    ['prompt.changed', ['prompts', 'rules', 'harness']],
    ['integration.updated', ['integrations']],
    ['repo.created', ['repos', 'secrets']],
    ['repo.settings_changed', ['repos']],
    ['automation.updated', ['automations', 'secrets']],
    ['mcp.updated', ['mcp', 'secrets']],
    ['project.updated', ['projects', 'secrets']],
    ['config.changed', ['config', 'secrets', 'backups']],
    ['config.sync_blocked', ['config', 'config-sync']],
    ['inbox.answered', ['inbox', 'config-sync']],
    ['schedule.fired', ['schedules']],
    ['runbook.created', ['projects', 'schedules']],
    ['template.deleted', ['templates']],
    ['backup.deleted', ['backups']],
    ['artifact.created', ['artifacts']],
    ['device.updated', ['nodes']],
    ['git_provider.updated', ['git', 'secrets']],
    ['known_host.pinned', ['git']],
    ['job.finished', ['jobs', 'mirror-jobs']],
  ])('%s refreshes %j', (type, roots) => {
    expect(touched(type)).toEqual(expect.arrayContaining([...roots, 'activity']));
  });
  it('progress ticks and the use of an integration reload no list', () => {
    for (const type of ['job.updated', 'integration.called', 'integration.token_minted']) {
      expect(touched(type)).toEqual(['activity']);
    }
  });
});
