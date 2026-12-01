# shellcheck shell=bash
# Classic-builder copies of BuildKit Dockerfiles (VM-232). A deployment container of a node deploy target talks to
# Docker through the node's deploy proxy, which forwards no BuildKit sessions: it builds with DOCKER_BUILDKIT=0, and the
# classic builder refuses `RUN --mount=…` and `COPY --chmod=…`. Our images use both (a pnpm store cache mount, file
# modes), so the deploy scripts build from a copy that
#   - drops `--mount=…` from RUN instructions (the cache mount only speeds builds up; without it the store stays in the
#     install layer of the build stage, which the layer cache keeps between deploys),
#   - turns `COPY --chmod=<mode> <src> <dest>` (one source) into `COPY <src> <dest>` + `RUN chmod <mode> <dest>`
#     (as root, back to the stage's USER afterwards).
# Anything else BuildKit-only (heredocs, `COPY --link`/`--parents`/`--exclude`, `RUN --network`/`--security`, `--chmod`
# with several sources or a directory destination) fails loudly instead of building something different.
#
#   classic_dockerfile <in> <out>    writes the copy; non-zero with a message on stderr when it cannot
#
# Source it from anywhere; the copy must stay inside the build context when a tool sends only the context (compose).

classic_dockerfile() {
  local in=$1 out=$2
  awk '
    function fail(msg) { printf "classic_dockerfile: %s:%d: %s\n", FILENAME, NR, msg > "/dev/stderr"; bad = 1; exit 1 }
    BEGIN { user = "" }
    /<<[-~]?["'"'"'A-Za-z_]/ && /^[[:space:]]*(RUN|COPY|ADD)[[:space:]]/ { fail("heredocs need BuildKit") }
    /^[[:space:]]*FROM[[:space:]]/ { user = "" }
    /^[[:space:]]*USER[[:space:]]/ { user = $2 }
    /^[[:space:]]*RUN[[:space:]]/ {
      if ($0 ~ /--(network|security)=/) fail("RUN --network/--security need BuildKit")
      gsub(/[[:space:]]--mount=[^[:space:]]+/, "")
      print
      next
    }
    /^[[:space:]]*(COPY|ADD)[[:space:]]/ {
      if ($0 ~ /--(link|parents|exclude|checksum|keep-git-dir)/) fail("this COPY/ADD flag needs BuildKit")
      if ($0 !~ /--chmod=/) { print; next }
      if ($0 ~ /\\[[:space:]]*$/) fail("COPY --chmod over several lines is not supported")
      mode = ""; n = 0
      for (i = 1; i <= NF; i++) {
        if ($i ~ /^--chmod=/) { mode = substr($i, 9); continue }
        args[++n] = $i
      }
      # args: COPY [flags…] src dest
      srcs = 0
      for (i = 2; i <= n; i++) if (args[i] !~ /^--/) srcs++
      dest = args[n]
      if (srcs != 2 || dest ~ /\/$/ || dest ~ /^\[/) fail("COPY --chmod needs exactly one source and a file destination")
      line = args[1]
      for (i = 2; i <= n; i++) line = line " " args[i]
      print line
      if (user != "" && user != "root" && user != "0") {
        print "USER root"; print "RUN chmod " mode " " dest; print "USER " user
      } else {
        print "RUN chmod " mode " " dest
      }
      next
    }
    { print }
  ' "$in" >"$out" || {
    rm -f "$out"
    return 1
  }
}
