/**
 * Pipelines (SPEC §17.45, tasks VM-986/VM-987): triggers + ordered steps (a target and a command or request) + rules.
 * They replace environments and deployments (§17.12). Definitions hold secret **names** only; values reach steps as
 * environment variables at run time (VM-988), never in the definition. Zod-checked shape here; the master validates
 * what needs the database (secrets, integrations, nodes, placeholders) and answers every problem in one 400.
 */
import { z } from 'zod';
import { BUILD_TEST_STATES, BuildChannel, BuildPackage, BuildTargetKind } from './build.js';
import { Timestamp, Ulid, Version } from './common.js';
import { DeployTargetName } from './deploy-target.js';
import { SecretRefName } from './misc.js';
import { named } from './registry.js';

/** Pipeline and step names: lower-case slugs (`deploy-web`, `build`). */
export const PipelineName = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,47}$/, 'expected a lower-case name such as deploy-web (letters, digits and -)');

/** Variable names reaching step commands as env vars; `VIBEM_*`, `GIT_*`, `DOCKER_*` are the platform's. */
export const PipelineVarName = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]{0,63}$/, 'expected an UPPER_CASE variable name')
  .refine((n) => !/^(VIBEM_|GIT_|DOCKER_)/.test(n), { message: 'VIBEM_*, GIT_* and DOCKER_* are reserved' });

export const PipelineVars = z
  .record(PipelineVarName, z.string().max(4000))
  .refine((v) => Object.keys(v).length <= 100, { message: 'at most 100 variables' });

const IntegrationRef = z.string().trim().min(1).max(64);
const NodeRef = z.string().trim().min(1).max(100);
const Host = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(/^[A-Za-z0-9.:[\]-]+$/, 'expected a host name or address');

/** `node` (§17.45.2): a container on a node with a fresh checkout of the project's repos. */
export const PipelineNodeTarget = z.strictObject({
  /** Node name; absent = the first ready node that has what the step needs. */
  node: NodeRef.optional(),
  /** Repos to check out (names); absent = all of the project's repos. */
  repos: z.array(z.string().min(1).max(100)).max(50).optional(),
  /** What to check out; absent = the trigger's ref and commit (merge branch heads for manual runs). */
  ref: z
    .strictObject({
      branch: z.string().min(1).max(255).optional(),
      tag: z.string().min(1).max(255).optional(),
      commit: z
        .string()
        .regex(/^[0-9a-f]{7,64}$/)
        .optional(),
    })
    .refine((r) => Object.keys(r).length === 1, { message: 'ref takes exactly one of branch, tag, commit' })
    .optional(),
  /** A node deploy target from the node's `deploy-targets.json` (§17.12): its filtered Docker socket. */
  docker_target: DeployTargetName.optional(),
  memory_mb: z.int().min(128).max(16_384).optional(),
});

/** A pinned SSH host public key as in known_hosts: `<type> <base64>` (VM-1203). */
const HostPublicKey = z
  .string()
  .max(4000)
  .regex(
    /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,3}$/,
    'expected an SSH public key (ssh-ed25519|ecdsa-sha2-nistp256|…|ssh-rsa <base64>)',
  );

/** `ssh`: a command on a host over SSH; the host key is pinned (§17.45.2). */
export const PipelineSshTarget = z
  .strictObject({
    host: Host,
    port: z.int().min(1).max(65_535).optional(),
    user: z
      .string()
      .regex(/^[a-z_][a-z0-9_.-]{0,31}$/i, 'expected a user name')
      .optional(),
    key_secret: SecretRefName.optional(),
    password_secret: SecretRefName.optional(),
    /** Pinned host key (`SHA256:…`); absent/null = pinned on the first connection or dry-run. */
    host_key: z
      .string()
      .regex(/^SHA256:[A-Za-z0-9+/]{43}=?$/, 'expected an OpenSSH SHA256 fingerprint (SHA256:…)')
      .nullable()
      .optional(),
    /**
     * The pinned key itself (`<type> <base64>`, VM-1203), recorded with the pin: `ssh` trusts it in the connection
     * that logs in, so a pinned step opens no extra key-exchange connection (sshd's PerSourcePenalties).
     */
    host_public_key: HostPublicKey.nullable().optional(),
    via_node: NodeRef.optional(),
    /** An SSH-host integration instead of the inline fields (§17.44). */
    integration: IntegrationRef.optional(),
  })
  .refine((t) => !(t.key_secret && t.password_secret), {
    message: 'ssh takes key_secret or password_secret, not both',
  });

/** `docker`: a remote Docker engine over TLS or SSH (VM-849). */
export const PipelineDockerTarget = z.strictObject({
  integration: IntegrationRef.optional(),
  /** `tcp://host:2376` (TLS) or `ssh://user@host`. */
  url: z
    .string()
    .regex(/^(tcp|ssh):\/\/[^\s]+$/, 'expected tcp://… or ssh://…')
    .max(500)
    .optional(),
  ca_secret: SecretRefName.optional(),
  cert_secret: SecretRefName.optional(),
  key_secret: SecretRefName.optional(),
  host_key: z
    .string()
    .regex(/^SHA256:[A-Za-z0-9+/]{43}=?$/)
    .nullable()
    .optional(),
  host_public_key: HostPublicKey.nullable().optional(),
});

