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
of your session (show, exec, plan, step, join, finish); every command runs as root on that machine, audited.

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
   **foreign-architecture test containers** (QEMU binfmt, below; default on), the **node service** (always last),
   preinstall tools. Each step says *why* and *what changes* in plain words.
   Declare dangers honestly: \`network\` (firewall, network config, SSH/VPN), \`disk\` (format, partition, fstab,
   mounting devices), \`kernel\` (kernel, bootloader, drivers, modules, sysctl). A \`network\` step needs its
   \`rollback\`. Keep data disks, desktops and existing services as they are unless the owner asked.
3. **Wait.** The owner approves the plan (inbox, UI or CLI) or rejects it with a note — then revise and propose
   again (\`vibem provision show <id>\` shows \`rejected:\`). Dangerous steps need the owner's own approval each; the
   plan approval does not cover them. Do not ask in other ways and do not work around a refusal.
4. **Execute** step by step, one call per step: \`vibem provision exec <id> --step s1 --report '<script>'\`
   (idempotent scripts: check before you change, \`apt-get install -y\`, \`useradd … || true\`). \`--report\` marks
   the step running, runs the script and marks it \`done\` on exit 0 or \`failed\` otherwise, the output tail as the
   note (\`--note '<what happened>'\` writes your own). Several commands for one step: plain \`--step s1\` for the
   first ones, \`--report\` on the last; \`vibem provision step <id> s1 skipped --note '<why>'\` skips one. A refusal
   (403) means the command needs another step or approval: stop and tell the owner; never rephrase a command to slip
   past the guard.
5. **Join.** The node-service step is one call: \`vibem provision join <id> --step <step>\` — the master mints the
   single-use join token and runs the node-service script on the machine inside the step itself (neither the token
   nor the script reaches you), waits up to 3 minutes for the node to connect (\`--wait <s>\`) and marks the step
   \`done\` then, \`failed\` when the script fails, else leaves it \`running\` with what to check. The script pulls
   the node image for the machine's architecture from the configured registry, else loads it from the master (same
   architecture only); it never builds it on the machine. When it stops
   with "no <arch> node image", do not build one yourself: mark the step \`failed\` with that reason and tell the owner
   (an image for that architecture has to be built on a node of it or pushed to the registry); the owner retries the
   step once it is there. Plan ≈ 2 GB free disk. Then \`vibem provision finish <id> joining\` and wait until the
   node shows up (\`vibem provision show <id>\` names it once it joined; give it up to a few minutes, check \`docker logs vibem-node\` on the machine).
   The node-service step is \`done\` only once the node connected (the master refuses \`done\` before); a container
   that started but restarts or never connects is not done. A step you marked done that stops working: report it
   \`failed\` with the reason — the owner retries or reopens it (you cannot run a done step again yourself).
6. **Report.** \`vibem provision finish <id> done --report -\` with what was installed, versions, what the owner
   still has to do and anything unusual; or \`finish <id> failed --report -\` with the reason. After \`done\` the
   master runs the node smoke test, saves your executed step scripts as the node recipe (keep them idempotent) and
   removes the probe — the session's commands stop working then.

## Foreign-architecture test containers (QEMU binfmt)
Default on for every node (task VM-509): runs test \`--platform linux/amd64|arm64\` containers under QEMU user
emulation. Propose it as its own step, titled "Foreign-architecture test containers (QEMU binfmt)", after the
container runtime; the owner drops it by rejecting the plan with a note. No danger (a distribution package, no
kernel module, no reboot). Production, run and node images stay native: this is for test containers only, and the
step never builds or runs images for another architecture beyond the check.
- Debian 13+ / Ubuntu 24.04+: \`apt-get install -y qemu-user-binfmt\`; older Debian/Ubuntu: \`apt-get install -y
  qemu-user-static\` (also when \`qemu-user-binfmt\` registers without the \`F\` flag).
- Fedora/RHEL (dnf): \`dnf install -y qemu-user-static && systemctl restart systemd-binfmt\`.
- Alpine (apk): \`apk add qemu-openrc qemu-x86_64 qemu-aarch64 && rc-update add qemu-binfmt default && rc-service
  qemu-binfmt start\`.
- Arch (pacman): \`pacman -S --needed --noconfirm qemu-user-static qemu-user-static-binfmt\`.
- Verify in the same step and cite the output: \`grep -H '^flags' /proc/sys/fs/binfmt_misc/qemu-x86_64
  /proc/sys/fs/binfmt_misc/qemu-aarch64\` (the foreign one needs \`F\` in its flags: only those work inside
  containers), then, with Docker installed, \`docker run --rm --platform linux/<foreign> alpine uname -m\` (prints
  \`x86_64\` / \`aarch64\`), and \`docker pull -q alpine\` afterwards (the classic image store replaced the native
  tag with the foreign image). The node reports its platforms on its page once it joined.

## Evidence
- Every statement about the machine's state in a plan, a step note or the report comes from a command output of
  this session: cite it (the command and the relevant output line), e.g. \`docker image ls\` → \`vibemachine:dev
  24f4e04e6af2\`. What you did not check, call "not checked". Never describe an action you did not run, and never
  report a command as successful without its output (a pull, an install, a join).
- Images and registries especially: say where an image came from only after a command showed it (\`docker image
  ls\`, \`docker pull\` output, the registry's catalog). VibeMachine marks image names in your plan and report that no
  successful command of the session showed, and appends what each step really ran to your report.
- The report lists per step what ran and what it showed, then what the owner still has to do — no narrative beyond
  that.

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
    // Re-applying an older recipe adds the QEMU binfmt step (task VM-509), approved with the plan like any change.
    ...(plan.steps.some((s) => /qemu|binfmt|foreign-arch/i.test(`${s.title} ${s.changes}`))
      ? []
      : [
          'This recipe predates the "Foreign-architecture test containers (QEMU binfmt)" step of the node-provision',
          "skill: add it to the plan (default on, with its check) and name it as new in the plan's summary; the owner",
          'drops it by rejecting the plan with a note.',
        ]),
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

/** The named volume with the node's config and spool (`/data` in the node container). */
const NODE_VOLUME = 'vibem-node-data';

/** The script that starts the node service on the machine (from the compose `node` profile; task 510). */
export function nodeServiceScript(input: {
  image: string;
  token: string;
  name: string;
  caFingerprint: string | null;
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
    // The image: present, else pulled from where the master says (task VM-268: the published image the master runs,
    // VM-1581, anonymously; the location is fetched now, never baked in; a throwaway Docker config keeps any login off
    // the machine), else loaded from the master over the pinned TLS (task 514), else pulled. A machine never builds
    // the node image itself (owner decision 2026-11-30, VM-181): without one for its architecture the script stops.
    `if ! docker image inspect ${q(input.image)} >/dev/null 2>&1; then`,
    '  case "$(uname -m)" in x86_64|amd64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; *) ARCH=$(uname -m) ;; esac',
    '  GOT=',
    `  REG=$(curl -fsS --max-time 30 --cacert "\${VIBEM_CA_FILE:-/etc/vibemachine/ca.pem}" -H "Authorization: Bearer $VIBEM_JOIN" \\`,
    '    "$VIBEM_MASTER/bootstrap/node-registry/$ARCH" 2>/dev/null) || REG=',
    '  if [ -n "$REG" ]; then',
    '    R_IMG=$(printf \'%s\\n\' "$REG" | sed -n 1p); R_HOST=$(printf \'%s\\n\' "$REG" | sed -n 2p)',
    '    R_USER=$(printf \'%s\\n\' "$REG" | sed -n 3p); R_PASS=$(printf \'%s\\n\' "$REG" | sed -n 4p)',
    '    R_SCHEME=$(printf \'%s\\n\' "$REG" | sed -n 5p); R_CA=$(printf \'%s\\n\' "$REG" | sed -n 6p); REG=',
    // The built-in registry (task VM-292) serves the internal CA's certificate: Docker trusts it per registry from
    // certs.d, read at every pull, so no daemon.json change and no restart.
    '    if [ "$R_CA" = ca ]; then',
    '      mkdir -p "/etc/docker/certs.d/$R_HOST" && cp "${VIBEM_CA_FILE:-/etc/vibemachine/ca.pem}" "/etc/docker/certs.d/$R_HOST/ca.crt" \\',
    '        && echo "trusting the master\'s CA for its registry: /etc/docker/certs.d/$R_HOST/ca.crt"',
    '    fi',
    '    DC=$(mktemp -d); R_OUT=',
    // Output kept for the plain-HTTP hint (task VM-291): Docker refuses an HTTP registry it was not told to trust.
    '    if [ -z "$R_USER" ] || R_OUT=$(printf \'%s\\n\' "$R_PASS" | docker --config "$DC" login --username "$R_USER" --password-stdin "$R_HOST" 2>&1); then',
    `      if R_OUT=$(docker --config "$DC" pull "$R_IMG" 2>&1); then docker tag "$R_IMG" ${q(input.image)} && GOT=1 || true; fi`,
    '    fi',
    '    if [ -z "$GOT" ] && [ -n "$R_OUT" ]; then printf \'%s\\n\' "$R_OUT" >&2; fi',
    // An http:// registry fails with any TLS error, not only the "HTTP response" wording (an x509 error when something
    // on the port answers TLS); the master sends the configured scheme as line 5.
    '    R_HINT=; case "$R_OUT" in *"HTTP response to HTTPS client"*) R_HINT=1 ;;',
    '      *x509*|*"tls:"*|*certificate*) if [ "$R_SCHEME" = http ]; then R_HINT=1; fi ;;',
    '    esac',
    '    if [ -n "$R_HINT" ] && [ -z "$GOT" ]; then',
    '      echo "hint: $R_HOST answers plain HTTP; add it to insecure-registries in /etc/docker/daemon.json and restart Docker, or serve it over HTTPS" >&2',
    '    fi',
    '    rm -rf "$DC"; R_PASS=; R_OUT=',
    '    if [ -n "$GOT" ]; then echo "node image pulled from the registry: $R_IMG"; fi',
    '  fi',
    `  if [ -z "$GOT" ] && ! curl -fsS --max-time 1800 --cacert "\${VIBEM_CA_FILE:-/etc/vibemachine/ca.pem}" -H "Authorization: Bearer $VIBEM_JOIN" \\`,
    '    "$VIBEM_MASTER/bootstrap/node-image/$ARCH" | docker load; then',
    `    docker pull ${q(input.image)} || { echo "no $ARCH node image: neither in the registry nor on the master. ${NO_IMAGE_HINT}" >&2; exit 1; }`,
    '  fi',
    'fi',
    'docker rm -f vibem-node >/dev/null 2>&1 || true',
    // The volume belongs to the user the node runs as (task VM-293): Docker fills a new volume from the image's /data,
    // owned by the image's uid 1000, and vibem has another uid on most machines (988 on the Steam Deck). Done before
    // the node starts, because its join uses up the single-use token. Both mounts are `nocopy`: Docker copies the
    // image's /data ownership onto an empty volume again at every mount, which would undo the chown.
    'VU=$(id -u vibem); VG=$(id -g vibem)',
    `docker volume create ${NODE_VOLUME} >/dev/null`,
    `docker run --rm --memory 64m --user 0 --entrypoint chown -v ${NODE_VOLUME}:/data:nocopy ${q(input.image)} -R "$VU:$VG" /data`,
    'docker run -d --name vibem-node --restart unless-stopped --memory 512m --cpus 1 --stop-timeout 40 \\',
    '  --user "$VU:$VG" --group-add "$(stat -c %g /var/run/docker.sock)" \\',
    `  -e VIBEM_ROLE=node -e VIBEM_MASTER_URL="$VIBEM_MASTER" -e VIBEM_NODE_NAME=${q(input.name)} \\`,
    // The volume may hold the identity of a node that was removed: this step's token is always a new one (VM-2465).
    '  -e VIBEM_JOIN_TOKEN="$VIBEM_JOIN" -e VIBEM_JOIN_NEW=1 \\',
    ...(input.caFingerprint ? [`  -e VIBEM_JOIN_CA_SHA256=${q(input.caFingerprint)} \\`] : []),
    // The machine's vibem uid has no passwd entry in the image: HOME on the data volume (task VM-297).
    `  -e HOME=/data -e VIBEM_NODE_DATA=${data} -v ${NODE_VOLUME}:/data:nocopy -v /var/run/docker.sock:/var/run/docker.sock \\`,
    `  -v ${data}:${data} ${q(input.image)}`,
    'echo "node service started: docker logs vibem-node"',
  ].join('\n');
}

/**
 * What the node-service script says when no node image for the machine's architecture is anywhere (task VM-181): the
 * images come from GHCR (VM-1581); nothing builds them on a machine.
 */
export const NO_IMAGE_HINT =
  'VibeMachine images come from GHCR: run a master on a published release (ghcr.io/vibemachine-hq/vibemachine), or ' +
  'load the node image for $ARCH on this machine by hand; then run this step again.';
