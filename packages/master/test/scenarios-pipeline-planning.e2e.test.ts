// Pipeline planning through chat widgets (task VM-997) on the real platform — master, in-process node, mock Claude
// CLI: the owner describes a deploy to a controller session; the controller asks the missing choice in a questions
// window and the SSH key through the secret window (the owner generates a key pair; the session gets the name and the
// public key only), then creates the pipeline with the secret's name, dry-runs it, enables it and runs it. The ssh
// target is a fake that records the step's env: the private key reaches the step, and only there.
import type { ChatRequest, Pipeline, PipelinePlan, PipelineRun, Run } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { PipelineStepContext, PipelineTargetRunner } from '../src/pipelines/targets.js';
import { createWorld, until, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

const CLAUDE = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 2 };

async function texts(w: World, id: string): Promise<string[]> {
  const t = await w.api<{ items: { events?: { kind: string; text?: string }[] }[] }>('GET', `/runs/${id}/transcript`);
  return t.body.items.flatMap((i) => i.events ?? []).flatMap((e) => (e.text ? [`${e.kind}: ${e.text}`] : []));
}

async function eventually(probe: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!(await probe())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('pipeline planning with chat widgets (VM-997)', () => {
  it(
    'the controller asks the trigger in a questions window and the SSH key in the secret window, then creates the pipeline with the secret name only',
    { timeout: 120_000 },
    async () => {
      const steps: { step: string; env: Readonly<Record<string, string>> }[] = [];
      const ssh: PipelineTargetRunner = {
        run(ctx: PipelineStepContext) {
          steps.push({ step: ctx.step.name, env: ctx.env });
          ctx.log('updated\n');
          return Promise.resolve({ exit_code: 0 });
        },
        dryRun: () => Promise.resolve([{ check: 'host key', status: 'ok', detail: 'pinned SHA256:fake-test-key' }]),
      };
      world = await createWorld({
        providers: ['claude'],
        pipelineTargets: { ssh },
        config: {
          modes: { dev: CLAUDE },
          controller: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      let token = '';
      w.onSessionStart = (spec) => {
        if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
      };
      w.byMode.controller = JSON.stringify({
        turns: [{ steps: ['Planning.'] }, { steps: ['Q: {{prompt}}'] }, { steps: ['S: {{prompt}}'] }],
      });
      const id = (
        await w.api<Run>('POST', '/projects/demo/controller', {
          text: 'Deploy demo to 192.0.2.10 as deploy over SSH with ./update.sh.',
        })
      ).body.id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Planning.')), 30_000, 'turn 1');
      expect(token).not.toBe('');

      // 1. The missing choice (when) in a questions window, with a recommendation.
      const questions = await w.api<ChatRequest>(
        'POST',
        `/runs/${id}/chat-requests`,
        {
          kind: 'questions',
          spec: {
            title: 'Pipeline deploy-demo',
            questions: [
              {
                id: 'trigger',
                question: 'When should it deploy?',
                options: ['after each merge', 'only when started'],
                recommended: 'after each merge',
              },
            ],
          },
        },
        token,
      );
      expect(questions.status, JSON.stringify(questions.body)).toBe(201);
      const chosen = await w.api<ChatRequest>('POST', `/chat-requests/${questions.body.id}/answer`, {
        answer: { answers: { trigger: { selected: ['after each merge'] } } },
      });
      expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes('Q: ') && t.includes('after each merge')),
        30_000,
        'the answers as the next turn',
      );

      // 2. The SSH key through the secret window: the owner generates a key pair; the session gets name + public key.
      const secret = await w.api<ChatRequest>(
        'POST',
        `/runs/${id}/chat-requests`,
        {
          kind: 'secret',
          spec: {
            name: 'DEMO_DEPLOY_KEY',
            type: 'ssh_private_key',
            description: 'SSH key for deploys of demo to 192.0.2.10',
            public_key_hint: '~/.ssh/authorized_keys of deploy@192.0.2.10',
          },
        },
        token,
      );
      expect(secret.status, JSON.stringify(secret.body)).toBe(201);
      const generated = await w.api<ChatRequest>('POST', `/chat-requests/${secret.body.id}/answer`, {
        answer: { source: 'generate', name: 'DEMO_DEPLOY_KEY' },
      });
      expect(generated.status, JSON.stringify(generated.body)).toBe(200);
      const answer = generated.body.answer as { name: string; scope: string; project?: string; public_key?: string };
      expect(answer).toMatchObject({ name: 'DEMO_DEPLOY_KEY', scope: 'project', project: 'demo' });
      expect(answer.public_key).toMatch(/^ssh-ed25519 /);
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes('S: ') && t.includes(answer.public_key!)),
        30_000,
        'the public key as the next turn',
      );

      // 3. The draft names the secret only; added disabled, dry-run, enabled after the OK, first manual run.
      const yaml = [
        'name: deploy-demo',
        'enabled: false',
        'triggers: [{type: merge}]',
        `secrets: [{env: DEPLOY_KEY, secret: ${answer.name}}]`,
        'steps:',
        `  - {name: deploy, target: {ssh: {host: 192.0.2.10, user: deploy, key_secret: ${answer.name}}}, run: ./update.sh}`,
        '',
      ].join('\n');
      const created = await w.api<Pipeline>('POST', '/pipelines', { project: 'demo', yaml }, token);
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect(created.body).toMatchObject({ enabled: false, approval: false });
      const plan = await w.api<PipelinePlan>('POST', `/pipelines/${created.body.id}/test`, {}, token);
      expect(plan.status, JSON.stringify(plan.body)).toBe(200);
      expect(plan.body.ok, JSON.stringify(plan.body)).toBe(true);
      expect(steps).toEqual([]); // the dry-run ran nothing
      const enabled = await w.api<Pipeline>('PATCH', `/pipelines/${created.body.id}`, { enabled: true }, token);
      expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
      const started = await w.api<PipelineRun>('POST', `/pipelines/${created.body.id}/run`, {}, token);
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      const ended = await until(
        () => {
          const r = w.db.repos.pipelineRuns.get(started.body.id);
          return r && ['succeeded', 'failed', 'cancelled'].includes(r.status) ? r : null;
        },
        30_000,
        'the pipeline run to end',
      );
      expect(ended.status, JSON.stringify(ended)).toBe('succeeded');

      // The private key reached the step's env, and nothing else: not the definition, not the session's transcript,
      // not the requests.
      expect(steps.map((s) => s.step)).toEqual(['deploy']);
      expect(steps[0]!.env.DEPLOY_KEY).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----/);
      const shown = await w.api<Pipeline>('GET', `/pipelines/${created.body.id}`, undefined, token);
      expect(shown.body.secrets).toEqual([{ env: 'DEPLOY_KEY', secret: 'DEMO_DEPLOY_KEY' }]);
      const seen = JSON.stringify([shown.body, await texts(w, id), generated.body, ended]);
      expect(seen).not.toContain('PRIVATE KEY');
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );
});
