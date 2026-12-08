/**
 * The `kubernetes` pipeline target (SPEC §17.45.2, task VM-851): applies manifests of the checkout or installs a Helm
 * chart in a namespace through a Kubernetes integration (§17.44: provider `kubernetes`, kind `deploy`). The
 * integration's `auth.secret` is a kubeconfig, or a service-account token for the API server at `url` with the
 * cluster's CA certificate as `auth.extra.ca`.
 *
 * The step runs like a node step (a container on a node with a fresh checkout and the project's tools mounted: `kubectl`,
 * and `helm` for charts) and calls the cluster from there; the credentials go into a kubeconfig in a private temp dir.
 * - **manifests**: `kubectl apply` of the files (or directories), then `kubectl rollout status` of every Deployment,
 *   StatefulSet and DaemonSet in them; the rollout wait's timeout is the step's (less a margin for the rest).
 * - **helm**: `helm upgrade --install --wait` (the chart from the checkout or a repository reference, `values` a file of
 *   the checkout).
 * Before it changes anything the step records what it replaces: each workload's current revision (or "created"), the
 * release's last deployed revision (or "created"). The target keeps the first record of each for the run, and a
 * kubernetes step that runs as a rollback step (`rollback_steps`) in the same namespace puts them back: `kubectl
 * rollout undo --to-revision`, `helm rollback`, and deletes or uninstalls what the run created. Without a record it
 * deploys like any step. Other resources (ConfigMaps, Services, …) keep what the deploy applied.
 * Outputs: `applied` (the manifests' objects) or `revision` (the release's).
 */
import type { PipelineStep } from '@vibem/shared';
import type {
  PipelineStepContext,
  PipelineStepResult,
  PipelineTargetPipeline,
  PipelineTargetRunner,
} from '../targets.js';
import { DEFAULT_TIMEOUT_MIN, MAX_TIMEOUT_S, type NodeTarget } from './node.js';
import type { StepIntegration } from './portainer.js';
import { outputMarker, parseOutputsText, RECORD_ENV, RECORD_FN, recordingLog } from './shell.js';

export interface KubernetesTargetOptions {
  node: Pick<NodeTarget, 'runOnNode'>;
  /** The integration by id or name, undefined when missing or not allowed for the project (`null`: global). */
  integration(ref: string, projectId: string | null): StepIntegration | undefined;
}

type KubernetesSettings = NonNullable<PipelineStep['target']['kubernetes']>;

/** Seconds the step keeps after the rollout wait (the rollback of a timed-out rollout, the outputs). */
const MARGIN_S = 20;

/** Whether a secret's value is a kubeconfig (else a bearer token). */
export const isKubeconfig = (value: string) => /^clusters:/m.test(value) && /^(apiVersion|kind):/m.test(value);

/**
 * The deploy/rollback script (POSIX sh; kubectl, helm and jq for charts). Inputs: the `VIBEM_K8S_*` session env;
 * `VIBEM_K8S_RESTORE` (rollback) is a comma list of `<object>=<revision>` or `<object>=-` (created), objects being
 * `deployment.apps/web`-like names or `helm/<release>`.
 */
