/**
 * In-memory fakes of the extension interfaces (SPEC §17.4) for unit tests: `@vibem/shared/testing`. They record what
 * core code asked for and let tests script the answers; none touches Docker, the network or provider limits. The
 * master's `FakeGitProvider` lives in `packages/master/src/git/fake.ts` (it shares the Gitea naming rules).
 */
import type {
  AgentCommand,
  AgentEvent,
  AgentRunSpec,
  ArtifactPut,
  ArtifactStore,
  ProviderCheck,
  ProviderComment,
  ProviderIssue,
  PullRequestInfo,
  RepoRuleset,
  CiJobInfo,
  CiJobLog,
  CiRunInfo,
  ContextProvider,
  ContextRequest,
  ContextSnippet,
  IntegrationAdapter,
  IntegrationConfig,
  IntegrationHealthOutcome,
  IntegrationInput,
  IntegrationOpDef,
  IntegrationOpTarget,
  RunTokenMinter,
  IntegrationTestOutcome,
  IntegrationResult,
  IntegrationStrategy,
  NotificationChannel,
  NotificationMessage,
  NotificationResult,
  ProviderAdapter,
  Runtime,
  RuntimeExit,
  RuntimeHandle,
  RuntimeInstance,
  RuntimeSpec,
  StoredArtifact,
  TriggerFired,
  TriggerSource,
} from '../extensions/index.js';
import { INTEGRATION_CAPABILITIES, type IntegrationCapability, type IntegrationKind } from '../schemas/integration.js';

/**
 * Fake provider CLI: `command()` runs `vibem-fake-agent` with the prompt on stdin; `parse()` understands JSON lines
 * `{"kind": …}` (the AgentEvent shape), so a FakeRuntime script can emit any event sequence.
 *
 * Superseded for anything that runs a real process by the provider test kit (task 216, SPEC §17.31):
 * `@vibem/agent-adapters/testkit` installs flag-compatible mock `claude`/`codex` CLIs driven by YAML scenarios, so
 * the real adapters are exercised. This minimal fake stays for in-memory unit tests that only need `AgentEvent`s.
 */
export class FakeProviderAdapter implements ProviderAdapter {
  readonly capabilities = {
    resume: true,
    structuredOutput: true,
    usage: true,
    mcp: true,
    skills: false,
    effortLevels: ['low', 'medium', 'high'] as const,
  };
  readonly commands: AgentRunSpec[] = [];
  constructor(readonly name = 'fake') {}

  command(spec: AgentRunSpec): AgentCommand {
    this.commands.push(spec);
    const argv = ['vibem-fake-agent', '--model', spec.model, '--effort', spec.effort];
    if (spec.resumeSessionId) argv.push('--resume', spec.resumeSessionId);
    return { argv, env: { ...spec.env }, stdin: spec.prompt };
  }

  parse(line: string): AgentEvent[] {
    if (!line.startsWith('{')) return [];
    try {
      const value = JSON.parse(line) as { kind?: unknown };
      return typeof value.kind === 'string' ? [value as AgentEvent] : [];
    } catch {
      return [];
    }
  }
}

export interface FakeRunScript {
  /** Lines the "process" prints. */
  output?: readonly string[];
  exitCode?: number;
  /** Keep running until `stop()` (long runs, takeover). */
  hang?: boolean;
  /**
   * Multi-turn sessions (task 359): lines printed for each stdin write of a `stdinOpen` session; with it the process
   * also exits (code `exitCode`) when its stdin is closed, like a stream-json CLI.
   */
  echo?: (data: string) => readonly string[];
  /**
   * With `echo`: the process outlives a closed stdin (a CLI still working on a background job's notification, task
   * VM-527) — it prints what `emit` gives until `exit` or `stop`.
   */
  liveAfterEof?: boolean;
  /** Answers `exec` calls (task 439); without it `exec` prints nothing. Calls are recorded in `FakeRuntime.execs`. */
  exec?: (argv: readonly string[]) => string;
}

