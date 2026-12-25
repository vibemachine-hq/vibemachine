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
import type { PipelineCheck, PipelineStep } from '@vibem/shared';
import { parse as parseYaml } from 'yaml';
import {
  deployedInRun,
  type DryRunSecret,
  type PipelineStepContext,
  type PipelineStepResult,
  type PipelineTargetPipeline,
  type PipelineTargetRunner,
} from '../targets.js';
import { answerMessage, loginHttp, type LoginHttp, type LoginRequest } from './login-http.js';
import { DEFAULT_TIMEOUT_MIN, MAX_TIMEOUT_S, type NodeTarget } from './node.js';
import type { StepIntegration } from './portainer.js';
import { outputMarker, parseOutputsText, RECORD_ENV, RECORD_FN, recordingLog, unstopped } from './shell.js';

export interface KubernetesTargetOptions {
  node: Pick<NodeTarget, 'runOnNode'>;
  /** The integration by id or name, undefined when missing or not allowed for the project (`null`: global). */
  integration(ref: string, projectId: string | null): StepIntegration | undefined;
  /** The dry-run's request to the API server (VM-2192): {@link loginHttp}, a fake in tests. */
  http?: LoginHttp;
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

/**
 * The step's record (`ctx.replaced`): object → the revision a step of the run replaced (`-`: created). One per Helm
 * release and one for the manifests of a namespace.
 */
const replacedScope = (t: KubernetesSettings) =>
  `kubernetes|${t.integration}|${t.namespace}|${t.helm ? `helm/${t.helm.release}` : 'manifests'}`;

/** A step's `previous_state` (`<object>=<revision>,…`), empty when it changes no workload. */
function revisions(previous: string): [string, string][] {
  return previous.split(',').flatMap((entry): [string, string][] => {
    const at = entry.lastIndexOf('=');
    return at > 0 ? [[entry.slice(0, at), entry.slice(at + 1)]] : [];
  });
}

export class KubernetesTarget implements PipelineTargetRunner {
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