export const KUBERNETES_SCRIPT = String.raw`fail() { echo "kubernetes: $*" >&2; exit 1; }
command -v kubectl >/dev/null || fail "no kubectl in the step container: add it to the project's tools (vibem tool add kubectl)"
d="$(mktemp -d)" || exit 1
trap 'rm -rf "$d"' EXIT
umask 077
if [ -n "$VIBEM_K8S_CONFIG" ]; then
  printf '%s\n' "$VIBEM_K8S_CONFIG" > "$d/config"
else
  printf '%s\n' "$VIBEM_K8S_CA" > "$d/ca.crt"
  printf 'apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster:\n    server: "%s"\n    certificate-authority: "%s"\nusers:\n- name: u\n  user:\n    token: "%s"\ncontexts:\n- name: c\n  context:\n    cluster: c\n    user: u\ncurrent-context: c\n' \
    "$VIBEM_K8S_SERVER" "$d/ca.crt" "$VIBEM_K8S_TOKEN" > "$d/config"
fi
umask 022
unset VIBEM_K8S_CONFIG VIBEM_K8S_TOKEN VIBEM_K8S_CA
export KUBECONFIG="$d/config"
ns="$VIBEM_K8S_NAMESPACE"
t="$VIBEM_K8S_TIMEOUT"s
# One deadline for every rollout wait of the step (VM-1286): two stuck workloads must not outlast the step.
deadline=$(( $(date +%s) + VIBEM_K8S_TIMEOUT ))
k() { kubectl --namespace "$ns" "$@"; }
rollout() {
  left=$(( deadline - $(date +%s) ))
  [ "$left" -gt 0 ] || { echo "kubernetes: no time left in the step to wait for the rollout of $1" >&2; return 1; }
  k rollout status "$1" --timeout="$left"s
}
${RECORD_FN}
revision() { k rollout history "$1" 2>/dev/null | awk '$1 ~ /^[0-9]+$/ {r = $1} END {print r}'; }
workload() { case "$1" in deployment.apps/*|statefulset.apps/*|daemonset.apps/*) return 0;; esac; return 1; }
prev=""
note() { prev="$prev$sep$1"; sep=","; }
rel="$VIBEM_K8S_HELM_RELEASE"
if [ -n "$rel" ]; then
  command -v helm >/dev/null || fail "no helm in the step container: add it to the project's tools (vibem tool add helm)"
  command -v jq >/dev/null || fail "no jq in the step container"
fi
rc=0
if [ "${'$'}{VIBEM_K8S_RESTORE+set}" = set ]; then
  echo "kubernetes: rolling back what this run changed in namespace $ns"
  for e in $(printf '%s' "$VIBEM_K8S_RESTORE" | tr ',' ' '); do
    n="${'$'}{e%=*}"; rev="${'$'}{e##*=}"
    case "$n" in
      helm/*)
        r="${'$'}{n#helm/}"
        if [ "$rev" = - ]; then
          helm uninstall "$r" --namespace "$ns" --wait && echo "kubernetes: uninstalled release $r, which this run installed" || rc=1
        else
          helm rollback "$r" "$rev" --namespace "$ns" --wait --timeout "$t" && echo "kubernetes: release $r back at revision $rev" || rc=1
        fi;;
      *)
        if [ "$rev" = - ]; then
          k delete "$n" --ignore-not-found && echo "kubernetes: deleted $n, which this run created" || rc=1
        else
          if [ -n "$rev" ]; then k rollout undo "$n" --to-revision="$rev"; else k rollout undo "$n"; fi \
            && rollout "$n" && echo "kubernetes: $n back at revision $rev" || rc=1
        fi;;
    esac
  done
  exit $rc
fi
if [ -n "$rel" ]; then
  if st="$(helm status "$rel" --namespace "$ns" 2>&1)"; then
    rev="$(helm history "$rel" --namespace "$ns" -o json | jq -r '[.[] | select(.status == "deployed")] | last | .revision // empty')"
    [ -z "$rev" ] || note "helm/$rel=$rev"
  else
    # Only a release that is not there counts as created (VM-1287): an API error must not make the rollback
    # uninstall a release that existed before the run.
    case "$st" in
      *"release: not found"*) note "helm/$rel=-";;
      *) fail "could not read release $rel before changing it, nothing was changed: $(printf '%s' "$st" | head -c 300)";;
    esac
  fi
  echo "previous_state=$prev" >> "$VIBEM_OUTPUT"
  vibem_record "previous_state=$prev"
  set -- upgrade --install "$rel" "$VIBEM_K8S_HELM_CHART" --namespace "$ns" --wait --timeout "$t"
  [ -z "$VIBEM_K8S_HELM_VALUES" ] || set -- "$@" --values "$VIBEM_K8S_HELM_VALUES"
  helm "$@" || fail "helm upgrade of release $rel failed or was not ready within $t"
  echo "revision=$(helm history "$rel" --namespace "$ns" -o json | jq -r 'last | .revision')" >> "$VIBEM_OUTPUT"
  exit 0
fi
set --
old_ifs="$IFS"
IFS='
'
for f in $VIBEM_K8S_MANIFESTS; do
  [ -e "$f" ] || fail "no manifest $f in the checkout"
  set -- "$@" -f "$f"
done
IFS="$old_ifs"
names="$(k apply --dry-run=client -o name "$@")" || fail "kubectl could not read the manifests"
for n in $names; do
  workload "$n" || continue
  # Only NotFound counts as created (VM-1287): get --ignore-not-found prints nothing then. Any other error (the API,
  # no get permission) may hide a workload that exists: its revision comes from its history, else nothing is applied.
  if found="$(k get "$n" --ignore-not-found -o name)"; then
    if [ -n "$found" ]; then note "$n=$(revision "$n")"; else note "$n=-"; fi
  else
    r="$(revision "$n")"
    [ -n "$r" ] || fail "could not tell whether $n exists (kubectl get failed), nothing was applied"
    note "$n=$r"
  fi
done
echo "previous_state=$prev" >> "$VIBEM_OUTPUT"
vibem_record "previous_state=$prev"
k apply "$@" || fail "kubectl apply failed"
echo "applied=$(echo $names | tr ' ' ',')" >> "$VIBEM_OUTPUT"
for n in $names; do
  workload "$n" || continue
  rollout "$n" || { echo "kubernetes: the rollout of $n did not finish within $t of the step" >&2; rc=1; }
done
exit $rc
`;