/** Fake runtime: every `start` plays the next script (or a default one) without starting anything. */
export class FakeRuntime implements Runtime {
  readonly capabilities = {
    isolation: 'container' as const,
    resourceLimits: true,
    networkPolicy: true,
    gpu: false,
    inspect: true,
  };
  readonly started: RuntimeSpec[] = [];
  /** Live input written to `stdinOpen` sessions (`write`), by instance id; `closed` after `endInput`. */
  readonly input = new Map<string, { data: string[]; closed: boolean }>();
  /** `exec` calls by instance id (task 439). */
  readonly execs: { id: string; argv: readonly string[] }[] = [];
  private readonly scripts: FakeRunScript[] = [];
  private readonly instances = new Map<string, RuntimeInstance>();
  private readonly emitters = new Map<string, (lines: readonly string[]) => void>();
  private readonly finishers = new Map<string, (exit: RuntimeExit) => Promise<RuntimeExit>>();
  private counter = 0;
  constructor(readonly name = 'fake') {}

  /**
   * Prints `lines` from a running `stdinOpen` session with an `echo` script now, without a stdin write (output the CLI
   * produces by itself, e.g. a background job's completion notification; task VM-338). Default: the latest instance.
   */
  emit(lines: readonly string[], id = `fake-${this.counter}`): void {
    const emit = this.emitters.get(id);
    if (!emit) throw new Error(`fake instance ${id} takes no emitted output`);
    emit(lines);
  }

  /** Ends a running instance by itself with `exitCode` (task VM-527). Default: the latest instance. */
  exit(exitCode = 0, id = `fake-${this.counter}`): void {
    const finish = this.finishers.get(id);
    if (!finish) throw new Error(`fake instance ${id} is unknown`);
    void finish({ exitCode, killed: false });
  }

  /** Queues the behaviour of the next `start`. */
  script(next: FakeRunScript): this {
    this.scripts.push(next);
    return this;
  }

  start(spec: RuntimeSpec): Promise<RuntimeHandle> {
    this.started.push(spec);
    const script = this.scripts.shift() ?? { output: [], exitCode: 0 };
    const id = `fake-${++this.counter}`;
    const instance: RuntimeInstance = { id, runId: spec.runId, state: 'running', labels: { ...spec.labels } };
    this.instances.set(id, instance);
    let settle!: (exit: RuntimeExit) => void;
    const done = new Promise<RuntimeExit>((resolve) => (settle = resolve));
    const finish = (exit: RuntimeExit) => {
      instance.state = 'exited';
      settle(exit);
      notify();
      return done;
    };
    this.finishers.set(id, finish);
    if (!script.hang) void Promise.resolve().then(() => finish({ exitCode: script.exitCode ?? 0, killed: false }));
    const lines = script.output ?? [];
    const input = { data: [] as string[], closed: false };
    if (spec.stdinOpen) this.input.set(id, input);
    const echoed: string[] = [];
    let wake: (() => void) | undefined;
    const notify = () => {
      wake?.();
      wake = undefined;
    };
    if (spec.stdinOpen && script.echo) {
      this.emitters.set(id, (more) => {
        echoed.push(...more);
        notify();
      });
    }
    return Promise.resolve({
      id,
      ...(spec.stdinOpen
        ? {
            write: (data: string) => {
              if (input.closed) return false;
              input.data.push(data);
              if (script.echo) {
                echoed.push(...script.echo(data));
                notify();
              }
              return true;
            },
            endInput: () => {
              input.closed = true;
              if (script.echo && !script.liveAfterEof) {
                notify();
                void finish({ exitCode: script.exitCode ?? 0, killed: false });
              }
            },
          }
        : {}),
      async *output() {
        for (const line of lines) yield line;
        if (!script.echo) return;
        for (;;) {
          while (echoed.length) yield echoed.shift()!;
          if ((input.closed && !script.liveAfterEof) || instance.state === 'exited') return;
          await new Promise<void>((r) => (wake = r));
        }
      },
      wait: () => done,
      exec: (argv: readonly string[]) => {
        if (instance.state === 'exited') return Promise.reject(new Error(`instance ${id} is not running`));
        this.execs.push({ id, argv });
        return Promise.resolve(script.exec?.(argv) ?? '');
      },
      stop: () => {
        const exited = instance.state === 'exited' ? done : finish({ exitCode: null, signal: 'SIGINT', killed: false });
        notify();
        return exited;
      },
    });
  }