/** `portainer`: a stack on a Portainer environment (VM-850). */
export const PipelinePortainerTarget = z.strictObject({
  integration: IntegrationRef,
  endpoint: z.union([z.int().min(1), z.string().min(1).max(100)]),
  stack: z.string().min(1).max(100),
  /** Compose file of the stack in the checkout. */
  file: z.string().min(1).max(500).optional(),
});

/** `kubernetes`: manifests or a Helm chart in a namespace (VM-851). */
export const PipelineKubernetesTarget = z.strictObject({
  integration: IntegrationRef,
  namespace: z.string().regex(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/, 'expected a Kubernetes namespace'),
  manifests: z.array(z.string().min(1).max(500)).max(50).optional(),
  helm: z
    .strictObject({
      chart: z.string().min(1).max(500),
      release: z.string().min(1).max(53),
      values: z.string().min(1).max(500).optional(),
    })
    .optional(),
});

/** A header value: plain text or a vault secret reference. */
export const PipelineHeaderValue = z.union([z.string().max(4000), z.strictObject({ secret: SecretRefName })]);

export const PIPELINE_HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

/** `http`: one request from the master (or a node); placeholders allowed, escaped for their position. */
export const PipelineHttpTarget = z.strictObject({
  method: z.enum(PIPELINE_HTTP_METHODS).optional(),
  url: z.string().trim().min(1).max(2000),
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,100}$/), PipelineHeaderValue).optional(),
  body: z.union([z.string().max(65_536), z.record(z.string(), z.unknown())]).optional(),
  expect_status: z.array(z.int().min(100).max(599)).min(1).max(20).optional(),
  timeout_seconds: z.int().min(1).max(600).optional(),
  via_node: NodeRef.optional(),
});

/** `agent` (VM-993, the exception: scripts first): a run with a written instruction; its verdict is the result. */
export const PipelineAgentTarget = z.strictObject({
  mode: z.enum(['research', 'test', 'chat']),
  instruction: z.string().trim().min(1).max(20_000),
  /** Names of vars or step outputs (`build.image`) handed to the run. */
  inputs: z.array(z.string().min(1).max(100)).max(20).optional(),
  token_cap: z.int().min(1000).max(10_000_000).optional(),
  account: z.string().min(1).max(100).optional(),
});

/**
 * `git` (VM-1359): a git operation on the master through the project's repo host (its `repo_host` role, or
 * `integration`), never a force push: `merge` `from` into `into` with a merge commit (a conflict fails the step with
 * the conflicting paths), `tag` `name` at `ref` (an existing tag fails the step; annotated with `message`), `check_ci`
 * (every check of the commit `ref` names green, else the step fails naming the failing and pending ones; with `check`
 * only the checks of that name count and one must exist, VM-1388). `merge` with `fast_forward` moves `into` to `from`
 * where that is a fast-forward, and with `expect` merges exactly that commit of `from` (what a `check_ci` step checked,
 * VM-1388): `from` as it was then when it moved on since (VM-1405: on hosts that merge a commit, else it refuses).
 * `check_ci` with `search` (VM-1405) takes the newest of the last `search` commits of `ref` whose `check` is green; with
 * `on_not_green: end_run` (VM-1563) none green ends the run as succeeded without the later steps. Outputs `sha` (and `tag`, `merged`). VM-1361: `read_file` the file `path` on the branch `ref` (with `field` one value of a
 * JSON file, e.g. `version` of package.json) as output `value`; `check_tag` fails when the tag `name` exists already
 * (a release refuses a version tagged before). VM-1479: `set_version` writes a version into `files` on the branch
 * `ref` in one commit (`"version"` of a JSON file, `VERSION = '…'` of a source file): `bump: patch` = the next patch
 * of `version` unless the branch is there or beyond already (the release moves develop past the version it tagged);
 * without `bump` exactly `version`, which must be higher than the branch's. VM-1563: `run_ci` starts the CI workflow
 * `workflow` (a file name with a manual trigger, GitHub `workflow_dispatch`) on the branch `ref` with `inputs`; outputs
 * `run_id` and `url` (empty when the host does not name the run yet). VM-1846: `wait_ci` waits until a CI workflow run
 * completes — `run_id` (what a `run_ci` step output), else the newest run of `workflow` on `ref` (of the commit `sha` when
 * given; none yet = it keeps waiting) — and fails with the run's URL unless it concluded `success`; outputs `run_id`,
 * `conclusion`, `url`, `sha`, `tags` (the tags at that commit, e.g. the nightly pre-release tag images.yml wrote) and
 * `release` (the address of the release of such a tag, VM-3119).
 * Project pipelines only; no `run`.
 */
export const PIPELINE_GIT_ACTIONS = [
  'merge',
  'tag',
  'check_ci',
  'read_file',
  'check_tag',
  'set_version',
  'run_ci',
  'wait_ci',
] as const;
/** The files `set_version` writes at most. */
export const SET_VERSION_FILES_MAX = 50;
const RepoPath = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((v) => !v.startsWith('/') && !v.split('/').some((p) => p === '' || p === '.' || p === '..'), {
    message: 'expected a repo-relative file path',
  });
