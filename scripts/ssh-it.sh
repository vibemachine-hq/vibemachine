#!/usr/bin/env bash
# SSH remote integration test (task 323): builds a tiny sshd + git image (vibem-test-sshgit:dev, from alpine:3),
# starts a throwaway container vibem-test-ssh (64 MB, port 3117 by default) with a bare repo /srv/r.git, runs
# packages/node/test/ssh.it.test.ts against it (deploy key, host key pinning, push, merge, changed host key) and
# removes the container. The image stays for the next run (`docker rmi vibem-test-sshgit:dev` removes it).
set -euo pipefail
cd "$(dirname "$0")/.."
port="${VIBEM_TEST_SSH_PORT:-3117}"
name=vibem-test-ssh
image=vibem-test-sshgit:dev
if ss -ltn | grep -q ":${port} "; then
  echo "port ${port} is busy; set VIBEM_TEST_SSH_PORT to a free port in 3101-3119" >&2
  exit 2
fi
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
cleanup() { docker rm -f -v "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
docker run -d --name "$name" --memory 64m --memory-swap 64m --pids-limit 64 -p "127.0.0.1:${port}:22" "$image" >/dev/null
for _ in $(seq 30); do
  ssh-keyscan -T 2 -p "$port" 127.0.0.1 2>/dev/null | grep -q ssh- && break
  sleep 1
done
VIBEM_IT_SSH_PORT="$port" VIBEM_IT_SSH_CONTAINER="$name" pnpm vitest run packages/node/test/ssh.it.test.ts