  list(): Promise<RuntimeInstance[]> {
    return Promise.resolve([...this.instances.values()].map((i) => ({ ...i })));
  }
}

/** Records messages; `failNext` makes the next send report a failure. */
export class FakeNotificationChannel implements NotificationChannel {
  readonly capabilities = { actions: true, urgentBypass: true, maxBodyChars: 1000 };
  readonly sent: NotificationMessage[] = [];
  failNext = false;
  constructor(readonly name = 'fake') {}

  send(message: NotificationMessage): Promise<NotificationResult> {
    if (this.failNext) {
      this.failNext = false;
      return Promise.resolve({ delivered: 0, failed: 1 });
    }
    this.sent.push(message);
    return Promise.resolve({ delivered: 1, failed: 0 });
  }
}

/** Trigger source fired by the test (`fire`). */
export class FakeTriggerSource implements TriggerSource {
  readonly capabilities = { inbound: false, scheduled: false };
  private emit: ((fired: TriggerFired) => void) | undefined;
  constructor(readonly name = 'fake') {}

  start(emit: (fired: TriggerFired) => void): Promise<() => Promise<void>> {
    this.emit = emit;
    return Promise.resolve(() => {
      this.emit = undefined;
      return Promise.resolve();
    });
  }

  get running(): boolean {
    return this.emit !== undefined;
  }

  /** Fires a trigger; false when the source is not started. */
  fire(triggerId: string, payload: Record<string, unknown> = {}, key = `${triggerId}:${Date.now()}`): boolean {
    if (!this.emit) return false;
    this.emit({ source: this.name, triggerId, at: new Date().toISOString(), payload, key });
    return true;
  }
}

async function collect(data: AsyncIterable<Uint8Array> | Uint8Array, max: number): Promise<Uint8Array> {
  if (data instanceof Uint8Array) {
    if (data.byteLength > max) throw new Error(`artifact larger than ${max} bytes`);
    return data;
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of data) {
    size += chunk.byteLength;
    if (size > max) throw new Error(`artifact larger than ${max} bytes`);
    parts.push(chunk);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/** Artifact store in memory (size-capped like the real ones). */
export class MemoryArtifactStore implements ArtifactStore {
  readonly capabilities: { maxBytes: number; signedUrls: boolean };
  readonly objects = new Map<string, { mime: string; data: Uint8Array }>();
  constructor(
    readonly name = 'memory',
    maxBytes = 10 * 1024 * 1024,
  ) {
    this.capabilities = { maxBytes, signedUrls: false };
  }

  async put(input: ArtifactPut): Promise<StoredArtifact> {
    const data = await collect(input.data, this.capabilities.maxBytes);
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>));
    const sha256 = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
    const storeRef = `mem:${input.key}`;
    this.objects.set(storeRef, { mime: input.mime, data });
    return { storeRef, size: data.byteLength, sha256 };
  }

  get(storeRef: string): Promise<AsyncIterable<Uint8Array> | null> {
    const object = this.objects.get(storeRef);
    if (!object) return Promise.resolve(null);
    return Promise.resolve(
      (async function* () {
        yield object.data;
      })(),
    );
  }

  delete(storeRef: string): Promise<boolean> {
    return Promise.resolve(this.objects.delete(storeRef));
  }
}