export type PipelineGitAction = (typeof PIPELINE_GIT_ACTIONS)[number];
/** A branch, tag or commit; placeholders (`{{steps.version.outputs.tag}}`) are filled and checked at run time. */
const GitRefName = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine((v) => /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/.test(v.replace(/\{\{[^}]*\}\}/g, 'x')), {
    message: 'expected a branch, tag or commit (letters, digits, . _ / -) or a placeholder',
  });
export const PipelineGitTarget = z
  .strictObject({
    action: z.enum(PIPELINE_GIT_ACTIONS),
    /** The project's repo (name); absent = its only code repo on the integration, else its workspace repo. */
    repo: z.string().min(1).max(100).optional(),
    /** An integration name or role; absent = the project's `repo_host`. */
    integration: IntegrationRef.optional(),
    /** merge: the branch merged. */
    from: GitRefName.optional(),
    /** merge: the branch merged into. */
    into: GitRefName.optional(),
    /** merge (VM-1388): fast-forward `into` where possible instead of always writing a merge commit. */
    fast_forward: z.boolean().optional(),
    /**
     * merge (VM-1388, VM-1405): the commit of `from` that is merged (e.g. `{{steps.gate.outputs.sha}}`), also after
     * `from` moved on; it must be one of `from`'s last 100 commits, else nothing is merged.
     */
    expect: GitRefName.optional(),
    /** check_ci (VM-1388): only the checks with this name count (e.g. `Nightly gate`); missing = not green. */
    check: z.string().trim().min(1).max(200).optional(),
    /**
     * check_ci (VM-1405): look at the last `search` commits of `ref` (newest first) and take the newest whose `check`
     * is green, instead of only the commit `ref` names; needs `check`.
     */
    search: z.int().min(1).max(100).optional(),
    /**
     * check_ci (VM-1563): what a commit that is not green (with `search`: no green commit) does — `fail` the step
     * (default), or `end_run`: the step succeeds, the later steps are skipped with the reason and the run succeeds
     * (nightly-promote on a night without a green gate: nothing to promote is no failure).
     */
    on_not_green: z.enum(['fail', 'end_run']).optional(),
    /** merge: the merge commit's subject; tag: makes it an annotated tag; set_version: the commit's subject. */
    message: z.string().trim().min(1).max(2000).optional(),
    /** tag: the tag name. */
    name: GitRefName.optional(),
    /**
     * tag: what is tagged; check_ci: the commit checked (a branch, tag or commit); read_file: the branch read;
     * set_version: the branch written.
     */
    ref: GitRefName.optional(),
    /** read_file: the repo-relative file path. */
    path: RepoPath.optional(),
    /**
     * set_version (VM-1479): `X.Y.Z[-pre]` or a placeholder (`{{vars.version}}`, `{{steps.version.outputs.value}}`).
     */
    version: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine((v) => /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v) || v.includes('{{'), {
        message: 'expected a version X.Y.Z or a placeholder',
      })
      .optional(),
    /** set_version: `patch` = the next patch of `version` (none when the branch is there or beyond already). */
    bump: z.enum(['patch']).optional(),
    /** set_version: the files that carry the version; the first is the JSON file whose `version` is the branch's. */
    files: z.array(RepoPath).min(1).max(SET_VERSION_FILES_MAX).optional(),
    /** run_ci (VM-1563): the workflow file started (`nightly.yml`). */
    workflow: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._-]+\.ya?ml$/, 'expected a workflow file name like nightly.yml')
      .max(200)
      .optional(),
    /** wait_ci (VM-1846): the run waited for (`{{steps.nightly.outputs.run_id}}`); digits or a placeholder. */
    run_id: z
      .string()
      .trim()
      .max(200)
      .refine((v) => /^\d{1,20}$/.test(v) || v.includes('{{'), {
        message: 'expected a run id (digits) or a placeholder',
      })
      .optional(),
    /** wait_ci (VM-1846): without `run_id`, the newest run of the commit `sha` (`{{steps.promote.outputs.sha}}`). */
    sha: z
      .string()
      .trim()
      .max(200)
      .refine((v) => /^[0-9a-f]{7,64}$/.test(v) || v.includes('{{'), {
        message: 'expected a commit sha or a placeholder',
      })
      .optional(),
    /** run_ci: the workflow's inputs (strings; booleans as `true`/`false`). */
    inputs: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/), z.string().max(1000))
      .refine((r) => Object.keys(r).length <= 20, { message: 'at most 20 inputs' })
      .optional(),
    /** read_file: a dotted key of a JSON file (`version`, `engines.node`) whose value becomes the output `value`. */
    field: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/, 'expected a dotted JSON key like version or engines.node')
      .max(200)
      .optional(),
  })
  .superRefine((t, ctx) => {
    const need = (keys: (keyof typeof t)[]) => {
      for (const k of keys) {
        if (t[k] === undefined) ctx.addIssue({ code: 'custom', path: [k], message: `git ${t.action} needs ${k}` });
      }
    };
    const refuse = (keys: (keyof typeof t)[]) => {
      for (const k of keys) {
        if (t[k] !== undefined) {
          ctx.addIssue({ code: 'custom', path: [k], message: `git ${t.action} takes no ${k}` });
        }
      }
    };
    const setVersion = ['version', 'bump', 'files'] as const;
    if (t.action !== 'run_ci' && t.action !== 'wait_ci') refuse(['workflow']);
    if (t.action !== 'run_ci') refuse(['inputs']);
    if (t.action !== 'wait_ci') refuse(['run_id', 'sha']);
    if (t.action === 'merge') {
      need(['from', 'into']);
      refuse(['name', 'ref', 'path', 'field', 'check', 'search', 'on_not_green', ...setVersion]);
    } else if (t.action === 'tag') {
      need(['name', 'ref']);
      refuse(['from', 'into', 'path', 'field', 'fast_forward', 'expect', 'check', 'search', 'on_not_green']);
      refuse([...setVersion]);
    } else if (t.action === 'read_file') {
      need(['ref', 'path']);
      refuse(['from', 'into', 'name', 'message', 'fast_forward', 'expect', 'check', 'search', 'on_not_green']);
      refuse([...setVersion]);
    } else if (t.action === 'check_tag') {
      need(['name']);
      refuse(['from', 'into', 'ref', 'message', 'path', 'field', 'fast_forward', 'expect', 'check', 'search']);
      refuse(['on_not_green']);
      refuse([...setVersion]);
    } else if (t.action === 'run_ci') {
      need(['workflow', 'ref']);
      refuse(['from', 'into', 'name', 'message', 'path', 'field', 'fast_forward', 'expect', 'check', 'search']);
      refuse(['on_not_green', ...setVersion]);
    } else if (t.action === 'wait_ci') {
      need(['workflow', 'ref']);
      refuse(['from', 'into', 'name', 'message', 'path', 'field', 'fast_forward', 'expect', 'check', 'search']);
      refuse(['on_not_green', ...setVersion]);
    } else if (t.action === 'set_version') {
      need(['ref', 'version', 'files']);
      refuse(['from', 'into', 'name', 'path', 'field', 'fast_forward', 'expect', 'check', 'search']);
      refuse(['on_not_green']);
    } else {
      need(['ref']);
      refuse(['from', 'into', 'name', 'message', 'path', 'field', 'fast_forward', 'expect', ...setVersion]);
      if (t.search !== undefined && t.check === undefined) {
        ctx.addIssue({ code: 'custom', path: ['search'], message: 'git check_ci with search needs check' });
      }
    }
  });

