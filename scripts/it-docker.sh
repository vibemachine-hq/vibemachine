# shellcheck shell=bash disable=SC2034  # the it_* variables are read by the scripts that source this file
# Shared by the Docker integration scripts (gitea-it, ssh-it, ntfy-it; task VM-109). Source it after `cd` to the
# repo root, then call `it_setup <container name> <port> <service's own port>`.
#
# On the host the service publishes its port on 127.0.0.1 as before. Inside a VibeMachine run with Docker-in-run
# (VIBEM_RUN_ID set, DOCKER_HOST = the run's filtered socket) published ports bind to the host's loopback, which
# the run container cannot reach — so the service gets a network of its own (the node makes the run container join
# every network the run creates), listens on the test port there and is addressed by container name. Names get the
# run's id as a suffix, so parallel runs and the owner's host runs never collide.

# Whether we run inside a run with Docker-in-run: DOCKER_HOST is the run's proxy socket, a unix socket — since VM-1661
# unix:///run/vibem-docker/docker.sock, before it unix:///var/run/docker.sock (VM-1843: the exact old path missed it).
it_in_run() {
  [ -n "${VIBEM_RUN_ID:-}" ] && [[ "${DOCKER_HOST:-}" == unix://* ]]
}

# it_setup <name> <port> <default inner port>: sets
#   it_name    container name          it_net  network (empty on the host)
#   it_host    where tests reach it    it_port its port there (= <port>)
#   it_inner   the port the service listens on inside its container (its default on the host, <port> in a run)
#   it_publish `docker run` arguments that expose it (array)
it_setup() {
  local base="$1" port="$2" inner="$3"
  if ! command -v docker >/dev/null; then
    echo "no docker CLI on PATH (inside a run: vibem pkg install docker-client)" >&2
    exit 2
  fi
  it_port="$port"
  if it_in_run; then
    local suffix
    suffix="$(printf '%s' "$VIBEM_RUN_ID" | tail -c 8 | tr '[:upper:]' '[:lower:]')"
    it_name="${base}-${suffix}"
    it_net="${base}-${suffix}"
    it_host="$it_name"
    it_inner="$port"
    it_publish=(--network "$it_net")
  else
    if command -v ss >/dev/null && ss -ltn | grep -q ":${port} "; then
      echo "port ${port} is busy; pick a free port in 3101-3119" >&2
      exit 2
    fi
    it_name="$base"
    it_net=""
    it_host=127.0.0.1
    it_inner="$inner"
    it_publish=(-p "127.0.0.1:${port}:${inner}")
  fi
}

# Removes the container (and in a run its network). Safe before starting and from the EXIT trap.
it_cleanup() {
  docker rm -f -v "$it_name" >/dev/null 2>&1 || true
  if [ -n "$it_net" ]; then docker network rm "$it_net" >/dev/null 2>&1 || true; fi
}

# it_run <docker run arguments without -d>: creates and starts a detached container. `docker create` + `docker start`
# rather than `docker run -d`: since Docker CLI 29 `run -d` waits for the answer headers of
# `POST /containers/{id}/wait?condition=next-exit` before it starts the container, which hung on nodes whose run
# socket proxy did not flush streamed headers (VM-109); create + start never sends that wait.
it_run() {
  local id
  id="$(docker create "$@")"
  docker start "$id" >/dev/null
}

# Creates the run's network for the service (no-op on the host). One left by an earlier suite of the same run is reused:
# nodes before VM-109 could not remove it while the run container was attached (run end removes it).
it_network() {
  if [ -n "$it_net" ] && ! docker network inspect "$it_net" >/dev/null 2>&1; then
    docker network create "$it_net" >/dev/null
  fi
}