/** Returns the given snippets (trimmed to the budget) and records requests. */
export class FakeContextProvider implements ContextProvider {
  readonly capabilities = { needsWorktree: false, costly: false };
  readonly requests: ContextRequest[] = [];
  constructor(
    readonly name = 'fake',
    public snippets: ContextSnippet[] = [],
  ) {}

  gather(request: ContextRequest): Promise<ContextSnippet[]> {
    this.requests.push(request);
    const out: ContextSnippet[] = [];
    let used = 0;
    for (const s of [...this.snippets].sort((a, b) => b.score - a.score)) {
      if (used + s.tokens > request.budgetTokens) continue;
      used += s.tokens;
      out.push(s);
    }
    return Promise.resolve(out);
  }
}

/** Integration strategy answering with scripted results (default: merged). */
export class FakeIntegrationStrategy implements IntegrationStrategy {
  readonly capabilities = { needsReview: false, needsPullRequests: false };
  readonly calls: IntegrationInput[] = [];
  readonly results: IntegrationResult[] = [];
  constructor(readonly name = 'fake') {}

  integrate(input: IntegrationInput): Promise<IntegrationResult> {
    this.calls.push(input);
    return Promise.resolve(this.results.shift() ?? { status: 'merged', commit: '0'.repeat(40) });
  }
}

export interface FakeCi {
  /** Newest first. */
  runs: CiRunInfo[];
  jobs: Record<string, CiJobInfo[]>;
  logs: Record<string, Pick<CiJobLog, 'tail' | 'lines' | 'from' | 'error_line' | 'highlights'>>;
}

const FAKE_CI_URL = 'https://hub.example.com/acme/shop/actions/runs';

/** A failed run whose log holds HTML and terminal codes, a running one, and enough green ones for a second page. */
export function fakeCi(now = Date.now()): FakeCi {
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const run = (id: number, over: Partial<CiRunInfo> = {}): CiRunInfo => ({
    id: String(id),
    workflow: 'CI',
    path: '.github/workflows/ci.yml',
    title: `Change ${id}`,
    branch: 'main',
    sha: `${id}`.padEnd(40, 'a'),
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    url: `${FAKE_CI_URL}/${id}`,
    created_at: at(1000 - id),
    started_at: at(1000 - id),
    updated_at: at(990 - id),
    duration_s: 600,
    attempt: 1,
    failed_jobs: [],
    ...over,
  });
  const job = (id: string, name: string, conclusion: string, failed_step: string | null = null): CiJobInfo => ({
    id,
    name,
    status: 'completed',
    conclusion,
    url: `${FAKE_CI_URL}/901/job/${id}`,
    started_at: at(90),
    completed_at: at(85),
    failed_step,
  });
  const lines = Array.from({ length: 120 }, (_, i) => `  ok  test ${i + 1}`);
  lines[79] = '\u001b[31mFAIL\u001b[39m src/cart.test.ts > <b>total</b> adds the tax';
  lines.push('##[error]Process completed with exit code 1.');
  return {
    runs: [
      run(902, { workflow: 'Nightly', path: '.github/workflows/nightly.yml', event: 'schedule' }),
      run(901, { title: 'Cart: <i>tax</i>', branch: 'vibem/run-cart', conclusion: 'failure', failed_jobs: ['test'] }),
      ...Array.from({ length: 30 }, (_, i) => run(900 - i)),
    ].map((r, i) => (i === 0 ? { ...r, status: 'in_progress', conclusion: null, duration_s: null } : r)),
    jobs: { '901': [job('11', 'lint', 'success'), job('12', 'test', 'failure', 'Run unit tests')] },
    logs: {
      '12': {
        lines: 121,
        from: 1,
        error_line: 80,
        tail: lines.join('\n'),
        highlights: ['FAIL src/cart.test.ts > <b>total</b> adds the tax'],
      },
    },
  };
}