/** A line that credits a co-author: publish commits have exactly one author. */
export const CO_AUTHOR_LINE = /^\s*co-authored-by\s*:/im;
/** The largest file a publish step lets through when it names no limit. */
export const PUBLISH_MAX_FILE_MB = 10;

/**
 * `publish` (VM-3119): a clean export of the checkout becomes one commit on top of another repo's branch. The step's
 * `run` writes the export into `$VIBEM_EXPORT_DIR` (with `dir` that folder of the checkout, which may also be published
 * as it is, without `run`), `check` must succeed in it. The master scans the new commit, the owner approves the diff
 * against the destination, and only then is it pushed, never forced. A destination branch with commits VibeMachine did
 * not make stops the step and asks. Project pipelines only.
 */
export const PipelinePublishTarget = z.strictObject({
  /** The destination: a repo of the project (name); it may live on any git host. */
  to: z.string().min(1).max(100),
  /** The destination's branch; absent = its merge branch. */
  branch: GitRefName.optional(),
  /** Author and committer of the publish commits. */
  author: z.strictObject({
    name: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[^<>\p{Cc}]+$/u, 'expected a name without < > or line breaks'),
    email: z.email().max(200),
  }),
  /** The folder of the checkout that is published; absent = a fresh directory `run` fills. */
  dir: RepoPath.optional(),
  /** The project's own check (`sh -c` in the exported folder); a failure stops the step. */
  check: z.string().trim().min(1).max(8000).optional(),
  /** The commit message; default `Publish <tag>` or `Publish <date>`. */
  message: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .refine((v) => !CO_AUTHOR_LINE.test(v), { message: 'publish commits carry no co-author lines' })
    .optional(),
  /** A new tag on the publish commit (`{{trigger.ref}}` of a tag trigger works). */
  tag: GitRefName.optional(),
  /** Larger files stop the step (default 10). */
  max_file_mb: z.int().min(1).max(100).optional(),
  /** Findings of the scan that are fine: fingerprints as the step log lists them, or a private address. */
  allow: z.array(z.string().trim().min(1).max(500)).max(200).optional(),
  /** Where the export runs and what it checks out, as in a `node` step. */
  node: NodeRef.optional(),
  repos: PipelineNodeTarget.shape.repos,
  ref: PipelineNodeTarget.shape.ref,
  memory_mb: PipelineNodeTarget.shape.memory_mb,
});

export const PIPELINE_TARGET_KINDS = [
  'node',
  'ssh',
  'docker',
  'portainer',
  'kubernetes',
  'http',
  'agent',
  'git',
  'publish',
] as const;
export type PipelineTargetKind = (typeof PIPELINE_TARGET_KINDS)[number];
/** Targets whose steps take a shell command (`run`). */
export const PIPELINE_COMMAND_TARGETS: readonly PipelineTargetKind[] = ['node', 'ssh', 'docker', 'publish'];

