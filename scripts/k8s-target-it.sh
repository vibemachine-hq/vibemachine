#!/usr/bin/env bash
# Pipeline kubernetes steps against a real cluster (task VM-851). Inside a run whose project and node allow test
# machines (SPEC §17.43): creates the run's test machine (or uses VIBEM_IT_TEST_MACHINE), downloads k3d 5.7.4,
# kubectl 1.31.2 and helm 3.16.2 into /root/vibem-k8s-bin there, starts the k3d cluster `vibem-k8s` (one k3s server,
# 1200 MB, no traefik/metrics-server/load balancer, API on 127.0.0.1:6550, a static token for user `deployer`) with
# busybox imported, runs
# packages/master/test/pipeline-kubernetes.it.test.ts and deletes the cluster (and the test machine when this script
# created it). The test machine is not reachable from the run's network, so the test runs the kubernetes target's
# commands in it with `vibem test-machine exec`.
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
# A static bearer token for the token-auth scenario (a service-account JWT would come back redacted by test-machine
# exec): generated here, never printed; the API server knows it from a token file as user `deployer`.
token="vibem-it-$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')"
cleanup() {
  tm 'PATH=/root/vibem-k8s-bin:$PATH k3d cluster delete vibem-k8s >/dev/null 2>&1; rm -f /root/vibem-kubeconfig /root/vibem-k8s-tokens.csv; true' >/dev/null 2>&1 || true
  if [ -n "$created" ]; then vibem test-machine rm "$created" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
# (the CLI echoes the script on stderr: kept quiet)
tm "umask 077; printf '%s,deployer,deployer\n' '$token' > /root/vibem-k8s-tokens.csv" >/dev/null 2>&1
tm 'test -s /root/vibem-k8s-tokens.csv'
tm 'set -e
command -v jq >/dev/null && command -v curl >/dev/null || (apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl jq >/dev/null)
case "$(uname -m)" in x86_64) a=amd64;; aarch64) a=arm64;; *) echo "unsupported arch $(uname -m)" >&2; exit 1;; esac
mkdir -p /root/vibem-k8s-bin && cd /root/vibem-k8s-bin
[ -x k3d ] || { curl -sfL -o k3d https://github.com/k3d-io/k3d/releases/download/v5.7.4/k3d-linux-$a && chmod +x k3d; }
[ -x kubectl ] || { curl -sfL -o kubectl https://dl.k8s.io/release/v1.31.2/bin/linux/$a/kubectl && chmod +x kubectl; }
[ -x helm ] || curl -sfL https://get.helm.sh/helm-v3.16.2-linux-$a.tar.gz | tar xz --strip-components=1 linux-$a/helm
export PATH=/root/vibem-k8s-bin:$PATH
k3d cluster delete vibem-k8s >/dev/null 2>&1 || true
k3d cluster create vibem-k8s --servers 1 --agents 0 --no-lb --servers-memory 1200m --api-port 127.0.0.1:6550 \
  --volume /root/vibem-k8s-tokens.csv:/etc/vibem/tokens.csv@server:0 \
  --k3s-arg "--kube-apiserver-arg=token-auth-file=/etc/vibem/tokens.csv@server:0" \
  --k3s-arg "--disable=traefik@server:0" --k3s-arg "--disable=metrics-server@server:0" --wait --timeout 180s >/dev/null
docker pull -q busybox:stable >/dev/null
k3d image import busybox:stable -c vibem-k8s >/dev/null 2>&1
(umask 077; k3d kubeconfig get vibem-k8s > /root/vibem-kubeconfig)
KUBECONFIG=/root/vibem-kubeconfig kubectl wait --for=condition=Ready node --all --timeout=120s >/dev/null
echo "cluster ready"'
VIBEM_IT_TEST_MACHINE="$machine" VIBEM_IT_K8S_TOKEN="$token" pnpm vitest run packages/master/test/pipeline-kubernetes.it.test.ts