function fakeCiOps(ci: FakeCi, calls: FakeIntegrationAdapter['opCalls']): IntegrationOpDef[] {
  const op = (
    name: string,
    write: boolean,
    args: readonly (readonly [name: string, type: 'string' | 'integer' | 'boolean', required?: boolean])[],
    answer: (args: Record<string, unknown>) => unknown,
  ): IntegrationOpDef => ({
    name,
    kind: 'git',
    summary: name,
    write,
    target: 'repo',
    args: [['repo', 'string'] as const, ...args].map(([n, type, required]) => ({
      name: n,
      type,
      required: required ?? false,
      description: n,
    })),
    run: (cfg, a, target) => {
      calls.push({ op: name, args: { ...a }, target, secret: cfg.auth.secret });
      return Promise.resolve(answer(a));
    },
  });
  const find = (a: Record<string, unknown>) => ci.runs.find((r) => r.id === a.id) ?? null;
  return [
    op(
      'ci.runs',
      false,
      [
        ['workflow', 'string'],
        ['branch', 'string'],
        ['limit', 'integer'],
        ['page', 'integer'],
      ],
      (a) => {
        const limit = Number(a.limit ?? 20);
        const from = (Number(a.page ?? 1) - 1) * limit;
        return ci.runs
          .filter((r) => (!a.branch || r.branch === a.branch) && (!a.workflow || r.path.endsWith(`/${a.workflow}`)))
          .slice(from, from + limit);
      },
    ),
    op('ci.jobs', false, [['id', 'string', true]], (a) => {
      const run = find(a);
      return { run, jobs: run ? (ci.jobs[run.id] ?? []) : [] };
    }),
    op(
      'ci.logs',
      false,
      [
        ['id', 'string'],
        ['job', 'string'],
        ['tail', 'integer'],
        ['first_error', 'boolean'],
      ],
      (a) => {
        const run = find(a);
        const jobs = run ? (ci.jobs[run.id] ?? []).filter((j) => j.id === a.job) : [];
        const none = { lines: 0, tail: '', highlights: [] };
        return {
          run,
          jobs: jobs.map((j) => ({ ...j, log: ci.logs[j.id] ? 'ok' : 'none', ...(ci.logs[j.id] ?? none) })),
        };
      },
    ),
    op(
      'ci.dispatch',
      true,
      [
        ['workflow', 'string', true],
        ['ref', 'string'],
        ['inputs', 'string'],
      ],
      (a) => ({ workflow: a.workflow, ref: a.ref ?? 'main', run: null, runs_url: FAKE_CI_URL }),
    ),
  ];
}

export interface FakeReviews {
  /** Newest first. */
  pulls: PullRequestInfo[];
  issues: ProviderIssue[];
  /** Per number. */
  comments: Record<number, ProviderComment[]>;
  /** Per head commit. */
  checks: Record<string, ProviderCheck[]>;
  rulesets: RepoRuleset[];
}

