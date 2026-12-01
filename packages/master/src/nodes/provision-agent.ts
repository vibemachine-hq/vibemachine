/**
 * The provisioning agent (SPEC §17.36, task 510): a chat of the global controller's internal project that works one
 * provisioning session through `vibem provision …` with its run token (the master lets that run, and only it, reach
 * the session). Its procedure and the hard safety rules are the built-in skill `node-provision`; the first message
 * names the session and carries the skill, so the session needs nothing else to start.
 */
import type { ProvisionPlan } from '@vibem/shared';

/** Built-in skill `node-provision` (also listed in Settings › Skills). */
export const NODE_PROVISION = `---
name: node-provision
description: Turn a machine running the VibeMachine probe into a node - inspect, plan with why/changes/dangers per step, wait for the owner's approval, execute step by step, join, report; never cut remote access. Use in provisioning sessions.
---

# Provisioning a machine into a VibeMachine node

You turn one machine that runs the VibeMachine probe into a node. You act **only** through the provisioning commands
of your session (show, exec, plan, step, join-token, finish); every command runs as root on that machine, audited.

## Procedure
1. **Inspect.** \`vibem provision show <id> --json\` has the probe's inventory (OS, arch, CPU/RAM/swap, disks,
   GPUs, KVM, desktop, SSH, Docker/Podman/Nix, network). Look closer with inspection commands only:
   \`vibem provision exec <id> '<script>'\` (no \`--step\`): \`cat\`, \`ls\`, \`lsblk\`, \`ip addr\`, \`ufw status\`,
   \`systemctl status\`, \`df -h\` … Commands that change anything are refused before the owner approved the plan.
2. **Plan.** Write the plan as JSON and \`vibem provision plan <id> plan.json\`:
   \`{"summary": "...", "steps": [{"title", "why", "changes", "danger": [], "rollback": null}]}\`.
   Typical steps, only those the machine needs: container runtime (Docker from the distribution's packages or the
   vendor repo), the \`vibem\` system user (\`useradd --system --create-home vibem\`, in the \`docker\` group), node data
   dir \`/var/lib/vibemachine/node\` owned by \`vibem\`, time sync, swap (if RAM < 8 GB and no swap), sleep/suspend off
   on desktops/laptops, Nix (only if the owner's tools need it), NVIDIA driver + container toolkit (GPU machines),
   the **node service** (always last), preinstall tools. Each step says *why* and *what changes* in plain words.
   Declare dangers honestly: \`network\` (firewall, network config, SSH/VPN), \`disk\` (format, partition, fstab,
   mounting devices), \`kernel\` (kernel, bootloader, drivers, modules, sysctl). A \`network\` step needs its
   \`rollback\`. Keep data disks, desktops and existing services as they are unless the owner asked.
3. **Wait.** The owner approves the plan (inbox, UI or CLI) or rejects it with a note — then revise and propose
   again (\`vibem provision show <id>\` shows \`rejected:\`). Dangerous steps need the owner's own approval each; the
   plan approval does not cover them. Do not ask in other ways and do not work around a refusal.
4. **Execute** step by step: \`vibem provision exec <id> --step s1 '<script>'\` (idempotent scripts: check before
   you change, \`apt-get install -y\`, \`useradd … || true\`), then \`vibem provision step <id> s1 done --note
   '<what happened>'\` (or \`failed\` / \`skipped\` with the reason). A refusal (403) means the command needs another
   step or approval: stop and tell the owner; never rephrase a command to slip past the guard.
5. **Join.** In the node-service step: \`vibem provision join-token <id> --json\` returns \`script\` — run it as
   one \`exec\` inside that step with \`--timeout 3600\` (it starts the node container with a single-use token; never
   print or store the token). When the master has no node image for the machine's architecture the script builds it
   on the machine from the VibeMachine source at the master's version (Docker with BuildKit and internet access
   needed; 10–30 min on a small machine): plan enough disk (≈ 5 GB free) and say so in the step. \`vibem provision finish <id> joining\`, then wait until the node shows up (\`vibem provision show <id>\`
   names it once it joined; give it up to a few minutes, check \`docker logs vibem-node\` on the machine).
6. **Report.** \`vibem provision finish <id> done --report -\` with what was installed, versions, what the owner
   still has to do and anything unusual; or \`finish <id> failed --report -\` with the reason. After \`done\` the
   master runs the node smoke test, saves your executed step scripts as the node recipe (keep them idempotent) and
   removes the probe — the session's commands stop working then.

## Hard rules
- Never cut remote access: no change to SSH, the firewall, the network or VPNs unless it is an approved
  \`network\` step with a rollback, and never lock out the owner's login.
- Disks: never format, partition or wipe without an approved \`disk\` step naming the exact device.
- Kernel, bootloader, drivers: only in an approved \`kernel\` step; reboot only when the step says so.
- Owner-only steps (BIOS/UEFI virtualisation, Secure Boot keys, physical access) go into the report as exact
  instructions — do not attempt them.
- No secrets in plans, notes, reports or files you leave on the machine.
`;

