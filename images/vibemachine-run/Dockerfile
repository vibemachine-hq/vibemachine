# syntax=docker/dockerfile:1
# vibemachine-run: the base image of every run container (SPEC §3.1, task 33). Projects extend it with
# `.vibemachine/Dockerfile` (`FROM vibemachine-run:latest`). Multi-arch (arm64 + amd64); build natively for the local
# arch (no QEMU on the Pi):
#   docker build -f images/vibemachine-run/Dockerfile -t vibemachine-run:dev -t vibemachine-run:latest .
# Smoke: scripts/run-image-smoke.sh. Every tool is pinned below; bump the pins deliberately (version stamping, §17).
ARG NODE_IMAGE=node:22-bookworm-slim
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.13.1

# ── vibem CLI (workspace build, production bundle) ───────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable --install-directory /usr/local/bin
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/shared/package.json packages/shared/
COPY packages/cli/package.json packages/cli/
RUN --mount=type=cache,id=vibem-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter @vibem/cli...
COPY tsconfig.base.json tsconfig.json ./
COPY packages/shared packages/shared
COPY packages/cli packages/cli
# The CLI's build identity (task VM-533: `vibem --version` = `<version>+<short sha>`); no .git in the context.
ARG VIBEM_BUILD_COMMIT=""
ARG VIBEM_BUILD_DIRTY=""
# The version of a nightly (VM-1360/VM-1385); empty = package.json's.
ARG VIBEM_BUILD_PACKAGE_VERSION=""
RUN pnpm --filter @vibem/cli... build \
 && pnpm --filter @vibem/cli --prod deploy --legacy /out/cli

FROM ${UV_IMAGE} AS uv

# ── run image ────────────────────────────────────────────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE}
ARG TARGETARCH
# Only for `playwright install-deps` (Chromium's system libraries + fonts); Playwright itself is a node tool (task 288).
ARG PLAYWRIGHT_VERSION=1.65.1
LABEL org.opencontainers.image.title="vibemachine-run" \
      org.opencontainers.image.description="VibeMachine run base image: Node 22, Python + uv, Chromium system libraries, vibem (provider CLIs, Playwright + browsers and MCP servers are installed per node, decision 45)" \
      org.opencontainers.image.licenses="MIT" \
      io.vibemachine.versions="chromium-deps=playwright-${PLAYWRIGHT_VERSION}"
ENV UV_LINK_MODE=copy \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    DISABLE_AUTOUPDATER=1 \
    CI=1 \
    LANG=C.UTF-8
# Base tools: git + ssh, build tools, Python 3, search/JSON helpers, tini as PID 1. `systemd` only for `journalctl`:
# the node's read-only host inspection runs in this image and reads the host journal (`-D /host/var/log/journal`,
# task VM-136); nothing here runs systemd.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git openssh-client ca-certificates curl jq ripgrep less procps unzip xz-utils zip file \
      build-essential pkg-config python3 python3-venv python3-dev tini systemd \
 && rm -rf /var/lib/apt/lists/*
COPY --from=uv /uv /uvx /usr/local/bin/
# pnpm and yarn shims on PATH (task VM-89): no `corepack enable` per run; the package manager a project pins is
# downloaded once into COREPACK_HOME, which the node points at the project's persistent cache (/vibem/cache/corepack).
RUN corepack enable --install-directory /usr/local/bin
# No provider CLI (claude, codex), no Playwright, no browser and no MCP server in any image (decision 45,
# tasks 259/288/257/291): nodes install them into the node data dir `tools/` on first use and keep them updated (task 211).
# Chromium's system libraries and fonts stay here (what `playwright install --with-deps` would add besides the browser).
RUN npx -y "playwright@${PLAYWRIGHT_VERSION}" install-deps chromium \
 && npm cache clean --force \
 && rm -rf /var/lib/apt/lists/* /root/.npm /tmp/*
# `chromium` = the Chromium of the session's `playwright` tool (`tools/playwright/<v>/bin/chromium` on PATH); the
# browser MCPs get `--executable-path /usr/local/bin/chromium` (no Google Chrome on arm64).
COPY --chmod=755 images/vibemachine-run/chromium /usr/local/bin/chromium
# MCP servers are installed per node into `tools/mcp-<name>/<version>/` (npm/PyPI packages, task 257; release
# binaries such as gitea-mcp, checksum-verified, task 291).
# Runs as any uid (task 207): the node starts containers as its own uid:gid; the entrypoint gives an unknown uid a
# passwd entry and a writable HOME. Dead push URLs end in a readable message (git-remote-vibem-push-denied).
# /etc/passwd and /etc/group are writable for any uid (task VM-752): the entrypoint appends the run user there instead
# of preloading nss_wrapper, under which full Chromium builds hang. Runs have no-new-privileges and no capabilities
# (setuid bits do nothing), so an entry gains nothing. nss_wrapper stays as the fallback when they are not writable.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libnss-wrapper \
 && rm -rf /var/lib/apt/lists/*
COPY --chmod=755 images/vibemachine-run/entrypoint.sh /usr/local/bin/vibem-run-entrypoint
COPY --chmod=755 images/vibemachine-run/git-remote-vibem-push-denied /usr/local/bin/git-remote-vibem-push-denied
# The clone step of every run (task VM-951): plain Node + git, run by the entrypoint before the command.
COPY --chmod=644 images/vibemachine-run/vibem-clone.mjs /usr/local/lib/vibem/vibem-clone.mjs
# Dev runs: the e2e guard the entrypoint preloads with VIBEM_E2E_GUARD=1 (task VM-1031).
COPY --chmod=644 images/vibemachine-run/e2e-guard.cjs /usr/local/lib/vibem/e2e-guard.cjs
# COPY --chmod also sets the mode of the directory it creates (0644, no x): the run user could not reach the clone
# script and every run failed at its clone step (VM-1148).
RUN chmod 755 /usr/local/lib/vibem
# vibem CLI (talks to the master with the run token).
COPY --from=build /out/cli /opt/vibem/cli
RUN ln -s /opt/vibem/cli/dist/bundle/vibem.mjs /usr/local/bin/vibem && chmod 755 /opt/vibem/cli/dist/bundle/vibem.mjs \
 && ln -s /opt/vibem/cli/dist/bundle/vibem-mcp.mjs /usr/local/bin/vibem-mcp
# Default run user `vibem` (uid 1000, the image's `node` user renamed); its home is writable for any run uid (sticky,
# like /tmp). Root runs are a per-project option (task 139). The chmod of /etc/passwd and /etc/group (VM-752, above)
# comes after groupmod/usermod: shadow rewrites both files with mode 0664, which undid an earlier chmod.
RUN groupmod -n vibem node \
 && usermod -l vibem -d /home/vibem -m node \
 && chmod 1777 /home/vibem \
 && mkdir -p /workspace && chown vibem:vibem /workspace \
 && chmod 0666 /etc/passwd /etc/group
# Build identity (task VM-533): the commit and `<version>+<short sha>` as OCI labels, last so a new commit only adds
# this metadata layer. Deploy scripts, compose-smoke and node image builds pass them; empty = unknown.
ARG VIBEM_BUILD_COMMIT=""
ARG VIBEM_BUILD_VERSION=""
LABEL org.opencontainers.image.revision="${VIBEM_BUILD_COMMIT}" \
      org.opencontainers.image.version="${VIBEM_BUILD_VERSION}"
USER vibem
WORKDIR /workspace
# -g: signals go to the entrypoint's whole process group (the entrypoint stays the parent of the command, task 368).
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/vibem-run-entrypoint"]
CMD ["bash"]
