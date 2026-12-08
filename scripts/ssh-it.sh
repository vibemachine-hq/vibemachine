#!/usr/bin/env bash
# SSH remote integration test (task 323): builds a tiny sshd + git image (vibem-test-sshgit:dev, from alpine:3),
# starts a throwaway container vibem-test-ssh (64 MB, port 3117 by default) with a bare repo /srv/r.git, runs
# packages/node/test/ssh.it.test.ts against it (deploy key, host key pinning, push, merge, changed host key), then
# packages/master/test/ssh-bridge.it.test.ts (the master's git proxy over SSH, VM-960) and
# packages/master/test/pipeline-ssh.it.test.ts (pipeline ssh steps, VM-848; in runs also against a second sshd with
# PerSourcePenalties, VM-1203) and, in runs, packages/master/test/pipeline-via-node.it.test.ts (ssh/http steps
# via_node in a vibemachine-run container, VM-1151), and removes the container. The image
# stays for the next run (`docker rmi vibem-test-sshgit:dev` removes it). Inside a run with Docker-in-run sshd listens on the test port on a network of its own and is reached by container name
# (scripts/it-docker.sh, task VM-109; the image builds with the classic builder there, DOCKER_BUILDKIT=0).
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=it-docker.sh
. scripts/it-docker.sh
image=vibem-test-sshgit:dev
it_setup vibem-test-ssh "${VIBEM_TEST_SSH_PORT:-3117}" 22
if ! docker image inspect "$image" >/dev/null 2>&1; then
  docker build -q -t "$image" - >/dev/null <<'DOCKERFILE'
FROM alpine:3
RUN apk add --no-cache openssh-server git \
 && adduser -D -s /bin/sh git && sed -i 's/^git:!/git:*/' /etc/shadow \
 && mkdir -p /home/git/.ssh && touch /home/git/.ssh/authorized_keys \
 && chmod 700 /home/git/.ssh && chmod 600 /home/git/.ssh/authorized_keys \
 && git init --quiet --bare -b main /srv/r.git \
 && git init --quiet -b main /tmp/seed && cd /tmp/seed \
 && echo seed > README.md && git add README.md \
 && git -c user.name=it -c user.email=it@it commit --quiet -m seed && git push --quiet /srv/r.git main \
 && rm -rf /tmp/seed && chown -R git:git /home/git /srv/r.git \
 && printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\nAllowUsers git\n' >> /etc/ssh/sshd_config \
 && ssh-keygen -A
CMD ["/usr/sbin/sshd", "-D", "-e"]
DOCKERFILE
fi
trap it_cleanup EXIT
it_cleanup
it_network
# The tests fail authentication on purpose (the deploy key before it is added): OpenSSH >= 9.8 would then refuse the
# test client's address for a while (PerSourcePenalties), which the master's per-request bridge connections hit (VM-963).
penalties=()
if docker run --rm --memory 64m "$image" /usr/sbin/sshd -t -o PerSourcePenalties=no >/dev/null 2>&1; then
  penalties=(-o PerSourcePenalties=no)
fi
it_run --name "$it_name" --memory 64m --memory-swap 64m --pids-limit 64 "${it_publish[@]}" \
  "$image" /usr/sbin/sshd -D -e -p "$it_inner" "${penalties[@]}" >/dev/null
for _ in $(seq 30); do
  ssh-keyscan -T 2 -p "$it_port" "$it_host" 2>/dev/null | grep -q ssh- && break
  sleep 1
done
VIBEM_IT_SSH_HOST="$it_host" VIBEM_IT_SSH_PORT="$it_port" VIBEM_IT_SSH_CONTAINER="$it_name" \
  pnpm vitest run packages/node/test/ssh.it.test.ts
# One after the other: both change the container's host keys.
VIBEM_IT_SSH_HOST="$it_host" VIBEM_IT_SSH_PORT="$it_port" VIBEM_IT_SSH_CONTAINER="$it_name" \
  pnpm vitest run packages/master/test/ssh-bridge.it.test.ts
# VM-1203: a second sshd with a harsh PerSourcePenalties (two connections without login block the source for ~30 s)
# for the pipeline ssh steps. Only where its port is reachable: inside a run (by container name; on the host only the
# first port is published) and with an OpenSSH that has penalties (>= 9.8).
penalty_port=""
if [ -n "$it_net" ] && [ ${#penalties[@]} -gt 0 ]; then
  penalty_port=$((it_inner + 1))
  docker exec -u root "$it_name" /usr/sbin/sshd -p "$penalty_port" -o "PerSourcePenalties=noauth:15 min:15"
fi
# Pipeline ssh steps (VM-848): last, it turns on password logins and replaces the host keys once more.
VIBEM_IT_SSH_HOST="$it_host" VIBEM_IT_SSH_PORT="$it_port" VIBEM_IT_SSH_CONTAINER="$it_name" \
  VIBEM_IT_SSH_PENALTY_PORT="$penalty_port" pnpm vitest run packages/master/test/pipeline-ssh.it.test.ts
# Pipeline ssh/http steps via_node (VM-1151): the step containers in a vibemachine-run image on the sshd's network,
# so only inside a run (on the host the sshd has no network of its own). VIBEM_IT_RUN_IMAGE overrides the image.
run_image="${VIBEM_IT_RUN_IMAGE:-$(docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^vibemachine-run:' | head -n 1 || true)}"
if [ -n "$it_net" ] && [ -n "$run_image" ]; then
  VIBEM_IT_SSH_HOST="$it_host" VIBEM_IT_SSH_PORT="$it_port" VIBEM_IT_SSH_CONTAINER="$it_name" \
    VIBEM_IT_SSH_NETWORK="$it_net" VIBEM_IT_RUN_IMAGE="$run_image" \
    pnpm vitest run packages/master/test/pipeline-via-node.it.test.ts
else
  echo "pipeline-via-node.it: skipped (needs a run with Docker and a local vibemachine-run image)" >&2
fi