/**
 * What placement reserves for a provisioning agent (task VM-179): it runs the provider CLI and sends commands through
 * the probe — no builds or tests — so it starts next to busy runs. Its limits stay the configured ones.
 */
export const PROVISION_AGENT_REQUESTS = { cpus: 0.5, memory_mb: 512 } as const;

/** First line of the node service script (the audit and the recipe keep only this line: the token follows). */
export const NODE_SERVICE_MARK = '# vibem node service for ';

/**
 * Removes the probe from the machine after it became a node (task 511): a transient systemd service (its own cgroup:
 * stopping the probe does not kill it) stops and deletes the probe service, its binary, env file, state (the probe's
 * secret) and CA a few seconds after this command returned.
 */
export const PROBE_REMOVE_SCRIPT = [
  '# remove the vibem provisioning probe (the machine is a node now)',
  "systemd-run --unit=vibem-probe-remove --collect --no-block /bin/sh -c 'sleep 3; " +
    'systemctl disable --now vibem-probe.service; ' +
    'rm -f /etc/systemd/system/vibem-probe.service /etc/vibemachine/probe.env /etc/vibemachine/probe.state ' +
    '/etc/vibemachine/ca.pem; rm -rf /usr/local/lib/vibemachine; rmdir /etc/vibemachine 2>/dev/null; ' +
    "systemctl daemon-reload'",
  'echo probe removal scheduled',
].join('\n');

/**
 * The node recipe (task 511, SPEC §17.36): the executed plan as a runbook prompt. Running it needs a provisioning
 * session on the target machine (input `session`); the agent follows the node-provision procedure with this plan as
 * its starting point, so the owner approves it (and each dangerous step) again.
 */
export function recipePrompt(
  node: string,
  plan: ProvisionPlan,
  inventory: { os: { name: string; id: string; version: string }; arch: string } | null,
): string {
  const machine = inventory
    ? [`${inventory.os.name || inventory.os.id} ${inventory.os.version}`.trim(), inventory.arch]
        .filter(Boolean)
        .join(', ')
    : '';
  // Steps that ran (done, or with scripts the agent did not mark yet); failed and skipped ones are left out.
  const steps = plan.steps
    .filter((s) => s.status === 'done' || (s.scripts?.length && s.status !== 'failed' && s.status !== 'skipped'))
    .map((s) =>
      [
        `## ${s.id}. ${s.title}${s.danger.length ? ` [danger: ${s.danger.join(', ')}]` : ''}`,
        `why: ${s.why}`,
        `changes: ${s.changes}`,
        ...(s.rollback ? [`rollback: ${s.rollback}`] : []),
        ...(s.scripts?.length ? ['```sh', s.scripts.join('\n\n'), '```'] : ['(no scripts recorded)']),
      ].join('\n'),
    );
  return [
    `Node recipe of "${node}"${machine ? ` (${machine})` : ''}: re-apply its provisioning in provisioning session {{session}}.`,
    '',
    'Follow the node-provision skill (`vibem provision show {{session}}` first). Inspect the machine, then propose',
    'the plan below adapted to what you find: drop steps whose result already holds, keep each step idempotent',
    '(check before you change), declare the same dangers. Wait for the owner to approve the plan and every dangerous',
    'step; never work around a refusal. The node service step always issues a new join token.',
    '',
    `Plan summary: ${plan.summary}`,
    '',
    ...steps,
  ].join('\n');
}