function settings(step: PipelineStep): KubernetesSettings {
  const t = step.target.kubernetes;
  if (!t) throw new Error(`step ${step.name} is not a kubernetes step`);
  return t;
}

export class KubernetesTarget implements PipelineTargetRunner {
  /** `<run>|<integration>|<namespace>` → object → the revision a step of the run replaced (`-`: created). */
  private readonly recorded = new Map<string, Map<string, string>>();

  constructor(private readonly opts: KubernetesTargetOptions) {}

  validate(step: PipelineStep, pipeline: PipelineTargetPipeline): string[] {
    const t = settings(step);
    const out: string[] = [];
    if (pipeline.project_id === null) out.push('a kubernetes step needs a project (it deploys files of its checkout)');
    if (t.manifests?.length && t.helm) out.push('manifests or helm, not both');
    const row = this.opts.integration(t.integration, pipeline.project_id);
    if (row) {
      if (row.provider !== 'kubernetes') {
        out.push(`integration: ${t.integration} is a ${row.provider} integration, not kubernetes`);
      }
      if (!row.secret) out.push(`integration: ${t.integration} has no kubeconfig or token (auth.secret)`);
    }
    return out;
  }

  async run(ctx: PipelineStepContext): Promise<PipelineStepResult> {
    const t = settings(ctx.step);
    const problems = this.validate(ctx.step, { id: ctx.run.pipeline_id, project_id: ctx.run.project_id, name: '' });
    const row = this.opts.integration(t.integration, ctx.run.project_id);
    if (!row) problems.push(`integration ${t.integration} not found (or not allowed for this project)`);
    else if (!row.enabled) problems.push(`integration ${t.integration} is disabled`);
    if (problems.length) throw new Error(`kubernetes: ${problems.join('; ')}`);
    const credential = ctx.secret(row!.secret!);
    const auth: Record<string, string> = isKubeconfig(credential)
      ? { VIBEM_K8S_CONFIG: credential }
      : this.tokenAuth(t.integration, row!, credential, ctx);

    const key = `${ctx.run.id}|${t.integration}|${t.namespace}`;
    const helmObject = t.helm ? `helm/${t.helm.release}` : null;
    const restore =
      ctx.phase === 'rollback'
        ? [...(this.recorded.get(key) ?? new Map<string, string>())].filter(([o]) =>
            helmObject ? o === helmObject : !o.startsWith('helm/'),
          )
        : [];
    const timeoutS = Math.min((ctx.step.timeout_minutes ?? DEFAULT_TIMEOUT_MIN) * 60, MAX_TIMEOUT_S);
    const env: Record<string, string> = {
      ...auth,
      VIBEM_K8S_NAMESPACE: t.namespace,
      VIBEM_K8S_TIMEOUT: String(Math.max(30, timeoutS - MARGIN_S)),
      VIBEM_K8S_MANIFESTS: (t.manifests ?? []).join('\n'),
      VIBEM_K8S_HELM_RELEASE: t.helm?.release ?? '',
      VIBEM_K8S_HELM_CHART: t.helm?.chart ?? '',
      VIBEM_K8S_HELM_VALUES: t.helm?.values ?? '',
      ...(restore.length ? { VIBEM_K8S_RESTORE: restore.map(([o, r]) => `${o}=${r}`).join(',') } : {}),
      [RECORD_ENV]: outputMarker(),
    };
    const what = restore.length
      ? `roll back ${restore.map(([o]) => o).join(', ')}`
      : t.helm
        ? `helm upgrade --install ${t.helm.release} ${t.helm.chart}`
        : `apply ${(t.manifests ?? []).join(', ')}`;
    ctx.log(`vibem: kubernetes ${t.integration}, namespace ${t.namespace}: ${what}\n`);
    // Recorded whatever the exit (a failed rollout is when the rollback needs it), also when the node killed the step
    // at its timeout (VM-1286: the record line the script printed before the apply); the first record per object wins.
    const log = recordingLog((chunk) => ctx.log(chunk), env[RECORD_ENV]!);
    const record = (output: string) => {
      const previous = parseOutputsText(output).previous_state ?? log.records.previous_state;
      if (previous && !restore.length) this.record(key, previous);
    };
    let res: PipelineStepResult;
    try {
      res = await this.opts.node.runOnNode(
        { ...ctx, log: (chunk) => log.write(chunk) },
        {},
        {
          env,
          tools: true,
          what: 'kubernetes',
          command: { script: KUBERNETES_SCRIPT, display: `kubernetes: ${what}` },
        },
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
      .filter((l) => !l.startsWith('previous_state='))
      .join('\n');
    return { exit_code: res.exit_code, ...(kept.trim() ? { output: kept } : {}) };
  }

  /** Adds a step's `previous_state` (`<object>=<revision>,…`) to the run's record; the first per object wins. */
  private record(key: string, previous: string): void {
    const objects = this.recorded.get(key) ?? new Map<string, string>();
    for (const entry of previous.split(',')) {
      const at = entry.lastIndexOf('=');
      if (at > 0 && !objects.has(entry.slice(0, at))) objects.set(entry.slice(0, at), entry.slice(at + 1));
    }
    this.recorded.set(key, objects);
  }

  /** A service-account token: the API server is the integration's url, its CA `auth.extra.ca`. */
  private tokenAuth(
    name: string,
    row: StepIntegration,
    token: string,
    ctx: PipelineStepContext,
  ): Record<string, string> {
    if (!row.url) throw new Error(`kubernetes: integration ${name} has a token but no url (the API server)`);
    const ca = row.extra.ca;
    if (!ca) {
      throw new Error(
        `kubernetes: integration ${name} has a token but no CA certificate (auth.extra.ca); or store a kubeconfig as auth.secret`,
      );
    }
    return { VIBEM_K8S_SERVER: row.url, VIBEM_K8S_TOKEN: token.trim(), VIBEM_K8S_CA: ctx.secret(ca) };
  }

  cleanup(runId: string): Promise<void> {
    for (const key of [...this.recorded.keys()]) if (key.startsWith(`${runId}|`)) this.recorded.delete(key);
    return Promise.resolve();
  }
}
