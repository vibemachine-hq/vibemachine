/**
 * Automations (SPEC §17.11, task 159): rules `when <events> [if <conditions>] then <action>` per project or global,
 * evaluated by the master from the outbox. Every matched event runs the action once (idempotent per event `seq`), is
 * logged as an execution and an `automation.executed` / `automation.failed` event; failures open an inbox item.
 */
import { z } from 'zod';
import { BodyText, NameText, Timestamp, TitleText, Ulid, Version } from './common.js';
import { named } from './registry.js';
import { Urgency } from './inbox.js';
import { SecretInput } from './misc.js';

/** Event types or prefixes (`run.ended`, `task`, `repo.pushed`), like the WebSocket topics. */
const EventTopic = z
  .string()
  .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/, 'expected an event type or prefix such as run.ended');

/** A dotted path into the event context: `type`, `actor`, `project_id`, `run_id`, `task_id`, `data.…`. */
const ContextPath = z
  .string()
  .regex(
    /^(type|actor|project_id|run_id|task_id|node_id|data(\.[A-Za-z0-9_]+)*)$/,
    'expected a path such as data.run.mode',
  );

const Scalar = z.union([z.string().max(500), z.number(), z.boolean(), z.null()]);

export const AutomationWhen = named(
  'AutomationWhen',
  z.object({
    /** Event types or prefixes that trigger the rule (any of them). */
    events: z.array(EventTopic).min(1).max(20),
    /**
     * Conditions on the event (all must hold): path → value, or a list of allowed values. Paths address the event
     * context, e.g. `{"data.run.mode": "dev", "data.run.status": ["succeeded", "stopped"]}`.
     */
    if: z.record(ContextPath, z.union([Scalar, z.array(Scalar).min(1).max(50)])).optional(),
  }),
);
export type AutomationWhen = z.infer<typeof AutomationWhen>;

/**
 * What a rule does. Text fields (not a script's command) may hold `{{path}}` placeholders of the event context
 * (`{{data.run.id}}`).
 * `create_task`/`start_run` act in the rule's project (or, for global rules, the event's project).
 */
const actionVariants = <S extends z.ZodType>(secret: S) =>
  [
    z.object({
      kind: z.literal('create_task'),
      title: TitleText,
      description: BodyText.optional(),
      priority: z.int().min(0).max(3).optional(),
    }),
    z.object({
      kind: z.literal('inbox'),
      title: TitleText,
      context: BodyText.optional(),
      urgency: Urgency.optional(),
    }),
    z.object({
      kind: z.literal('start_run'),
      /** Omitted = the scheduler's choice (merge → due test → dev). */
      mode: z.enum(['dev', 'test', 'merge']).optional(),
    }),
    z.object({
      kind: z.literal('webhook'),
      // No `user:password@` (task 362): it would be stored and shown in plain text; sign with `secret` instead.
      url: z
        .url({ protocol: /^https?$/ })
        .max(2000)
        .refine(
          (u) => {
            try {
              const x = new URL(u);
              return x.username === '' && x.password === '';
            } catch {
              return false;
            }
          },
          { message: 'credentials in the URL are not allowed; sign the body with `secret` instead' },
        ),
      /** Vault secret signing the body (`X-VibeMachine-Signature: sha256=<hmac>`). */
      secret: secret.optional(),
      timeout_seconds: z.int().min(1).max(120).optional(),
    }),
    z.object({
      /**
       * A shell command (`sh -c`) in a fresh checkout of the project's repos inside a run-image container on a node
       * (task 356): memory-capped, no provider credentials, nothing pushed. Runs as job `automation_script` (output in
       * the job log); a non-zero exit fails the execution. The command is used verbatim: `{{path}}` placeholders are
       * not filled in (event text is agent-written and would be shell injection).
       */
      kind: z.literal('script'),
      command: z.string().trim().min(1).max(4000),
      /** Default 10; the container is stopped after it. */
      timeout_minutes: z.int().min(1).max(120).optional(),
      /** Container memory limit, default 1024. */
      memory_mb: z.int().min(128).max(16_384).optional(),
    }),
    z.object({
      /** Deploy the rule's project (or the event's) to one of its environments (task 160; gated ones ask first). */
      kind: z.literal('deploy'),
      environment: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
    }),
  ] as const;

export const AutomationAction = named(
  'AutomationAction',
  z.discriminatedUnion(
    'kind',
    actionVariants(
      z
        .string()
        .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
        .max(200),
    ),
  ),
);
export type AutomationAction = z.infer<typeof AutomationAction>;
/**
 * An action as written (create/patch): a webhook's `secret` also takes a pasted value (inline secrets, task VM-82) —
 * stored in the vault as `AUTOMATION_<name>_HMAC`, the rule keeps only the name.
 */