/** Pull requests and issues of a team, enough open issues for a second page, and a ruleset that asks for reviews. */
export function fakeReviews(now = Date.now()): FakeReviews {
  const at = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();
  const url = 'https://hub.example.com/acme/shop';
  const pull = (number: number, over: Partial<PullRequestInfo> = {}): PullRequestInfo => ({
    number,
    url: `${url}/pull/${number}`,
    title: `Change ${number}`,
    state: 'open',
    head: `topic-${number}`,
    base: 'main',
    mergeSha: null,
    author: 'dana',
    body: '',
    headSha: `${number}`.padEnd(40, 'b'),
    ...over,
  });
  const issue = (number: number, over: Partial<ProviderIssue> = {}): ProviderIssue => ({
    number,
    title: `Report ${number}`,
    body: '',
    state: 'open',
    labels: [],
    url: `${url}/issues/${number}`,
    author: 'sam',
    updatedAt: at(100 - number),
    ...over,
  });
  const comment = (id: number, over: Partial<ProviderComment>): ProviderComment => ({
    id,
    kind: 'comment',
    author: 'sam',
    body: '',
    path: null,
    state: null,
    url: null,
    createdAt: at(5),
    ...over,
  });
  return {
    pulls: [
      pull(72, {
        title: 'Cart: <b>round</b> the tax per line',
        body: 'Rounds per line.\n\n\u001b[31mSee\u001b[39m <script>alert(1)</script> #60.',
      }),
      pull(71, { title: 'Faster search' }),
      pull(70, { title: 'New footer', state: 'merged', mergeSha: 'c'.repeat(40) }),
      pull(69, { title: 'Dark mode, first try', state: 'closed' }),
    ],
    issues: [
      issue(60, {
        title: 'Tax is off by a cent',
        body: 'Three items at 0.33 give a wrong total.',
        labels: ['bug'],
      }),
      ...Array.from({ length: 29 }, (_, i) => issue(59 - i)),
      issue(12, { title: 'Old report', state: 'closed' }),
    ],
    comments: {
      72: [
        comment(1, { body: 'Does it cover <i>refunds</i>?' }),
        comment(2, {
          kind: 'review',
          author: 'lee',
          body: 'Please add a test.',
          path: 'src/cart.ts',
          state: 'REQUEST_CHANGES',
        }),
      ],
      60: [comment(3, { author: 'lee', body: 'Same here.' })],
    },
    checks: {
      ['72'.padEnd(40, 'b')]: [
        { name: 'lint', state: 'success', url: `${url}/checks/1`, description: '' },
        { name: 'test', state: 'failure', url: `${url}/checks/2`, description: '1 failed' },
      ],
    },
    rulesets: [
      {
        id: '5',
        name: 'Reviewed main',
        target: 'branch',
        enforcement: 'active',
        source: 'Repository acme/shop',
        include: ['~DEFAULT_BRANCH'],
        exclude: [],
        rules: [{ type: 'deletion' }, { type: 'pull_request', parameters: { required_approving_review_count: 2 } }],
        bypass: [],
      },
    ],
  };
}

function fakeReviewOps(d: FakeReviews, calls: FakeIntegrationAdapter['opCalls']): IntegrationOpDef[] {
  const op = (
    name: string,
    args: readonly (readonly [name: string, type: 'string' | 'integer', required?: boolean])[],
    answer: (args: Record<string, unknown>) => unknown,
    write = false,
  ): IntegrationOpDef => ({
    name,
    kind: 'git',
    summary: name,
    write,
    target: 'repo',
    args: [['repo', 'string'] as const, ...args].map(([n, type, required]) => ({
      name: n,
      type,
      required: required ?? false,
      description: n,
    })),
    run: (cfg, a, target) => {
      calls.push({ op: name, args: { ...a }, target, secret: cfg.auth.secret });
      return Promise.resolve(answer(a));
    },
  });
  const paging = [
    ['state', 'string'],
    ['limit', 'integer'],
    ['page', 'integer'],
  ] as const;
  const list = <T extends { state: string }>(all: readonly T[], a: Record<string, unknown>, unset: string): T[] => {
    const state = a.state ?? unset;
    const limit = Number(a.limit ?? 30);
    const from = (Number(a.page ?? 1) - 1) * limit;
    return all.filter((x) => state === 'all' || (x.state === 'open') === (state === 'open')).slice(from, from + limit);
  };
  const one = [['number', 'integer', true]] as const;
  const comments = (a: Record<string, unknown>) => [...(d.comments[Number(a.number)] ?? [])];
  const post = (a: Record<string, unknown>) => {
    const old = d.comments[Number(a.number)] ?? [];
    const id = 1000 + calls.length;
    const said = { path: null, state: null, url: null, createdAt: new Date().toISOString() };
    d.comments[Number(a.number)] = [
      ...old,
      { id, kind: 'comment', author: 'vibemachine', body: String(a.body), ...said },
    ];
    return { ok: true };
  };
  return [
    // As the real hosts: the list has no text and no head commit.
    op('pr.list', paging, (a) =>
      list(d.pulls, a, 'open').map((p) => {
        const row = { ...p };
        delete row.body;
        delete row.headSha;
        return row;
      }),
    ),
    op('pr.get', one, (a) => d.pulls.find((p) => p.number === a.number) ?? null),
    op('pr.comments', one, comments),
    op('issue.list', [['since', 'string'], ...paging], (a) => list(d.issues, a, 'all')),
    op('issue.get', one, (a) => d.issues.find((i) => i.number === a.number) ?? null),
    op('issue.comments', one, comments),
    op('ci.checks', [['ref', 'string', true]], (a) => ({
      ref: a.ref,
      sha: a.ref,
      checks: d.checks[String(a.ref)] ?? [],
    })),
    op('repo.rulesets', [['branch', 'string']], () => d.rulesets),
    op('pr.comment', [...one, ['body', 'string', true]], post, true),
    op('issue.comment', [...one, ['body', 'string', true]], post, true),
  ];
}

