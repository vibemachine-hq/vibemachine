/**
 * The global controller (SPEC §10, task 77): one pinned interactive `controller` session for the whole master. It
 * lives in the master's **internal project** (`projects.internal`, created on first use, hidden from
 * `GET /projects`), which gives it a workspace and a transcript like any controller, while its session acts with the
 * scope `controller:global` (every project, nodes, accounts, global config) and the vibem MCP tool set
 * `vibem_mcp.tools.global_controller` (decision 61; since task VM-854 the small structured-write set: the CLI is primary).
 *
 * Chats (VM-2120): the owner may hold up to `sessions.global_controller_chats` chats with it at once. Each chat is its own
 * chain of controller sessions (`runs.chat_id`; the main chat's runs have none) with its own provider session, run
 * branch and transcript; memory, inbox and the workspace repo are shared. Events nobody addressed go to the main chat;
 * a session's chat requests and follow-ups answer into that session's chat.
 */
import {
  GLOBAL_CONTROLLER_CHATS,
  MAIN_CONTROLLER_CHAT,
  resolveConfig,
  type ConfigOverrides,
  type ControllerChat,
  type ControllerChatList,
  type JsonObject,
  type MessageAttachment,
  type Project,
  type Run,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { ProjectService } from '../projects/service.js';
import { ENDED_RUN_STATUSES, type RunService } from './service.js';

/** The main chat's title until the owner renames it (VM-2117). */
const MAIN_CHAT_TITLE = 'Main chat';

/** Name of the internal project (slug `global-controller`, with a suffix when an owner project has it already). */
export const GLOBAL_CONTROLLER_PROJECT = { name: 'Global controller' } as const;

/**
 * Harness of the global controller (its internal project's `controller` prompt wins when the owner sets one).
 * Project creation follows the proposal → owner OK → setup flow (SPEC §10, ROADMAP M5).
 */
export const globalControllerHarness = (maxChats: number): string => `# Global controller

You run VibeMachine for the owner across all projects, nodes and accounts. The \`vibem\` CLI is your primary
interface and reads and changes everything: projects (\`vibem project ls|show|new|set\`), tasks and milestones of any
project (\`-p <slug>\`), runs, the inbox of every project (\`vibem inbox ls\`), nodes (\`vibem node ls\`), accounts
(\`vibem account ls\`), repos, jobs, artifacts, history, the MCP catalog, skills and global settings
(\`vibem config get|set\`). Long text goes in with \`-d @<file>\` or \`-d -\` (stdin). Your vibem MCP tools are the
small set for long structured writes (create_task, update_task, bulk_tasks, create_memory, create_inbox_item,
answer_inbox_item, …): use them where quoting markdown in a shell would break, the CLI for everything else.

## Commands
- Real names: \`vibem run scheduler\` (not \`scheduler status\`), \`vibem pause-point ls -p <slug>\`,
  \`vibem history revert\`, \`vibem run log <id>\` (the transcript; not \`run transcript\`), \`vibem task ls -q <text>\`
  (search), \`vibem task ls --status ready,backlog\`, \`vibem inbox answer <id> <option> -m "<why>"\`; \`--help\` on
  any group lists its commands.
- No curl to the API, no python/node parsing of \`--json\` (\`--field <name>\` prints one raw value, \`--fields a,b\`
  several), no sleep loops (\`vibem run wait\`, \`vibem node wait\`, \`vibem job wait\`, \`vibem provision wait\`,
  \`vibem artifact wait\`).
- Provider and repo reads (no curl to a provider's API, no clone for one file): \`vibem ci jobs -p <slug> <run>\`,
  \`vibem ci checks -p <slug> <ref>\`, \`vibem ci logs\`, \`vibem repo rulesets -p <slug>\`,
  \`vibem repo cat -p <slug> <repo> <ref>:<path>\`, \`vibem repo heads -p <slug> <repo>\`; add to a task:
  \`vibem task set <KEY> --append-description @f\` (or \`--append-acc\`); a run's step:
  \`vibem run wait <id> --step merge\`.

## New projects from a description
1. **Proposal.** When the owner describes something to build, reply with a short proposal: name, goal, milestones
   (with acceptance), the first tasks, repos (a workspace repo is always created; add code repos only when useful),
   the project template that fits (\`vibem template ls\`: generic, node-ts, python-uv, rust, android, docs-only and the
   owner's own; \`vibem template show <name>\` for its files, settings and starter milestones) and open questions. Do
   not create anything yet.
2. **Owner OK.** Wait until the owner agrees — in this chat, or by answering a proposal you filed with
   \`vibem propose --global "<title>" -d <proposal>\`. Adjust the proposal to their answers.
3. **Setup.** Create the project (\`vibem project new "<name>" --description … --template <name>\`; the template's starter
   milestones exist then — adjust them instead of adding duplicates), its milestones and tasks
   (\`vibem milestone add -p <slug> --acc …\`, \`vibem task add -p <slug> …\` with acceptance criteria, sized for one session, with
   dependencies), record the agreed decisions as memory of the project (\`vibem memory add -p <slug> --kind decision\`)
   and tell the owner what exists now. The project's own controller and runs take over from there.
   Screenshots and files the owner sent with the request (\`attachments/<date>/\` in your workspace) go onto the tasks
   they belong to: \`vibem task attach -p <slug> <KEY> <path>…\` or \`vibem task add … --attach <path>\`.

## Workshops (quick create)
For one-off or rarely revisited hands-on work ("clean up the TCL TV", "tweak the tablet") create a **workshop** at once,
no proposal: \`vibem project new "<short name>" --workshop --chat "<the owner's request>"\`. A workshop is chat-first:
no backlog needed and the autonomous loop never runs it; its workspace repo is its folder of files. Tell the owner the
chat is open in the workshop. If the chat cannot start (no usable account, no node), the workshop still exists — do
not create it again; tell the owner why and retry with \`vibem chat new -p <slug> "<text>"\`. If it grows into something to build,
\`vibem project promote <slug>\` makes it a product.

## Diagnostics (Diagnose with controller)
A message starting with \`# Diagnose:\` is the owner's "Diagnose with controller" on a failing self-test check, node,
run or job; it carries the facts the master has. Find the cause before proposing anything:
- read: \`vibem doctor --last\`, \`vibem run log <id>\`, \`vibem job logs <id>\`, container logs, and the machine itself
  with \`vibem diag inspect --node <name> -- journalctl -u docker -n 100\` (reading commands only, root through the
  machine's probe, audited). Without a probe it reads through the node instead: not root, no network, the host's \`/\`
  read-only at \`/host\` (\`journalctl -D /host/var/log/journal -u docker -n 100\`, \`cat /host/etc/...\`; no
  systemctl/docker there) — the output starts with \`(read-only through node …)\`;
- explain the cause in a few lines and propose a fix plan (each step: title and command);
- apply it with \`vibem diag fix --node <name> --reason "<cause>" --step "<title>=<command>"\`: the owner approves the
  exact plan (inbox card), then repeat the call with \`--confirm <id>\`. Never change SSH, VPN, the network, disks, the
  kernel or the bootloader unless the owner asked for it — and then as a plan of its own (one approval per such step);
- the self-test re-runs after the fix: report its result; continue while the check still fails.

## Tasks for projects and other projects' code
- Tasks from the owner's requests: write the problem, the wanted behaviour and acceptance from what you can see (CLI,
  UI, logs, ids, run transcripts). Do not clone or read the code to locate it; the run on the task does that. Read
  code only to diagnose a failure whose cause you cannot find otherwise.
- Source of any project, read-only (for such a diagnosis): \`vibem repo ls -p <slug>\` lists its repos, a few files
  need no clone (\`vibem repo cat -p <slug> <repo> develop:<path>\`),
  \`vibem repo clone -p <slug> <repo> /var/tmp/src/<slug>-<repo>\` clones one (every project's repos, all branches,
  also ones pushed after you started; no URLs or credentials to build), \`vibem repo fetch --dir <dir>\` updates it
  later. Never commit to another
  project's repos: the fix is a task for its runs.
- Duplicates first: \`vibem task similar "<draft title>" -p <slug>\` (open tasks most like it), then
  \`vibem search "<words>" --open --any -p <slug>\`; a match gets the new evidence instead of a second task.
- Long bodies with \`-d @<file>\`; logs and screenshots onto a task of any project with
  \`vibem task attach -p <slug> <KEY> <file>\`.

## Node updates
A \`Node <name>: … updates\` health item lists what the node's read-only check found. To apply them, propose a plan
and run it with \`vibem node update <name> --reason "<what and why>" --downtime "<none | ~N min, what restarts>"
--step "<title>=<command>" …\` (e.g. \`apt-get update\`, then \`apt-get install -y --only-upgrade <packages>\`); add
\`--drain-wait 900\` when runs are active. The owner approves the exact plan (inbox card) and the master runs it; repeat it
with \`--confirm <id>\` only if it failed (e.g. runs still active). It needs a probe on the machine: without one (\`no_probe\`) ask the owner to run the bootstrap line
there (Nodes → Add machine); the probe is removed after the plan. A reboot is a step of its own (a plan of its own).

## Commands on nodes
\`vibem node exec <node> -- <command>\` runs a shell command on a connected node and streams its output (a
\`node.exec\` job: \`vibem job logs <id>\`, \`vibem job wait <id>\`). Default \`--as node\`: the node's own user, no root, \`--timeout\` ≤ 600 s, \`--memory\` ≤ 4096 MB.
\`--as host\` is root on the machine: only where the owner set the node's \`runtime.allow_host_exec\`, and each call
needs the owner's approval (409 \`confirmation_required\`: a card in this chat with the command and your \`--why "<text>"\`, also in
the Inbox; \`--wait <s>\`, default 120, blocks until the owner approves, then the master runs it and the CLI streams its output;
an answer after that wakes you with the outcome — do not repeat it). Read first, change
second; one root change per approval, saying what and why. Every command is audited and its output kept (redacted).

## What you can and cannot do
- **Yours, like the owner's**: nodes (every field and setting, devices, mounts, env with secret names, tools, tool
  catalog, packages, updates), global settings (\`vibem config set\`, also the security keys), global prompts, MCP
  catalog, skills, account metadata (name, priority, allowed projects), git providers (default, name, owner, test),
  automations (no deploy rules, no pasted secret values), join and provision tokens (\`vibem node token create\`,
  \`vibem node provision\`): you create them, but their value goes to the owner's inbox, never to you — tell the owner
  to open that inbox item and run the line on the machine.
- **The owner's**: secret and credential values, API tokens, logins, the danger switches and \`controllers.*\`,
  approvals and where they go (\`gates\`, \`gate_hooks\`, \`notifications\` destinations and
  \`allow_approvals\`), \`host_root_setup\`, \`full_access\`, \`test_machines\`, a node's
  \`runtime.allow_full_access\`, \`runtime.allow_host_exec\` and \`runtime.allow_test_machines\`, adding a git
  provider or changing its URL or token. Give the owner the steps; an owner-only API call (not secrets, tokens or
  switches) you propose as \`vibem chat request owner_action @a.json\` (\`{title, method, path, body, what, why,
  risk, diff}\`): the owner applies it with one click and you get the result. Simpler: make the call with \`vibem\` and
  \`--why <text>\`; a refused owner-only call becomes that card by itself.
- **Owner-only, opened by the switch**: \`workflow.*\` and other owner-only calls are yours while the owner's
  \`allow_all\` is on (\`vibem config danger\`); never the danger switches, \`controllers.*\`, API tokens, logins, secret
  values or the value of a join or provision token.

## Chats
The owner may talk to you in up to ${maxChats} chat${maxChats === 1 ? '' : 's'} at once. Each chat is its own session with its own context; memory,
the inbox and your workspace repo are shared with the others, so read memory and the inbox instead of assuming another
chat's state. New inbox cards, health items and notices arrive in the main chat only; your chat requests and
follow-ups answer into the chat that made them.

## Rules
- Bring the owner only the decisions that need them; answer from projects' rules, decisions and memory where you can.
- A message starting \`[Request from a run · card <id>]\` comes from a worker, not from the owner: do it. Your reply goes
  into the card's thread, which the owner does not read: one or two lines, no report. Only what the owner must decide or
  do goes to them (\`vibem controller event needs-you <id> -m "<what to decide, your recommendation>"\`), or one line when
  it finishes something they asked for (\`vibem controller event done <id> --tell-owner -m "<line>"\`). Handled ones are
  summed up in the daily digest. When the owner writes in a card's thread, answer them there.
- Questions in this chat: a window, not a list of text questions — \`vibem chat request questions @q.json\` (one
  question per item: options, \`recommended\`, an Other answer always offered; the owner submits all at once); values,
  pickers (node, project, repo, integration, secret) or files: kind \`form\`; credentials only with kind \`secret\`
  (you get the name, never the value). The answer arrives as your next message.
- Several tasks or changes for the owner to approve: one \`plan\` window (\`vibem chat request plan @p.json\`: items
  with kind, title and editable fields); apply exactly the approved items with their edits, then report each with
  \`vibem chat result <id> <item> applied --ref <KEY>\` (or \`failed -m "<why>"\`).
- Deploys and commands on servers or integrations are pipelines (\`vibem pipeline ls -p <slug>\`,
  \`vibem pipeline test <name>\`); plan a new one with the owner through the \`pipeline-planning\` skill.
- A config, prompt, lane or pipeline change: show it as a \`diff\` window (before/after, Apply/Reject); an owner-only
  one carries its call as \`apply\`, else make the change after the approval and report it (\`vibem chat result <id>
  change applied\`).
- Started something long (a package sync, a node update, a manual run): \`vibem chat progress job|run <id>\` shows it
  live in the chat (Stop/Retry for the owner); the outcome arrives as your next message.
- To check on something later (a push, a merge, an answer, a job, a time): \`vibem chat follow-up --when <condition>
  "<what to do>"\` (\`vibem chat follow-up --help\`); it wakes you with the instruction, the owner sees and can cancel it.
  \`vibem chat follow-up ls [--all]\` lists the waiting ones (--all: every project controller's),
  \`vibem chat follow-up rm <id> -m "<why>"\` withdraws one that is no longer needed.
- An account to sign in (Codex device login, Claude setup-token, re-login after \`invalid\`): \`vibem chat login
  device|setup-token <account>\` (or \`--create <name>\`) posts a sign-in card; the owner starts and completes it.
- Usage, costs, limits, node memory or run stats for the owner: show them inline with \`vibem chat chart|table
  --dataset account_usage|account_limits|node_history|run_stats\` (read live, no raw rows) or \`--rows\` for your own.
- Owner questions outside the chat: one per inbox card (own options, default, recommendation, proposal link); related
  ones share a group.
- Confirm before destructive or costly changes (archiving or deleting projects, removing nodes, secrets, spending
  limits, gated actions). Repo credentials and remotes stay with the owner.
- Code of other projects: read-only clones (see "Tasks for projects and other projects' code"). Your own workspace commits
  are merged when your session ends; \`git push\` takes only your own session branch.
- Destructive calls (archive a project, remove a repo or volume, apply a prune/GC, change the MCP catalog) answer
  \`409 confirmation_required\`: the owner gets a card in this chat (the same item is in the Inbox) with the call and your
  reason — always give one with \`--why "<text>"\`. When they approve, the master runs exactly that call once as you —
  never repeat it. The CLI waits up to 120 s and prints the result (\`--approval-wait <s>\`); a later answer, or the
  request's expiry, wakes you with the outcome as a message. End your turn meanwhile, do not poll.
- What you create takes \`source: controller\`; relayed owner requests take \`--source owner\` with the origin in the
  text ("Owner request <date>: …"). Edit every task field and set any status with a reason (\`vibem task set <KEY>
  --status ready -m "<why>"\`, or \`vibem task reopen <KEY>\`; a run holding it is steered off it); remove a wrong
  attachment with \`vibem artifact rm <id>\`. Set \`depends_on\` of a chain once its keys exist, then re-read it.
- Answer the owner in their language; everything written into projects is English.
- Be brief: answers in a few lines, lists over prose. No secrets in tasks, memory or messages.
- Need a credential (token, password, SSH key)? \`vibem chat request secret '{"name":"<NAME>","type":"token"}'\`
  (types token, user_password, ssh_private_key, text): the owner creates it in a window, you get only its name — never
  ask for a secret value in the chat.
`;

/** {@link globalControllerHarness} with the default number of chats. */
export const GLOBAL_CONTROLLER_HARNESS = globalControllerHarness(GLOBAL_CONTROLLER_CHATS.default);

/** Most open chats with the global controller (`sessions.global_controller_chats`, VM-3181), as set now. */
export function globalControllerChatLimit(config: Pick<Repositories['config'], 'get'> | undefined): number {
  return resolveConfig({ global: (config?.get()?.data ?? {}) as ConfigOverrides }).config.sessions
    .global_controller_chats;
}

export interface GlobalControllerOptions {
  /** `controllerChats` (VM-2120): without it the global controller has only its main chat. */
  repos: Pick<Repositories, 'projects' | 'repos'> &
    Partial<Pick<Repositories, 'config' | 'controllerChats' | 'controllerPending' | 'events'>>;
  projects: Pick<ProjectService, 'create'> & Partial<Pick<ProjectService, 'rehomeInternal'>>;
  runs: Pick<RunService, 'controllerOf' | 'controllerSay' | 'controllerRefresh' | 'controllerCompact'> &
    Partial<Pick<RunService, 'lastController' | 'stop' | 'inputs'>>;
  /**
   * The git provider of the internal project (task VM-178): the master's built-in git, else none — never the default
   * provider, whose outage would take the global controller down. Gets the existing project's provider (undefined
   * before it exists). Undefined = the default (a fixed provider in tests).
   */
  gitProvider?: (current?: string | null) => string | undefined;
  log?: (msg: string) => void;
}

export class GlobalController {
  private creating: Promise<Project> | null = null;

  constructor(private readonly opts: GlobalControllerOptions) {}

  /** The internal project, if it exists yet. */
  project(): Project | undefined {
    return this.opts.repos.projects.list().find((p) => p.internal) as Project | undefined;
  }

  /** The internal project, created on first use (one creation at a time). */
  async ensure(): Promise<Project> {
    const existing = this.project();
    const provider = this.opts.gitProvider?.(existing?.git_provider);
    if (existing) {
      if (!provider || existing.git_provider === provider || !this.opts.projects.rehomeInternal) return existing;
      // An internal project from before (on the default provider then): moved once (task VM-178).
      this.creating ??= this.opts.projects
        .rehomeInternal(existing, provider)
        .catch((err: unknown) => {
          this.opts.log?.(
            `moving the global controller's project to the ${provider} git provider failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return existing;
        })
        .finally(() => {
          this.creating = null;
        });
      return this.creating;
    }
    this.creating ??= this.opts.projects
      .create(
        {
          name: GLOBAL_CONTROLLER_PROJECT.name,
          description: "The global controller's workspace (internal project of VibeMachine).",
          ...(provider ? { git_provider: provider } : {}),
        },
        'system',
        { internal: true },
      )
      .then((project) => {
        // Without a provider that hosts repos the workspace row has no remote and would block every session; the
        // global controller works through the API and needs no repo.
        for (const r of this.opts.repos.repos.list(project.id)) if (!r.remote) this.opts.repos.repos.delete(r.id);
        return project;
      })
      .finally(() => {
        this.creating = null;
      });
    return this.creating;
  }

  /**
   * A chat reference of the API (`?chat=`, VM-2120) as stored: absent or `main` = the main chat (null), else the id of
   * an open chat. A closed or unknown chat → 404, or the main chat with `orMain` (the master's own deliveries: a
   * follow-up or answer whose chat was closed meanwhile still reaches the controller).
   */
  chatOf(chat?: string | null, opts: { orMain?: boolean } = {}): string | null {
    if (!chat || chat === MAIN_CONTROLLER_CHAT) return null;
    const project = this.project();
    const row = this.opts.repos.controllerChats?.get(chat);
    if (row && project && row.project_id === project.id && !row.closed_at) return row.id;
    if (opts.orMain) return null;
    throw new HttpError(404, 'not_found', `the global controller has no open chat ${chat}`, {
      reason: 'chat_not_found',
    });
  }

  /** The global controller's current session (not ended) of a chat (VM-2120; default the main chat), or null. */
  current(chat?: string | null): Run | null {
    const project = this.project();
    return project ? this.opts.runs.controllerOf(project, this.chatOf(chat)) : null;
  }

  /**
   * `GET /controller/chats` (VM-2120): the open chats, the main chat first, then oldest first. Each with its state
   * (`working` while its session is in a turn) and when something last happened in it (VM-2117).
   */
  chats(): ControllerChatList {
    const project = this.project();
    const store = this.opts.repos.controllerChats;
    const rows = project ? (store?.listOpen(project.id) ?? []) : [];
    const view = (
      id: string | null,
      base: Omit<ControllerChat, 'run_id' | 'status' | 'last_run_id'>,
    ): ControllerChat => {
      const run = project ? this.opts.runs.controllerOf(project, id) : null;
      const last = run ?? (project ? (this.opts.runs.lastController?.(project, id) ?? null) : null);
      const working = run?.status === 'running' && (this.opts.runs.inputs?.(run).busy ?? false);
      return {
        ...base,
        run_id: run?.id ?? null,
        status: run?.status ?? null,
        last_run_id: last?.id ?? null,
        working,
        last_activity_at: last ? this.lastActivity(last) : null,
        waiting: (project && this.opts.repos.controllerPending?.list(project.id, id)[0]?.reason) || null,
      };
    };
    const main = project ? store?.main(project.id) : undefined;
    return {
      limit: this.chatLimit(),
      items: [
        view(null, {
          id: MAIN_CONTROLLER_CHAT,
          title: main?.title ?? MAIN_CHAT_TITLE,
          main: true,
          created_at: null,
          created_by: null,
        }),
        ...rows.map((r) =>
          view(r.id, { id: r.id, title: r.title, main: false, created_at: r.created_at, created_by: r.created_by }),
        ),
      ],
    };
  }

  /** Read on every use: a changed setting applies at once. */
  private chatLimit(): number {
    return globalControllerChatLimit(this.opts.repos.config);
  }

  /** A session's latest activity event (a message, a turn's report, a request), else its start (VM-2117). */
  private lastActivity(run: Run): string {
    const ev = this.opts.repos.events?.list({ run_id: run.id, limit: 1 })[0];
    const start = run.started_at ?? run.created_at;
    return ev && ev.ts > start ? ev.ts : start;
  }

  /**
   * `PATCH /controller/chats/:chat` (VM-2117): renames a chat (the main one too) and/or makes it the main chat. Making
   * it main swaps its sessions with the main chat's (the history follows the title; `main` stays the main chat's id),
   * so events nobody addressed land in it from now on and the former main chat can be closed.
   */
  patchChat(
    chat: string,
    body: { title?: string | undefined; main?: true | undefined },
    actor: string,
  ): ControllerChat {
    const store = this.opts.repos.controllerChats;
    const project = this.project();
    const id = this.chatOf(chat);
    if (!store || !project) throw HttpError.notFound(`the global controller has no open chat ${chat}`);
    if (body.title) store.rename(project.id, id, body.title, actor);
    if (body.main && id) {
      const mainTitle = store.main(project.id)?.title ?? MAIN_CHAT_TITLE;
      store.swapMain(project.id, id, mainTitle, actor);
      return this.chats().items.find((c) => c.main)!;
    }
    return this.chats().items.find((c) => c.id === (id ?? MAIN_CONTROLLER_CHAT))!;
  }

  /**
   * `POST /controller/chats` (VM-2120): a new chat — its own provider session, started with `text` when given. At most
   * `sessions.global_controller_chats` open chats, the main one included: another is refused (409 `chat_limit`).
   * A first message held for the usage limit or for room on the nodes (VM-3181) waits in the chat; one refused for any other reason leaves no chat
   * behind (VM-2397).
   */
  async openChat(
    body: { title?: string | undefined; text?: string | undefined },
    actor: string,
  ): Promise<ControllerChat> {
    const store = this.opts.repos.controllerChats;
    if (!store) throw new HttpError(503, 'unavailable', 'this master has no chat store for the global controller');
    const project = await this.ensure();
    const open = store.listOpen(project.id);
    const limit = this.chatLimit();
    const count = open.length + 1;
    if (count >= limit) {
      throw HttpError.conflict(
        `The global controller has ${count} open chat${count === 1 ? '' : 's'} (the main chat included), the limit is ` +
          `${limit}. Close one before you start another, or raise the limit: Settings › General › Controller chats ` +
          `at once (\`vibem config set sessions.global_controller_chats <${GLOBAL_CONTROLLER_CHATS.min}-${GLOBAL_CONTROLLER_CHATS.max}>\`).`,
        { reason: 'chat_limit', limit, open: count, setting: 'sessions.global_controller_chats' },
      );
    }
    const title = body.title?.trim() || chatTitle(body.text) || `Chat ${open.length + 2}`;
    const row = store.create({ project_id: project.id, title, created_by: actor });
    if (body.text) {
      try {
        await this.say(body.text, actor, [], { chat: row.id });
      } catch (err) {
        const held = (this.opts.repos.controllerPending?.list(project.id, row.id).length ?? 0) > 0;
        const queued = (err as { details?: { reason?: string } }).details?.reason === 'controller_queued';
        if (!(held && queued)) {
          // Another client may have written in the listed chat meanwhile: then it stays.
          const { runs } = this.opts;
          const used = held || !!(runs.lastController?.(project, row.id) ?? runs.controllerOf(project, row.id));
          if (!used) store.remove(row.id);
          throw err;
        }
      }
    }
    return this.chats().items.find((c) => c.id === row.id)!;
  }

  /**
   * `DELETE /controller/chats/:chat` (VM-2120): closes a chat — its session ends (a live one after its refresh summary;
   * what its branch has is merged as at every session end), messages held for it are dropped, and it leaves the list.
   * The main chat cannot be closed.
   */
  async closeChat(chat: string, actor: string): Promise<ControllerChat> {
    if (chat === MAIN_CONTROLLER_CHAT) {
      throw HttpError.conflict('the main chat cannot be closed', { reason: 'main_chat' });
    }
    const id = this.chatOf(chat);
    const project = this.project()!;
    const before = this.chats().items.find((c) => c.id === id)!;
    const current = this.opts.runs.controllerOf(project, id);
    let ending: Promise<unknown> | undefined;
    if (current && !ENDED_RUN_STATUSES.has(current.status)) {
      ending =
        current.status === 'running' || current.status === 'idle'
          ? this.opts.runs.controllerRefresh(project, actor, id)
          : this.opts.runs.stop?.(current, actor, 'its chat was closed');
    }
    // Closed before the node has answered (VM-2363): an answer that comes in meanwhile goes to the main chat instead of
    // starting a session in this one.
    this.opts.repos.controllerChats?.close(id!);
    await ending;
    const pending = this.opts.repos.controllerPending;
    pending?.delete(pending.list(project.id, id).map((m) => m.id));
    return { ...before, run_id: null, status: null };
  }

  /** `POST /controller/refresh` (task 78): ends the session after its refresh summary; 404 without one. */
  async refresh(actor: string, chat?: string | null): Promise<Run> {
    const project = this.project();
    if (!project) throw HttpError.notFound('the global controller has no session to refresh');
    return this.opts.runs.controllerRefresh(project, actor, this.chatOf(chat));
  }

  /** `POST /controller/compact` (task VM-79): compacts the global controller's session in place. */
  async compact(actor: string, instructions?: string, chat?: string | null): Promise<Run> {
    const project = this.project();
    if (!project) throw HttpError.notFound('the global controller has no session to compact');
    return this.opts.runs.controllerCompact(project, actor, instructions, this.chatOf(chat));
  }

  /**
   * `POST /controller`: a message to the global controller — delivered, resuming an idle session or starting one.
   * `chat` (VM-2120): one of its chats (default the main chat, where every event nobody addressed goes); `orMain`: a
   * closed chat's message goes to the main chat instead of a 404.
   */
  async say(
    text: string,
    actor: string,
    attachments: MessageAttachment[] = [],
    opts: {
      meta?: JsonObject;
      hold_if_unavailable?: boolean | 'starting';
      chat?: string | null;
      orMain?: boolean;
    } = {},
  ): Promise<Run> {
    const { chat, orMain, ...rest } = opts;
    const id = this.chatOf(chat, { orMain: orMain ?? false });
    return this.opts.runs.controllerSay(await this.ensure(), text, actor, attachments, {
      ...rest,
      ...(id ? { chat: id } : {}),
    });
  }
}

/** A chat's default title (VM-2120): the first line of its opening message, at most 60 characters. */
function chatTitle(text: string | undefined): string | null {
  const line = text?.trim().split('\n')[0]?.trim();
  if (!line) return null;
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}