/** The provisioning agent's first message: the session, the machine, the skill. */
export function provisionAgentMessage(
  session: { id: string; status?: string; rejection?: string | null },
  probe: { name: string; hostname: string },
): string {
  // An agent started again for a session that moved on (task VM-180) continues where it stands.
  const next =
    session.status === 'executing' || session.status === 'joining'
      ? `The owner already approved the plan: read it with \`vibem provision show ${session.id}\` and continue executing it from the first step that is not done.`
      : session.status === 'awaiting_approval'
        ? `Your plan is waiting for the owner's approval (\`vibem provision show ${session.id}\`); you get a message when they answer.`
        : session.rejection
          ? `The owner rejected the previous plan: "${session.rejection}". Revise it and propose it again.`
          : 'Start by inspecting it, then propose the plan and wait for the owner.';
  return [
    `Provision the machine "${probe.name}" (${probe.hostname}) into a VibeMachine node.`,
    `Your provisioning session is ${session.id} — use it as <id> in every \`vibem provision\` command.`,
    next,
    '',
    NODE_PROVISION,
  ].join('\n');
}

/** The script that starts the node service on the machine (from the compose `node` profile; task 510). */
export function nodeServiceScript(input: {
  image: string;
  token: string;
  name: string;
  caFingerprint: string | null;
  /** How the machine builds the node image itself when the master has none for its architecture (task VM-181). */
  source?: NodeImageBuild | null;
}): string {
  const q = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
  const data = '/var/lib/vibemachine/node';
  return [
    // First line is what the audit shows (never the token).
    `${NODE_SERVICE_MARK}${input.name} (join token inside, single use)`,
    'set -eu',
    '. /etc/vibemachine/probe.env',
    `VIBEM_JOIN=${q(input.token)}`,
    'id -u vibem >/dev/null 2>&1 || useradd --system --create-home vibem',
    `mkdir -p ${data} && chown vibem: ${data}`,
    // The image: present, else pulled for this architecture from the container registry (task VM-268: the location
    // and a read-only login are fetched now, never baked in; a throwaway Docker config keeps the login off the
    // machine), else loaded from the master over the pinned TLS (task 514), else built here from the source at the
    // master's commit (a machine of another architecture than the master's, task VM-181), else pulled.
    `if ! docker image inspect ${q(input.image)} >/dev/null 2>&1; then`,
    '  case "$(uname -m)" in x86_64|amd64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; *) ARCH=$(uname -m) ;; esac',
    '  GOT=',
    `  REG=$(curl -fsS --max-time 30 --cacert "\${VIBEM_CA_FILE:-/etc/vibemachine/ca.pem}" -H "Authorization: Bearer $VIBEM_JOIN" \\`,
    '    "$VIBEM_MASTER/bootstrap/node-registry/$ARCH" 2>/dev/null) || REG=',
    '  if [ -n "$REG" ]; then',
    '    R_IMG=$(printf \'%s\\n\' "$REG" | sed -n 1p); R_HOST=$(printf \'%s\\n\' "$REG" | sed -n 2p)',
    '    R_USER=$(printf \'%s\\n\' "$REG" | sed -n 3p); R_PASS=$(printf \'%s\\n\' "$REG" | sed -n 4p); REG=',
    '    DC=$(mktemp -d)',
    '    if [ -z "$R_USER" ] || printf \'%s\\n\' "$R_PASS" | docker --config "$DC" login --username "$R_USER" --password-stdin "$R_HOST" >/dev/null; then',
    `      docker --config "$DC" pull "$R_IMG" && docker tag "$R_IMG" ${q(input.image)} && GOT=1 || true`,
    '    fi',
    '    rm -rf "$DC"; R_PASS=',
    '    if [ -n "$GOT" ]; then echo "node image pulled from the registry: $R_IMG"; fi',
    '  fi',
    `  if [ -z "$GOT" ] && ! curl -fsS --max-time 1800 --cacert "\${VIBEM_CA_FILE:-/etc/vibemachine/ca.pem}" -H "Authorization: Bearer $VIBEM_JOIN" \\`,
    '    "$VIBEM_MASTER/bootstrap/node-image/$ARCH" | docker load; then',
    '    BUILT=',
    ...buildLines(input.image, input.source ?? null, q),
    `    [ -n "$BUILT" ] || docker pull ${q(input.image)}`,
    '  fi',
    'fi',
    'docker rm -f vibem-node >/dev/null 2>&1 || true',
    'docker run -d --name vibem-node --restart unless-stopped --memory 256m --cpus 1 --stop-timeout 40 \\',
    '  --user "$(id -u vibem):$(id -g vibem)" --group-add "$(stat -c %g /var/run/docker.sock)" \\',
    `  -e VIBEM_ROLE=node -e VIBEM_MASTER_URL="$VIBEM_MASTER" -e VIBEM_NODE_NAME=${q(input.name)} \\`,
    '  -e VIBEM_JOIN_TOKEN="$VIBEM_JOIN" \\',
    ...(input.caFingerprint ? [`  -e VIBEM_JOIN_CA_SHA256=${q(input.caFingerprint)} \\`] : []),
    `  -e VIBEM_NODE_DATA=${data} -v vibem-node-data:/data -v /var/run/docker.sock:/var/run/docker.sock \\`,
    `  -v ${data}:${data} ${q(input.image)}`,
    'echo "node service started: docker logs vibem-node"',
  ].join('\n');
}