export const AutomationActionInput = named(
  'AutomationActionInput',
  z.discriminatedUnion('kind', actionVariants(SecretInput)),
);
export type AutomationActionInput = z.infer<typeof AutomationActionInput>;
export const AUTOMATION_ACTION_KINDS = ['create_task', 'inbox', 'start_run', 'webhook', 'script', 'deploy'] as const;

export const Automation = named(
  'Automation',
  z.object({
    id: Ulid,
    /** null = global rule (every project's events, and events without a project). */
    project_id: Ulid.nullable(),
    name: NameText,
    enabled: z.boolean(),
    when: AutomationWhen,
    then: AutomationAction,
    /** Executions allowed per rolling hour; more are skipped (loop guard) and reported once in the inbox. */
    max_per_hour: z.int().min(1).max(1000),
    created_at: Timestamp,
    updated_at: Timestamp,
    version: Version,
  }),
);
export type Automation = z.infer<typeof Automation>;

export const AutomationCreate = named(
  'AutomationCreate',
  z.object({
    /** Project id or slug; omitted = global. */
    project: z.string().min(1).max(200).optional(),
    name: NameText,
    enabled: z.boolean().optional(),
    when: AutomationWhen,
    then: AutomationActionInput,
    max_per_hour: z.int().min(1).max(1000).optional(),
  }),
);
export type AutomationCreate = z.infer<typeof AutomationCreate>;

export const AutomationPatch = named(
  'AutomationPatch',
  z.object({
    name: NameText.optional(),
    enabled: z.boolean().optional(),
    when: AutomationWhen.optional(),
    then: AutomationActionInput.optional(),
    max_per_hour: z.int().min(1).max(1000).optional(),
  }),
);
export type AutomationPatch = z.infer<typeof AutomationPatch>;

/**
 * Built-in rule templates (VM-27). `deploy-dev`: after every run or workspace terminal whose work was merged
 * (`run.integrated`, once per run however many repos), deploy the project to `environment` (default `dev`) — a gated
 * environment asks the owner each time.
 */
export const AUTOMATION_TEMPLATES = ['deploy-dev'] as const;
export const AutomationTemplateName = z.enum(AUTOMATION_TEMPLATES);
export type AutomationTemplateName = z.infer<typeof AutomationTemplateName>;

export const AutomationFromTemplate = named(
  'AutomationFromTemplate',
  z.object({
    template: AutomationTemplateName,
    /** Project id or slug (the rule deploys this project). */
    project: z.string().min(1).max(200),
    /** `deploy-dev`: the environment to deploy (default `dev`). */
    environment: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,39}$/)
      .optional(),
    /** Default: the template's name (`deploy <environment> after merges`). */
    name: NameText.optional(),
    enabled: z.boolean().optional(),
  }),
);
export type AutomationFromTemplate = z.infer<typeof AutomationFromTemplate>;

/** The rule a template stands for (VM-27). */
export function automationFromTemplate(t: AutomationFromTemplate): AutomationCreate {
  const environment = t.environment ?? 'dev';
  return {
    project: t.project,
    name: t.name ?? `deploy ${environment} after merges`,
    ...(t.enabled !== undefined ? { enabled: t.enabled } : {}),
    when: { events: ['run.integrated'] },
    then: { kind: 'deploy', environment },
    // A burst of merges must not queue a deploy per merge forever; the loop guard reports more.
    max_per_hour: 12,
  };
}

export const AUTOMATION_EXECUTION_STATUSES = ['running', 'succeeded', 'failed', 'skipped'] as const;

export const AutomationExecution = named(
  'AutomationExecution',
  z.object({
    id: Ulid,
    automation_id: Ulid,
    /** The triggering event (`seq` of the outbox) and its type. */
    event_seq: z.int().min(0),
    event_type: z.string(),
    project_id: Ulid.nullable(),
    status: z.enum(AUTOMATION_EXECUTION_STATUSES),
    /** What the action produced (`task_id`, `item_id`, `run_id`, `http_status`, `job_id`) or why it was skipped. */
    result: z.record(z.string(), z.unknown()).nullable(),
    error: z.string().nullable(),
    started_at: Timestamp,
    ended_at: Timestamp.nullable(),
  }),
);
export type AutomationExecution = z.infer<typeof AutomationExecution>;
