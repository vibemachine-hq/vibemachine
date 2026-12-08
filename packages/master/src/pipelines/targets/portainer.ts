/**
 * The `portainer` pipeline target (SPEC §17.45.2, task VM-850): deploys a stack on a Portainer environment through a
 * Portainer integration (§17.44: provider `portainer`, kind `deploy`, `url` + an API token as `auth.secret`).
 *
 * The step runs like a node step (a container on a node with a fresh checkout, so the compose file `file` — default
 * `docker-compose.yml` — is the repo's at the step's commits) and calls Portainer's API there with `curl` and `jq` (both
 * in the run image); the token goes into a header file of a private temp dir, never into argv or the log.
 * - **Deploy**: the stack (by name on the environment; `endpoint` is its id or name) is updated with the file, keeping
 *   its env (`prune`), or created when it does not exist. The version it replaced is recorded: the stack file before
 *   the update, or "created" for a new stack.
 * - **Rollback**: a portainer step that runs as a rollback step (`rollback_steps`) for a stack a step of the same run
 *   deployed puts back the recorded version: the previous stack file, or removes a stack the run created. Without a
 *   recorded version it deploys its `file` like any step.
 * Outputs: `stack_id`, `endpoint_id`. The recorded version stays with the target for the run (it can be larger than an
 * output may be).
 */
import type { PipelineStep } from '@vibem/shared';
import type {
  PipelineStepContext,
  PipelineStepResult,
  PipelineTargetPipeline,
  PipelineTargetRunner,
} from '../targets.js';
import { DEFAULT_TIMEOUT_MIN, MAX_TIMEOUT_S, type NodeTarget } from './node.js';
import { outputMarker, parseOutputsText, RECORD_ENV, RECORD_FN, recordingLog } from './shell.js';

/** What the target needs of an integration (never the token's value). */
export interface PortainerIntegration {
  provider: string;
  url: string | null;
  /** Vault secret name of the API token. */
  secret: string | null;
  enabled: boolean;
}

/** What a step target needs of an integration (never a credential's value): `IntegrationService.forStep`. */
export interface StepIntegration extends PortainerIntegration {
  /** Further credentials by purpose (vault names), e.g. a cluster's `ca`. */
  extra: Record<string, string>;
  /** Provider settings (never secrets), e.g. a Docker host's `docker_host` (VM-1157). */
  settings?: Record<string, unknown>;
}

export interface PortainerTargetOptions {
  node: Pick<NodeTarget, 'runOnNode'>;
  /** The integration by id or name, undefined when missing or not allowed for the project (`null`: global). */
  integration(ref: string, projectId: string | null): PortainerIntegration | undefined;
}

type PortainerSettings = NonNullable<PipelineStep['target']['portainer']>;

const DEFAULT_FILE = 'docker-compose.yml';
/** Recorded version marker for a stack the run created (its rollback removes it). */
const CREATED = '-';

