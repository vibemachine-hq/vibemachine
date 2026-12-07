#!/usr/bin/env bash
# Pipeline docker steps against a real Docker engine over TLS and SSH (task VM-849). Inside a run whose project and
# node allow test machines (SPEC §17.43): creates the run's test machine (or uses VIBEM_IT_TEST_MACHINE), starts a
# `docker:dind` engine in it (1 GiB, TLS on 127.0.0.1:2376 with its generated client certificates, sshd on
# 127.0.0.1:2222, images app:v1/app:v2 tagged from busybox), runs packages/master/test/pipeline-docker.it.test.ts and
# removes the dind container (and the test machine when this script created it). The test machine is the only place
# a run may get a privileged container (dind needs one); it is not reachable from the run's network, so the test runs
# the docker target's commands in it with `vibem test-machine exec`.
set -euo pipefail
cd "$(dirname "$0")/.."
node_name="${VIBEM_IT_NODE:-}"
created=''
machine="${VIBEM_IT_TEST_MACHINE:-}"
if [ -z "$machine" ]; then
  if [ -z "$node_name" ]; then
    echo "set VIBEM_IT_NODE=<node> (a node with runtime.allow_test_machines) or VIBEM_IT_TEST_MACHINE=<id>" >&2
    exit 2
  fi
  machine="$(vibem test-machine create --node "$node_name" --memory-mb 2048 --ttl 60 --json | node -e \
    'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).id))')"
  created="$machine"
fi
tm() { vibem test-machine exec "$machine" -- "$1"; }
cleanup() {
  tm 'docker rm -f vibem-dind >/dev/null 2>&1; true' >/dev/null 2>&1 || true
  if [ -n "$created" ]; then vibem test-machine rm "$created" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
tm 'command -v ssh-keyscan >/dev/null || (apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openssh-client >/dev/null)'
tm 'docker rm -f vibem-dind >/dev/null 2>&1; docker run -d --privileged --name vibem-dind --memory 1g \
  -e DOCKER_TLS_CERTDIR=/certs -p 127.0.0.1:2376:2376 -p 127.0.0.1:2222:22 docker:27-dind >/dev/null
for i in $(seq 90); do docker exec vibem-dind docker info >/dev/null 2>&1 && break; sleep 1; done
docker exec vibem-dind sh -c "apk add -q --no-cache --upgrade openssh-server openssh-client-common openssh-client-default \
  && ssh-keygen -A >/dev/null && sed -i -e s/^root:!/root:*/ -e s/^root::/root:*:/ /etc/shadow \
  && mkdir -p /root/.ssh && chmod 700 /root/.ssh && /usr/sbin/sshd \
  && docker pull -q busybox:stable >/dev/null && docker tag busybox:stable app:v1 && docker tag busybox:stable app:v2"
for i in $(seq 30); do ssh-keyscan -p 2222 127.0.0.1 2>/dev/null | grep -q ssh- && break; sleep 1; done'
VIBEM_IT_TEST_MACHINE="$machine" pnpm vitest run packages/master/test/pipeline-docker.it.test.ts