  /**
   * The dry-run's login (VM-2192): from the master, with the integration's kubeconfig or token, a
   * SelfSubjectAccessReview (`kubectl auth can-i`) of what the step needs in its namespace: create Deployments for
   * manifests, create Secrets for Helm (where it keeps its releases). A refused credential is an error with its fix;
   * a denied Helm right too; a denied Deployment right a warning (the manifests may hold none); an API server the
   * master cannot reach a warning (the step calls it from a node).
   */
  async dryRun(
    step: PipelineStep,
    pipeline: PipelineTargetPipeline,
    signal?: AbortSignal,
    secret?: DryRunSecret,
  ): Promise<PipelineCheck[]> {
    const t = settings(step);
    const row = this.opts.integration(t.integration, pipeline.project_id);
    if (!secret || !row?.secret || row.provider !== 'kubernetes') return [];
    const login = (status: PipelineCheck['status'], detail: string): PipelineCheck[] => [
      { check: 'login', status, detail },
    ];
    let conn: KubeConnection | string;
    try {
      const credential = secret(row.secret);
      if (credential === null)
        return login('warn', `not checked: ${row.secret} is an external ref, read only by a run`);
      conn = kubeConnection(t.integration, row, credential, secret);
    } catch (err) {
      return login('error', err instanceof Error ? err.message : String(err));
    }
    if (typeof conn === 'string') return login('warn', `not checked: ${conn}`);
    const attrs = t.helm
      ? { verb: 'create', group: '', resource: 'secrets', what: 'create Secrets (Helm keeps its releases in them)' }
      : { verb: 'create', group: 'apps', resource: 'deployments', what: 'create Deployments' };
    const body = JSON.stringify({
      apiVersion: 'authorization.k8s.io/v1',
      kind: 'SelfSubjectAccessReview',
      spec: {
        resourceAttributes: { namespace: t.namespace, verb: attrs.verb, group: attrs.group, resource: attrs.resource },
      },
    });
    const res = await (this.opts.http ?? loginHttp)(
      `${conn.server.replace(/\/+$/, '')}/apis/authorization.k8s.io/v1/selfsubjectaccessreviews`,
      { ...conn.request, method: 'POST', body, ...(signal ? { signal } : {}) },
    );
    if ('kind' in res) {
      if (res.kind === 'unreachable') {
        return login(
          'warn',
          `not checked: the master cannot reach ${conn.server} (${res.message}); the step calls it from a node`,
        );
      }
      return login(
        'error',
        `${conn.server}: ${unstopped(res.message)}. Fix: give the cluster's CA certificate (auth.extra.ca, or certificate-authority-data in the kubeconfig)`,
      );
    }
    if (res.status === 401) {
      return login(
        'error',
        `${conn.server} refused the ${conn.what} of integration ${t.integration} (HTTP 401: ${answerMessage(res.body)}). Fix: store a valid kubeconfig or service-account token as ${row.secret} (an expired token: create a new one, kubectl create token <account>)`,
      );
    }
    if (res.status === 403) {
      return login(
        'warn',
        `${conn.server} accepts the ${conn.what}, but it may not ask what it may do (HTTP 403: ${answerMessage(res.body)})`,
      );
    }
    if (res.status !== 200 && res.status !== 201) {
      return login(
        'error',
        `${conn.server} answered HTTP ${res.status}: ${unstopped(answerMessage(res.body))}. Fix: check the API server's url`,
      );
    }
    let review: { status?: { allowed?: boolean; reason?: string } };
    try {
      review = JSON.parse(res.body) as typeof review;
    } catch {
      return login('error', `${conn.server} is not a Kubernetes API server (the answer is not JSON)`);
    }
    const ok: PipelineCheck = { check: 'login', status: 'ok', detail: `${conn.server} accepts the ${conn.what}` };
    if (review.status?.allowed) {
      return [{ ...ok, detail: `${ok.detail}; it may ${attrs.what} in namespace ${t.namespace}` }];
    }
    const reason = review.status?.reason ? ` (${review.status.reason})` : '';
    return [
      ok,
      {
        check: 'rights',
        status: t.helm ? 'error' : 'warn',
        detail: `the ${conn.what} may not ${attrs.what} in namespace ${t.namespace}${reason}. Fix: bind it to a Role there that allows it (kubectl create rolebinding … --clusterrole=edit --namespace ${t.namespace})`,
      },
    ];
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

    const scope = replacedScope(t);
    const known = ctx.phase === 'rollback' ? ctx.replaced.get(scope) : undefined;
    if (
      ctx.phase === 'rollback' &&
      !known &&
      deployedInRun(ctx, (o) => !!o.kubernetes && replacedScope(o.kubernetes) === scope)
    ) {
      throw new Error(
        `kubernetes: what this run replaced in namespace ${t.namespace} is not known, nothing was rolled back (deploying the step's ${t.helm ? 'chart' : 'manifests'} would put the new version there again)`,
      );
    }
    const restore = [...(known ?? [])];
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
      if (previous !== undefined && !restore.length) ctx.replaced.keep(scope, revisions(previous));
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
}

/** How the dry-run talks to the API server: its url and the TLS/auth parts of the request. */
interface KubeConnection {
  server: string;
  /** `token`, `client certificate`, … (for messages). */
  what: string;
  request: Pick<LoginRequest, 'headers' | 'ca' | 'cert' | 'key' | 'insecure'>;
}

type KubeEntry<K extends string, V> = { name?: unknown } & Partial<Record<K, V>>;
interface KubeConfig {
  'current-context'?: unknown;
  clusters?: KubeEntry<'cluster', Record<string, unknown>>[];
  users?: KubeEntry<'user', Record<string, unknown>>[];
  contexts?: KubeEntry<'context', Record<string, unknown>>[];
}

const b64 = (v: unknown) => (typeof v === 'string' && v ? Buffer.from(v, 'base64').toString('utf8') : undefined);
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

/**
 * The dry-run's connection from the integration's credential (VM-2192): a kubeconfig (current context; inline
 * certificate data, a token or a user name and password) or a token with `url` and `auth.extra.ca`. A string: what
 * the master cannot check (a file path or an exec plugin of the kubeconfig, which only exist where kubectl runs).
 * Throws on a credential the step could not use either.
 */
function kubeConnection(
  name: string,
  row: StepIntegration,
  credential: string,
  secret: DryRunSecret,
): KubeConnection | string {
  if (!isKubeconfig(credential)) {
    if (!row.url) throw new Error(`integration ${name} has a token but no url (the API server)`);
    if (!row.extra.ca) {
      throw new Error(
        `integration ${name} has a token but no CA certificate (auth.extra.ca); or store a kubeconfig as auth.secret`,
      );
    }
    const ca = secret(row.extra.ca);
    if (ca === null) return `the CA certificate ${row.extra.ca} is an external ref, read only by a run`;
    return {
      server: row.url,
      what: 'token',
      request: { headers: { authorization: `Bearer ${credential.trim()}` }, ca },
    };
  }
  let cfg: KubeConfig;
  try {
    cfg = parseYaml(credential) as KubeConfig;
  } catch (err) {
    // Only the line: the parser's message quotes the text around it, which may hold a credential.
    const line = (err as { linePos?: { line: number }[] }).linePos?.[0]?.line;
    throw new Error(`the kubeconfig of integration ${name} is not valid YAML${line ? ` (line ${line})` : ''}`, {
      cause: err,
    });
  }
  const byName = <K extends string, V>(list: KubeEntry<K, V>[] | undefined, n: unknown, key: K): V | undefined =>
    (list ?? []).find((e) => e.name === n)?.[key];
  const current = cfg['current-context'] ?? cfg.contexts?.[0]?.name;
  const context = byName(cfg.contexts, current, 'context');
  if (!context) throw new Error(`the kubeconfig of integration ${name} has no current context`);
  const cluster = byName(cfg.clusters, context.cluster, 'cluster');
  const server = str(cluster?.server);
  if (!cluster || !server) throw new Error(`the kubeconfig of integration ${name} has no server for its context`);
  const user = byName(cfg.users, context.user, 'user') ?? {};
  const request: KubeConnection['request'] = { headers: {} };
  if (cluster['insecure-skip-tls-verify'] === true) request.insecure = true;
  const ca = b64(cluster['certificate-authority-data']);
  if (ca) request.ca = ca;
  else if (str(cluster['certificate-authority'])) return `the kubeconfig names its CA certificate by a file path`;
  let what: string;
  if (str(user.token)) {
    request.headers!.authorization = `Bearer ${str(user.token)!.trim()}`;
    what = 'token';
  } else if (b64(user['client-certificate-data']) && b64(user['client-key-data'])) {
    request.cert = b64(user['client-certificate-data']);
    request.key = b64(user['client-key-data']);
    what = 'client certificate';
  } else if (str(user.username) && typeof user.password === 'string') {
    request.headers!.authorization = `Basic ${Buffer.from(`${str(user.username)}:${user.password}`).toString('base64')}`;
    what = 'user and password';
  } else if (user.exec || user['auth-provider']) {
    return `the kubeconfig logs in through a plugin (exec/auth-provider), which only runs where kubectl does`;
  } else if (str(user['client-certificate']) || str(user['token-file'])) {
    return `the kubeconfig names its credential by a file path`;
  } else {
    throw new Error(
      `the kubeconfig of integration ${name} has no credential for its user (token or client certificate)`,
    );
  }
  return { server, what: `${what} of the kubeconfig`, request };
}