/**
 * Integration adapter with scripted answers (SPEC §17.44.3, task VM-817): every capability of its kinds is detected
 * unless listed in `missing` (capability → scopes the credential lacks); `health` answers from `healthQueue` (then ok);
 * `failWith` makes `test` fail as unreachable; `acceptSecret` (when set) rejects any other credential like a provider
 * answering 401 (test: reachable but not ok; health: `revoked`). `calls` records the configs it got (credentials
 * included, for isolation tests). It passes the adapter contract suite (VM-822, `packages/master/test/integration-contract.ts`).
 * `withCi` adds the `ci.*` ops (VM-2838; `fakeCi()` = a failed and a running run), `withReviews` those of pull requests,
 * issues and branch rules (VM-2839).
 * Ops (VM-821): `pr.list` (read) and `pr.comment` (write) on a repo answer from `pulls` and record `opCalls`.
 */
export class FakeIntegrationAdapter implements IntegrationAdapter {
  readonly capabilities = { dryRun: true };
  readonly authMethods = ['token', 'basic', 'none'] as const;
  readonly calls: { op: 'detect' | 'test' | 'health'; cfg: IntegrationConfig }[] = [];
  missing: Record<string, string[]> = {};
  healthQueue: IntegrationHealthOutcome[] = [];
  failWith: string | null = null;
  acceptSecret: string | null = null;
  version = '1.0.0-fake';
  /** Pull requests per provider repo name, for `pr.list`. */
  pulls: Record<string, { number: number; title: string; body: string; state: string }[]> = {};
  readonly opCalls: {
    op: string;
    args: Record<string, unknown>;
    target: IntegrationOpTarget;
    secret: string | null;
  }[] = [];
  /** Offers the `ci.*` ops too, answered from `ci`. */
  withCi(ci: FakeCi): this {
    this.ops = [...this.ops, ...fakeCiOps(ci, this.opCalls)];
    return this;
  }
  /** Offers the whole `pr.*` / `issue.*` set, `ci.checks` and `repo.rulesets`, answered from `data` (VM-2839). */
  withReviews(data: FakeReviews): this {
    const ops = fakeReviewOps(data, this.opCalls);
    this.ops = [...this.ops.filter((o) => !ops.some((n) => n.name === o.name)), ...ops];
    return this;
  }
  ops: readonly IntegrationOpDef[] = [
    {
      name: 'pr.list',
      kind: 'git',
      summary: 'Open pull requests of a repo',
      write: false,
      target: 'repo',
      args: [
        { name: 'repo', type: 'string', required: true, description: "the project's repo" },
        { name: 'state', type: 'string', required: false, description: 'open (default), closed or all' },
      ],
      run: (cfg, args, target) => {
        this.opCalls.push({ op: 'pr.list', args: { ...args }, target, secret: cfg.auth.secret });
        if (this.rejected(cfg)) return Promise.reject(new Error(`credential rejected (401): ${cfg.auth.secret}`));
        const state = typeof args.state === 'string' ? args.state : 'open';
        return Promise.resolve(
          (this.pulls[target.repo ?? ''] ?? []).filter((p) => state === 'all' || p.state === state),
        );
      },
    },
    {
      name: 'pr.comment',
      kind: 'git',
      summary: 'Comment on a pull request',
      write: true,
      target: 'repo',
      args: [
        { name: 'repo', type: 'string', required: true, description: "the project's repo" },
        { name: 'number', type: 'integer', required: true, description: 'pull request number' },
        { name: 'body', type: 'string', required: true, description: 'comment text (markdown)' },
      ],
      run: (cfg, args, target) => {
        this.opCalls.push({ op: 'pr.comment', args: { ...args }, target, secret: cfg.auth.secret });
        return Promise.resolve({ ok: true });
      },
    },
  ];