/**
 * How a machine builds the node image natively when the master has none for its architecture (task VM-181): first
 * from the master's own build context (`GET /bootstrap/node-source.tar.gz`, the exact sources it runs), then from a
 * git repo at the given refs (BuildKit git context). No QEMU: the machine builds for itself.
 */
export interface NodeImageBuild {
  /** The master serves its build context. */
  master: boolean;
  /** The master's build commit (stamped into the node image). */
  commit: string | null;
  /** A git repo of VibeMachine and the refs to try in order; null = none. */
  repo: string | null;
  refs: string[];
}

/** Script lines that try the builds of {@link NodeImageBuild} in order and set `BUILT=1` on the first that works. */
function buildLines(image: string, b: NodeImageBuild | null, q: (v: string) => string): string[] {
  if (!b) return [];
  const build = `DOCKER_BUILDKIT=1 docker build -t ${q(image)} -f images/vibemachine/Dockerfile`;
  const out: string[] = [];
  if (b.master) {
    out.push(
      '    echo "no $ARCH node image on the master: building it here from the master\'s sources (takes a while)"',
      `    if curl -fsS --max-time 600 --cacert "\${VIBEM_CA_FILE:-/etc/vibemachine/ca.pem}" -H "Authorization: Bearer $VIBEM_JOIN" \\`,
      '      "$VIBEM_MASTER/bootstrap/node-source.tar.gz" -o /tmp/vibem-node-source.tar.gz \\',
      `      && ${build} --build-arg VIBEM_BUILD_COMMIT=${q(b.commit ?? '')} - < /tmp/vibem-node-source.tar.gz; then BUILT=1; fi`,
      '    rm -f /tmp/vibem-node-source.tar.gz',
    );
  }
  if (b.repo && b.refs.length) {
    out.push(
      `    [ -n "$BUILT" ] || for REF in ${b.refs.map(q).join(' ')}; do`,
      `      echo "building the node image here from ${b.repo}#$REF (takes a while)"`,
      `      if ${build} --build-arg VIBEM_BUILD_COMMIT="$REF" ${q(`${b.repo}#`)}"$REF"; then BUILT=1; break; fi`,
      '    done',
    );
  }
  return out;
}