/** The deploy/rollback script (POSIX sh, curl, jq); its inputs are the `VIBEM_PORTAINER_*` session env. */
export const PORTAINER_SCRIPT = String.raw`fail() { echo "portainer: $*" >&2; exit 1; }
command -v curl >/dev/null || fail "no curl in the step container"
command -v jq >/dev/null || fail "no jq in the step container"
d="$(mktemp -d)" || exit 1
trap 'rm -rf "$d"' EXIT
(umask 077; printf 'X-API-Key: %s\n' "$VIBEM_PORTAINER_TOKEN" > "$d/h")
unset VIBEM_PORTAINER_TOKEN
base="${'$'}{VIBEM_PORTAINER_URL%/}/api"
${RECORD_FN}
# Each call ends within the step (VM-1286): a hanging API must not let the node kill the step unreported.
api() {
  code="$(curl -sS --max-time "${'$'}{VIBEM_PORTAINER_MAX_TIME:-60}" -o "$d/out" -w '%{http_code}' -X "$1" -H @"$d/h" -H 'Content-Type: application/json' ${'$'}{3:+--data-binary @$3} "$base$2")" || fail "$1 $2: no answer from $VIBEM_PORTAINER_URL"
  case "$code" in 2??) ;; *) fail "$1 $2: HTTP $code: $(head -c 500 "$d/out")";; esac
}
ep="$VIBEM_PORTAINER_ENDPOINT"
case "$ep" in
  ''|*[!0-9]*)
    api GET /endpoints
    ep="$(jq -r --arg n "$VIBEM_PORTAINER_ENDPOINT" '[.[] | select(.Name == $n)][0].Id // empty' "$d/out")"
    [ -n "$ep" ] || fail "no environment named $VIBEM_PORTAINER_ENDPOINT";;
esac
stack="$VIBEM_PORTAINER_STACK"
api GET /stacks
id="$(jq -r --arg s "$stack" --argjson e "$ep" '[.[] | select(.Name == $s and .EndpointId == $e)][0].Id // empty' "$d/out")"
env="$(jq -c --arg s "$stack" --argjson e "$ep" '[.[] | select(.Name == $s and .EndpointId == $e)][0].Env // []' "$d/out")"
mode=deploy
if [ "${'$'}{VIBEM_PORTAINER_RESTORE+set}" = set ]; then
  if [ "$VIBEM_PORTAINER_RESTORE" = "-" ]; then mode=remove; else mode=restore; fi
fi
if [ "$mode" = remove ]; then
  [ -n "$id" ] || { echo "portainer: stack $stack is already gone"; exit 0; }
  api DELETE "/stacks/$id?endpointId=$ep"
  echo "portainer: removed stack $stack (id $id), which this run created"
  exit 0
fi
if [ "$mode" = restore ]; then
  printf '%s' "$VIBEM_PORTAINER_RESTORE" | base64 -d > "$d/file" || fail "the recorded version does not decode"
  echo "portainer: rolling back stack $stack to the version before this run"
else
  [ -f "$VIBEM_PORTAINER_FILE" ] || fail "no compose file $VIBEM_PORTAINER_FILE in the checkout"
  cp "$VIBEM_PORTAINER_FILE" "$d/file"
fi
if [ -n "$id" ]; then
  api GET "/stacks/$id/file"
  jq -j '.StackFileContent' "$d/out" > "$d/prev"
  if [ "$mode" = deploy ]; then
    echo "previous_stack_b64=$(base64 < "$d/prev" | tr -d '\n')" >> "$VIBEM_OUTPUT"
    vibem_record "previous_stack_b64=$(base64 < "$d/prev" | tr -d '\n')"
  fi
  jq -n --rawfile f "$d/file" --argjson env "$env" '{stackFileContent: $f, env: $env, prune: true, pullImage: false}' > "$d/body"
  api PUT "/stacks/$id?endpointId=$ep" "$d/body"
  echo "portainer: updated stack $stack (id $id) on environment $ep"
else
  jq -n --rawfile f "$d/file" --arg n "$stack" '{name: $n, stackFileContent: $f, env: []}' > "$d/body"
  [ "$mode" = deploy ] && vibem_record "previous_stack_b64=-"
  api POST "/stacks/create/standalone/string?endpointId=$ep" "$d/body"
  id="$(jq -r '.Id' "$d/out")"
  [ "$mode" = deploy ] && echo "previous_stack_b64=-" >> "$VIBEM_OUTPUT"
  echo "portainer: created stack $stack (id $id) on environment $ep"
fi
echo "stack_id=$id" >> "$VIBEM_OUTPUT"
echo "endpoint_id=$ep" >> "$VIBEM_OUTPUT"
`;

function settings(step: PipelineStep): PortainerSettings {
  const t = step.target.portainer;
  if (!t) throw new Error(`step ${step.name} is not a portainer step`);
  return t;
}

const stackKey = (runId: string, t: PortainerSettings) => `${runId}|${t.integration}|${t.endpoint}|${t.stack}`;

export class PortainerTarget implements PipelineTargetRunner {
  /** `<run>|<integration>|<endpoint>|<stack>` → the version a step of the run replaced (base64 file or `-`). */
  private readonly recorded = new Map<string, string>();