/** Where a step runs: exactly one target kind, e.g. `{ssh: {host, user, key_secret}}`. */
export const PipelineTarget = named(
  'PipelineTarget',
  z
    .strictObject({
      node: PipelineNodeTarget.optional(),
      ssh: PipelineSshTarget.optional(),
      docker: PipelineDockerTarget.optional(),
      portainer: PipelinePortainerTarget.optional(),
      kubernetes: PipelineKubernetesTarget.optional(),
      http: PipelineHttpTarget.optional(),
      agent: PipelineAgentTarget.optional(),
      git: PipelineGitTarget.optional(),
      publish: PipelinePublishTarget.optional(),
    })
    .refine((t) => Object.values(t).filter((v) => v !== undefined).length === 1, {
      message: `a target names exactly one of ${PIPELINE_TARGET_KINDS.join(', ')}`,
    }),
);
export type PipelineTarget = z.infer<typeof PipelineTarget>;

/** The kind of a (valid) target. */
export function pipelineTargetKind(t: PipelineTarget): PipelineTargetKind {
  return PIPELINE_TARGET_KINDS.find((k) => t[k] !== undefined) ?? 'node';
}

/**
 * A build a pipeline takes as input (VM-3142): the recommended build of `package` in `channel`, fixed when the run is
 * created. Steps get it as `VIBEM_BUILD_<NAME>_VERSION`, `_COMMIT`, `_FILE`, `_IMAGE`, ….
 */
export const PipelineBuildInput = named(
  'PipelineBuildInput',
  z.strictObject({ name: PipelineName, package: BuildPackage, channel: BuildChannel }),
);
export type PipelineBuildInput = z.infer<typeof PipelineBuildInput>;
export const PIPELINE_BUILDS_MAX = 10;

/** Text with placeholders, filled once the step succeeded (its own outputs too: `{{steps.<this step>.outputs.x}}`). */
const RecordText = z.string().trim().min(1).max(500);

/** Whether `path` names a file inside a checkout: relative, no `.` or `..` part, `*` only in the file name. */
const insideCheckout = (path: string) => {
  const parts = path.split('/');
  return (
    !/[\\\p{Cc}]/u.test(path) &&
    parts.every((p) => p !== '' && p !== '.' && p !== '..') &&
    !parts.slice(0, -1).some((p) => p.includes('*'))
  );
};

/** The build a step made (VM-3142): recorded when the step succeeded. */
export const PipelineRecordBuild = named(
  'PipelineRecordBuild',
  z
    .strictObject({
      package: BuildPackage,
      channel: BuildChannel.optional(),
      /** Image reference, with its digest here or in `digest`. */
      image: RecordText.optional(),
      digest: RecordText.optional(),
      /** The id of a stored artifact, instead of an image. */
      artifact: RecordText.optional(),
      /**
       * A file the step left in its checkout (VM-3148; node and docker steps): the node stores it as an artifact of the
       * project. Relative path, `*` in the file name matches any text; exactly one file must match. No placeholders.
       */
      file: RecordText.refine((f) => !f.includes('{{'), { message: 'file takes no placeholders, use * instead' })
        .refine(insideCheckout, { message: 'file is a path inside the checkout, with * only in the file name' })
        .optional(),
      version: RecordText.optional(),
      /** Default: the commit the run checked out (of `repo`, or of its only repo). */
      commit: RecordText.optional(),
      repo: z.string().min(1).max(100).optional(),
      tests: z.enum(BUILD_TEST_STATES).optional(),
      recommended: z.boolean().optional(),
      notes: RecordText.optional(),
    })
    .refine((b) => [b.image, b.artifact, b.file].filter((v) => v !== undefined).length === 1, {
      message: 'record_build takes exactly one of image, artifact and file',
    })
    .refine((b) => b.digest === undefined || b.image !== undefined, { message: 'digest goes with image' }),
);
export type PipelineRecordBuild = z.infer<typeof PipelineRecordBuild>;

/** Where a step installed a build (VM-3142): recorded when the step succeeded. */
export const PipelineRecordInstall = named(
  'PipelineRecordInstall',
  z
    .strictObject({
      /** One of the pipeline's `builds` by its name. */
      build: PipelineName.optional(),
      /** Or the package of a build a step of this run recorded. */
      package: BuildPackage.optional(),
      kind: BuildTargetKind,
      target: RecordText,
      note: RecordText.optional(),
    })
    .refine((i) => (i.build === undefined) !== (i.package === undefined), {
      message: 'an installation names either build (an input) or package (recorded in this run)',
    }),
);
export type PipelineRecordInstall = z.infer<typeof PipelineRecordInstall>;

export const PipelineStep = named(
  'PipelineStep',
  z.strictObject({
    name: PipelineName,
    target: PipelineTarget,
    /** Shell command (`sh -c`) of node, ssh and docker steps; values come as env vars, never pasted in. */
    run: z.string().trim().min(1).max(8000).optional(),
    env: PipelineVars.optional(),
    /** Default 15. */
    timeout_minutes: z.int().min(1).max(720).optional(),
    /** Default 0. */
    retries: z.int().min(0).max(10).optional(),
    /** Default 30. */
    retry_delay_seconds: z.int().min(0).max(3600).optional(),
    /** Default `stop`. */
    on_failure: z.enum(['stop', 'continue', 'rollback']).optional(),
    /**
     * A step that is safe to run again (a wait or a check, VM-1025): a master restart or shutdown while it runs puts the
     * run back in the queue at this step instead of failing it. Default false: a deploy step never runs twice unasked.
     */
    resume_after_restart: z.boolean().optional(),
    record_build: PipelineRecordBuild.optional(),
    record_installs: z.array(PipelineRecordInstall).max(20).optional(),
  }),
);
export type PipelineStep = z.infer<typeof PipelineStep>;