  /** Per-run tokens (VM-1205): minted and revoked ones; `mintFails` makes the next mint throw. */
  readonly minted: { run_id: string; repos: string[]; write: boolean; ttl_s: number; ref: string; token: string }[] =
    [];
  readonly revoked: string[] = [];
  mintFails: string | null = null;
  revokeFails: string | null = null;
  readonly runTokens: RunTokenMinter = {
    mint: (cfg, req) => {
      if (this.mintFails) return Promise.reject(new Error(`${this.mintFails} (${cfg.auth.secret})`));
      const ref = `tok-${this.minted.length + 1}`;
      const token = `fake-run-token-${req.run_id.toLowerCase()}-${this.minted.length + 1}`;
      this.minted.push({ ...req, repos: [...req.repos], ref, token });
      return Promise.resolve({ token, ref, expires_at: new Date(Date.now() + req.ttl_s * 1000).toISOString() });
    },
    revoke: (_cfg, ref) => {
      if (this.revokeFails) return Promise.reject(new Error(this.revokeFails));
      this.revoked.push(ref);
      return Promise.resolve();
    },
  };

  constructor(
    readonly name = 'fake',
    readonly kinds: readonly IntegrationKind[] = ['git', 'tracker'],
  ) {}

  private caps(): IntegrationCapability[] {
    // A name shared by two kinds (`webhooks`: git and tracker) is reported once.
    return [...new Set(this.kinds.flatMap((k) => INTEGRATION_CAPABILITIES[k]))].map((name) => {
      const missing = this.missing[name] ?? [];
      return {
        name,
        ok: missing.length === 0,
        missing_scopes: missing,
        detail: missing.length ? 'missing scopes' : null,
      };
    });
  }

  detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    this.calls.push({ op: 'detect', cfg });
    if (this.failWith) return Promise.reject(new Error(this.failWith));
    return Promise.resolve(this.rejected(cfg) ? [] : this.caps());
  }

  test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    this.calls.push({ op: 'test', cfg });
    if (this.failWith) {
      return Promise.resolve({ ok: false, reachable: false, capabilities: [], error: this.failWith });
    }
    if (this.rejected(cfg)) {
      return Promise.resolve({ ok: false, reachable: true, capabilities: [], error: 'credential rejected (401)' });
    }
    return Promise.resolve({
      ok: true,
      reachable: true,
      version: this.version,
      identity: cfg.auth.username ?? 'fake-user',
      capabilities: this.caps(),
    });
  }

  health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    this.calls.push({ op: 'health', cfg });
    const queued = this.healthQueue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.failWith) return Promise.resolve({ ok: false, error: this.failWith });
    if (this.rejected(cfg)) return Promise.resolve({ ok: false, error: 'credential rejected (401)', revoked: true });
    return Promise.resolve({ ok: true });
  }

  private rejected(cfg: IntegrationConfig): boolean {
    return this.acceptSecret !== null && cfg.auth.secret !== this.acceptSecret;
  }
}