  constructor(private readonly opts: PortainerTargetOptions) {}

  validate(step: PipelineStep, pipeline: PipelineTargetPipeline): string[] {
    const t = settings(step);
    const out: string[] = [];
    if (pipeline.project_id === null) out.push('a portainer step needs a project (it deploys a file of its checkout)');
    const row = this.opts.integration(t.integration, pipeline.project_id);
    if (row) {
      if (row.provider !== 'portainer')
        out.push(`integration: ${t.integration} is a ${row.provider} integration, not portainer`);
      if (!row.url) out.push(`integration: ${t.integration} has no url`);
      if (!row.secret) out.push(`integration: ${t.integration} has no API token (auth.secret)`);
    }
    return out;
  }

  async run(ctx: PipelineStepContext): Promise<PipelineStepResult> {
    const t = settings(ctx.step);
    const problems = this.validate(ctx.step, { id: ctx.run.pipeline_id, project_id: ctx.run.project_id, name: '' });
    const row = this.opts.integration(t.integration, ctx.run.project_id);
    if (!row) problems.push(`integration ${t.integration} not found (or not allowed for this project)`);
    else if (!row.enabled) problems.push(`integration ${t.integration} is disabled`);
    if (problems.length) throw new Error(`portainer: ${problems.join('; ')}`);
    const key = stackKey(ctx.run.id, t);
    const restore = ctx.phase === 'rollback' ? this.recorded.get(key) : undefined;
    const env: Record<string, string> = {
      VIBEM_PORTAINER_URL: row!.url!,
      VIBEM_PORTAINER_TOKEN: ctx.secret(row!.secret!),
      VIBEM_PORTAINER_ENDPOINT: String(t.endpoint),
      VIBEM_PORTAINER_STACK: t.stack,
      VIBEM_PORTAINER_FILE: t.file ?? DEFAULT_FILE,
      ...(restore !== undefined ? { VIBEM_PORTAINER_RESTORE: restore } : {}),
      VIBEM_PORTAINER_MAX_TIME: String(
        Math.max(10, Math.min((ctx.step.timeout_minutes ?? DEFAULT_TIMEOUT_MIN) * 60, MAX_TIMEOUT_S) - 20),
      ),
      [RECORD_ENV]: outputMarker(),
    };
    const what =
      restore === undefined
        ? `deploy stack ${t.stack} from ${t.file ?? DEFAULT_FILE}`
        : restore === CREATED
          ? `remove stack ${t.stack} (created by this run)`
          : `roll back stack ${t.stack}`;
    ctx.log(`vibem: portainer ${t.integration} (${row!.url}), environment ${t.endpoint}: ${what}\n`);
    // The first version a step of the run replaced is the one a rollback restores; recorded also when the node killed
    // the step at its timeout (VM-1286: the record line printed before the stack changes).
    const log = recordingLog((chunk) => ctx.log(chunk), env[RECORD_ENV]!);
    const record = (output: string) => {
      const previous = parseOutputsText(output).previous_stack_b64 ?? log.records.previous_stack_b64;
      if (previous !== undefined && !this.recorded.has(key)) this.recorded.set(key, previous);
    };
    let res: PipelineStepResult;
    try {
      res = await this.opts.node.runOnNode(
        { ...ctx, log: (chunk) => log.write(chunk) },
        {},
        { env, what: 'portainer', command: { script: PORTAINER_SCRIPT, display: `portainer: ${what}` } },
      );
    } catch (err) {
      log.end();
      record('');
      throw err;
    }
    log.end();
    const output = res.output ?? '';
    record(output);
    const kept = output
      .split('\n')
      .filter((l) => !l.startsWith('previous_stack_b64='))
      .join('\n');
    return { exit_code: res.exit_code, ...(kept.trim() ? { output: kept } : {}) };
  }

  cleanup(runId: string): Promise<void> {
    for (const key of [...this.recorded.keys()]) if (key.startsWith(`${runId}|`)) this.recorded.delete(key);
    return Promise.resolve();
  }
}