/** How a CI workflow run ended (GitHub's `conclusion`), for `ci` triggers (VM-1845). */
export const CI_CONCLUSIONS = [
  'success',
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'neutral',
  'skipped',
  'startup_failure',
] as const;

export const PIPELINE_TRIGGER_TYPES = [
  'manual',
  'task',
  'milestone_done',
  'merge',
  'tag',
  'schedule',
  'webhook',
  'ci',
] as const;
export type PipelineTriggerType = (typeof PIPELINE_TRIGGER_TYPES)[number];

const Labels = z.array(z.string().min(1).max(100)).max(20);

/** When a pipeline runs (§17.45.3); each trigger fires once per event. */
export const PipelineTrigger = named(
  'PipelineTrigger',
  z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('manual') }),
    z.strictObject({
      type: z.literal('task'),
      to: z.enum(['verified', 'done']),
      labels: Labels.optional(),
      task_type: z.string().min(1).max(40).optional(),
      milestone: z.string().min(1).max(100).optional(),
    }),
    z.strictObject({ type: z.literal('milestone_done'), milestone: z.string().min(1).max(100).optional() }),
    z.strictObject({
      type: z.literal('merge'),
      repo: z.string().min(1).max(100).optional(),
      branch: z.string().min(1).max(255).optional(),
    }),
    z.strictObject({
      type: z.literal('tag'),
      repo: z.string().min(1).max(100).optional(),
      /** Glob (`v*`); default every tag. */
      pattern: z.string().min(1).max(255).optional(),
    }),
    z.strictObject({ type: z.literal('schedule'), cron: z.string().trim().min(1).max(200) }),
    /** `POST /pipelines/:id/hooks` signed with HMAC-SHA256 of the body; the key is this vault secret. */
    z.strictObject({ type: z.literal('webhook'), secret: SecretRefName }),
    /**
     * A completed CI workflow run of the project's repos (VM-1845; the `git.workflow_run` events of VM-1421, from the
     * host's webhook or polled): `workflow` by its name (`Nightly`) or file (`nightly.yml`), `branch` (default any) and
     * `conclusion` (default any). Project pipelines only.
     */
    z.strictObject({
      type: z.literal('ci'),
      workflow: z.string().trim().min(1).max(200),
      branch: z.string().trim().min(1).max(255).optional(),
      conclusion: z.enum(CI_CONCLUSIONS).optional(),
    }),
  ]),
);
export type PipelineTrigger = z.infer<typeof PipelineTrigger>;

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM (24 h)');

/** `days`: `mon-fri`, `sat,sun`, `daily`, … */
export const PipelineWindow = z.strictObject({
  days: z
    .string()
    .trim()
    .toLowerCase()
    .regex(
      /^(daily|(mon|tue|wed|thu|fri|sat|sun)(-(mon|tue|wed|thu|fri|sat|sun))?(,(mon|tue|wed|thu|fri|sat|sun)(-(mon|tue|wed|thu|fri|sat|sun))?)*)$/,
      'expected daily or days such as mon-fri or sat,sun',
    ),
  from: HHMM,
  to: HHMM,
});

const ConditionValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const PipelineRules = named(
  'PipelineRules',
  z.strictObject({
    /** Conditions on the trigger's event data (`data.to: [verified]`), the automations syntax (§17.11). */
    if: z.record(z.string().min(1).max(200), z.union([ConditionValue, z.array(ConditionValue).max(50)])).optional(),
    /** Default `queue`. */
    concurrency: z.enum(['queue', 'replace', 'skip']).optional(),
    windows: z.array(PipelineWindow).max(20).optional(),
    /** Outside the windows: wait for the next one (default) or skip. */
    window_policy: z.enum(['wait', 'skip']).optional(),
    /** Loop guard; default 10. */
    max_per_hour: z.int().min(1).max(1000).optional(),
  }),
);
export type PipelineRules = z.infer<typeof PipelineRules>;

export const PipelineSecretRef = z.strictObject({ env: PipelineVarName, secret: SecretRefName });

/** The definition: what YAML files and the editor hold. */
const DefinitionFields = {
  description: z.string().max(4000).optional(),
  enabled: z.boolean().optional(),
  triggers: z.array(PipelineTrigger).max(20).optional(),
  rules: PipelineRules.optional(),
  vars: PipelineVars.optional(),
  secrets: z.array(PipelineSecretRef).max(50).optional(),
  builds: z.array(PipelineBuildInput).max(PIPELINE_BUILDS_MAX).optional(),
  steps: z.array(PipelineStep).min(1).max(50).optional(),
  rollback_steps: z.array(PipelineStep).max(50).optional(),
  /** An approval inbox card before every run (§17.45.4); default false. Turning it off is owner-only. */
  approval: z.boolean().optional(),
  /** Runs of the project may start it manually (`vibem pipeline run --wait`); default false; owner-only to turn on. */
  runs_may_run: z.boolean().optional(),
};

export const Pipeline = named(
  'Pipeline',
  z.object({
    id: Ulid,
    version: Version,
    /** null = a global pipeline (owner-only). */
    project_id: Ulid.nullable(),
    name: PipelineName,
    description: z.string(),
    enabled: z.boolean(),
    triggers: z.array(PipelineTrigger),
    rules: PipelineRules,
    vars: z.record(z.string(), z.string()),
    secrets: z.array(PipelineSecretRef),
    /** Recommended builds its runs take as input (VM-3142). */
    builds: z.array(PipelineBuildInput),
    steps: z.array(PipelineStep),
    rollback_steps: z.array(PipelineStep),
    approval: z.boolean(),
    runs_may_run: z.boolean(),
    /** Who created it (`owner`, `controller:<project>`). */
    created_by: z.string(),
    /** Vault secrets it names that do not exist (VM-2190): it cannot run until they are set. Answers only. */
    missing_secrets: z.array(z.string()).optional(),
    created_at: Timestamp,
    updated_at: Timestamp,
  }),
  'Pipeline (SPEC §17.45): triggers, rules and ordered steps on targets',
);
export type Pipeline = z.infer<typeof Pipeline>;

/** YAML text of a definition (`vibem pipeline add|set -f file.yaml`): parsed by the master, fields as below. */
const YamlText = z.string().min(1).max(200_000);

export const PipelineCreate = named(
  'PipelineCreate',
  z.strictObject({
    /** Project id or slug; omitted = global (owner only). */
    project: z.string().min(1).max(200).optional(),
    /** Required unless `yaml` names it. */
    name: PipelineName.optional(),
    ...DefinitionFields,
    /** The whole definition as YAML (other fields given here win over it). */
    yaml: YamlText.optional(),
  }),
);
export type PipelineCreate = z.infer<typeof PipelineCreate>;

export const PipelinePatch = named(
  'PipelinePatch',
  z.strictObject({
    name: PipelineName.optional(),
    ...DefinitionFields,
    /** Fields as YAML (the keys it has replace the pipeline's; other fields given here win over it). */
    yaml: YamlText.optional(),
  }),
);
export type PipelinePatch = z.infer<typeof PipelinePatch>;

/** `POST /pipelines/:id/test` (dry-run, §17.45.5): optional variables and an event to evaluate the triggers on. */
export const PipelineTestRequest = named(
  'PipelineTestRequest',
  z.strictObject({
    vars: PipelineVars.optional(),
    /** Event seq to match the triggers and conditions against; absent = a manual run. */
    event: z.int().min(1).optional(),
  }),
);
export type PipelineTestRequest = z.infer<typeof PipelineTestRequest>;

export const PipelineCheck = z.object({
  check: z.string(),
  /** `ok`, `warn` (runs, but look at it) or `error` (the run would fail here). */
  status: z.enum(['ok', 'warn', 'error']),
  detail: z.string(),
});
export type PipelineCheck = z.infer<typeof PipelineCheck>;

/** The dry-run's plan: no step ran; targets were only logged in to (VM-2192). */
export const PipelinePlan = named(
  'PipelinePlan',
  z.object({
    pipeline: z.string(),
    version: Version,
    /** No `error` check anywhere. */
    ok: z.boolean(),
    /** The event (if any) and which triggers it matches, with the conditions' verdict. */
    trigger: z.object({
      type: z.string(),
      event_seq: z.int().nullable(),
      matches: z.boolean(),
      detail: z.string(),
    }),
    approval: z.boolean(),
    checks: z.array(PipelineCheck),
    steps: z.array(
      z.object({
        name: z.string(),
        target: z.enum(PIPELINE_TARGET_KINDS),
        /** One line: where it runs and what it does (`ssh deploy@192.0.2.10: ./update.sh`). */
        summary: z.string(),
        env: z.array(z.string()),
        checks: z.array(PipelineCheck),
      }),
    ),
    rollback_steps: z.array(z.object({ name: z.string(), target: z.enum(PIPELINE_TARGET_KINDS), summary: z.string() })),
  }),
);
export type PipelinePlan = z.infer<typeof PipelinePlan>;

// ── runs (SPEC §17.45.5, task VM-988) ─────────────────────────────────────────

export const PIPELINE_RUN_STATUSES = [
  'queued',
  'waiting_window',
  'waiting_approval',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'rejected',
  'skipped',
] as const;
export type PipelineRunStatus = (typeof PIPELINE_RUN_STATUSES)[number];
/** Statuses a run never leaves. */
export const PIPELINE_RUN_TERMINAL: readonly PipelineRunStatus[] = [
  'succeeded',
  'failed',
  'cancelled',
  'rejected',
  'skipped',
];

export const PIPELINE_STEP_STATUSES = ['pending', 'running', 'succeeded', 'failed', 'skipped', 'cancelled'] as const;
export type PipelineStepStatus = (typeof PIPELINE_STEP_STATUSES)[number];

/** Step outputs (`key=value` lines of `$VIBEM_OUTPUT`): at most 64 keys of 4 KiB each. */
export const PIPELINE_OUTPUT_MAX_KEYS = 64;
export const PIPELINE_OUTPUT_MAX_BYTES = 4096;
/** Tail of a step's log that is kept (§17.45.5). */
export const PIPELINE_STEP_LOG_MAX_BYTES = 256 * 1024;

export const PipelineRunStep = named(
  'PipelineRunStep',
  z.object({
    name: z.string(),
    /** `main` steps, or `rollback` steps (run after a step failed with `on_failure: rollback`). */
    phase: z.enum(['main', 'rollback']),
    target: z.enum(PIPELINE_TARGET_KINDS),
    status: z.enum(PIPELINE_STEP_STATUSES),
    attempts: z.int(),
    exit_code: z.int().nullable(),
    started_at: Timestamp.nullable(),
    ended_at: Timestamp.nullable(),
    duration_ms: z.int().nullable(),
    /** What the step wrote to `$VIBEM_OUTPUT` (later steps get `VIBEM_STEP_<STEP>_<KEY>`). */
    outputs: z.record(z.string(), z.string()),
    /**
     * Why it failed or was skipped (`timed out after 15 min`, `copied from run …`); of a succeeded step, what it could
     * not record (`record_build`, `record_installs`).
     */
    error: z.string().nullable(),
  }),
);
export type PipelineRunStep = z.infer<typeof PipelineRunStep>;

export const PipelineRunTrigger = z.object({
  type: z.string(),
  event_seq: z.int().nullable(),
  /** Git ref and commit the trigger names (merge, tag), else null. */
  ref: z.string().nullable(),
  sha: z.string().nullable(),
  /** The event's data (or the webhook body); reaches steps only as `VIBEM_TRIGGER_JSON`. */
  data: z.record(z.string(), z.unknown()),
});
export type PipelineRunTrigger = z.infer<typeof PipelineRunTrigger>;

/** An input build as a run got it (VM-3142): it stays the same when another build is recommended meanwhile. */
export const PipelineRunBuild = named(
  'PipelineRunBuild',
  PipelineBuildInput.extend({
    /** null: the channel had no recommended build when the run was created; the run fails before its first step. */
    build: z
      .object({
        id: Ulid,
        number: z.int().min(1),
        build_version: z.string().nullable(),
        repo: z.string().nullable(),
        commit: z.string().nullable(),
        artifact_id: Ulid.nullable(),
        file: z.object({ name: z.string(), size: z.int().min(0), sha256: z.string() }).nullable(),
        image: z.object({ ref: z.string(), digest: z.string().nullable() }).nullable(),
      })
      .nullable(),
  }),
);
export type PipelineRunBuild = z.infer<typeof PipelineRunBuild>;

export const PipelineRun = named(
  'PipelineRun',
  z.object({
    id: Ulid,
    version: Version,
    pipeline_id: Ulid,
    pipeline_name: z.string(),
    /** The definition version the run uses (a rerun keeps it). */
    pipeline_version: z.int(),
    project_id: Ulid.nullable(),
    trigger: PipelineRunTrigger,
    /** Variables given for this run (`--var`), on top of the pipeline's. */
    vars: z.record(z.string(), z.string()),
    /**
     * Commits by repo name that the run's node steps check out: what the first one got, or a rerun's from the old run
     * (VM-2476). Null: the run is older than this record.
     */
    commits: z.record(z.string(), z.string()).nullable(),
    /** The input builds (VM-3142); a rerun keeps the old run's. Null: the run is older than this record. */
    builds: z.array(PipelineRunBuild).nullable(),
    status: z.enum(PIPELINE_RUN_STATUSES),
    steps: z.array(PipelineRunStep),
    /** The run this one reruns (`/rerun`), and the step it started from. */
    rerun_of: Ulid.nullable(),
    from_step: z.string().nullable(),
    /** The `pipeline_run` job (§17.20) once the run got its turn. */
    job_id: Ulid.nullable(),
    error: z.string().nullable(),
    created_by: z.string(),
    created_at: Timestamp,
    started_at: Timestamp.nullable(),
    ended_at: Timestamp.nullable(),
  }),
  'A run of a pipeline (SPEC §17.45.5): its trigger, status and steps',
);
export type PipelineRun = z.infer<typeof PipelineRun>;

/** `GET /pipeline-runs/:id`: the run with every step's log (redacted tail) and the card it waits for. */
export const PipelineRunDetail = named(
  'PipelineRunDetail',
  PipelineRun.extend({
    logs: z.record(z.string(), z.string()),
    /** The open inbox item a `waiting_approval` run waits for (VM-2727); absent/null = none. */
    approval_item_id: Ulid.nullable().optional(),
  }),
);
export type PipelineRunDetail = z.infer<typeof PipelineRunDetail>;

/** `POST /pipelines/:id/run`: a manual run. */
export const PipelineRunRequest = named(
  'PipelineRunRequest',
  z.strictObject({
    /** Variables for this run, on top of the pipeline's (the run records them; a rerun reuses them). */
    vars: PipelineVars.optional(),
    /** Start at this step (name or 1-based number); earlier steps are skipped. */
    from_step: z.union([PipelineName, z.int().min(1)]).optional(),
  }),
);
export type PipelineRunRequest = z.infer<typeof PipelineRunRequest>;

/** `POST /pipeline-runs/:id/rerun`: the same version, trigger, commits and vars, from a step (default the failed one). */
export const PipelineRerunRequest = named(
  'PipelineRerunRequest',
  z.strictObject({ from_step: z.union([PipelineName, z.int().min(1)]).optional() }),
);
export type PipelineRerunRequest = z.infer<typeof PipelineRerunRequest>;
