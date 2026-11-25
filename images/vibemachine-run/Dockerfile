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
RUN pnpm --filter @vibem/cli... build \
 && pnpm --filter @vibem/cli --prod deploy --legacy /out/cli

FROM ${UV_IMAGE} AS uv

# ── run image ────────────────────────────────────────────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE}
ARG TARGETARCH
ARG PLAYWRIGHT_VERSION=1.65.1
ARG PLAYWRIGHT_MCP_VERSION=0.0.86
ARG CHROME_DEVTOOLS_MCP_VERSION=1.14.0
ARG CONTEXT7_MCP_VERSION=4.8.0
ARG MCP_FETCH_VERSION=2026.11.18
ARG GITEA_MCP_VERSION=1.13.0
# Python of the uv tools (Debian's 3.11.2 is too old for mcp-server-fetch); projects use the system python3.
ARG TOOLS_PYTHON_VERSION=3.12
LABEL org.opencontainers.image.title="vibemachine-run" \
      org.opencontainers.image.description="VibeMachine run base image: Node 22, Python + uv, Playwright + Chromium, MCP servers, vibem (provider CLIs are installed per node, decision 45)" \
      org.opencontainers.image.licenses="MIT" \
      io.vibemachine.versions="playwright=${PLAYWRIGHT_VERSION} playwright-mcp=${PLAYWRIGHT_MCP_VERSION} chrome-devtools-mcp=${CHROME_DEVTOOLS_MCP_VERSION} context7-mcp=${CONTEXT7_MCP_VERSION} mcp-server-fetch=${MCP_FETCH_VERSION} gitea-mcp=${GITEA_MCP_VERSION}"
# Shared, read-only tool locations (the run user only reads them): browsers, uv tools, global npm packages.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    UV_TOOL_DIR=/opt/uv/tools \
    UV_TOOL_BIN_DIR=/usr/local/bin \
    UV_LINK_MODE=copy \
    DISABLE_AUTOUPDATER=1 \
    CI=1 \
    LANG=C.UTF-8
# Base tools: git + ssh, build tools, Python 3, search/JSON helpers, tini as PID 1.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git openssh-client ca-certificates curl jq ripgrep less procps unzip xz-utils zip file \
      build-essential pkg-config python3 python3-venv python3-dev tini \
 && rm -rf /var/lib/apt/lists/*
COPY --from=uv /uv /uvx /usr/local/bin/
# Playwright and the npm MCP servers, globally and pinned. No provider CLI (claude, codex) is in any image (decision
# 45, task 259): nodes install them into the node data dir `tools/` on first use and keep them updated (task 211).
# Playwright, browsers and MCP servers leave the image with tasks 288/257.
RUN npm install -g --no-fund --no-audit \
      "playwright@${PLAYWRIGHT_VERSION}" \
      "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" \
      "chrome-devtools-mcp@${CHROME_DEVTOOLS_MCP_VERSION}" \
      "@upstash/context7-mcp@${CONTEXT7_MCP_VERSION}" \
 && npm cache clean --force \
 && rm -rf /root/.npm /tmp/*
# Chromium (+ its system libraries) once for Playwright tests and both browser MCPs (Playwright MCP shares the
# browser revision; chrome-devtools-mcp gets `--executablePath /usr/local/bin/chromium`, there is no Chrome on arm64).
RUN playwright install --with-deps chromium \
 && chrome=$(find "$PLAYWRIGHT_BROWSERS_PATH" -path '*chrome-linux*/chrome' -type f | head -n1) \
 && test -x "$chrome" \
 && ln -s "$chrome" /usr/local/bin/chromium \
 && chmod -R a+rX "$PLAYWRIGHT_BROWSERS_PATH" \
 && rm -rf /var/lib/apt/lists/* /tmp/*
# Python MCP servers as uv tools on a uv-managed Python (installed read-only under /opt/uv/python).
RUN UV_PYTHON_INSTALL_DIR=/opt/uv/python uv tool install --managed-python --python "${TOOLS_PYTHON_VERSION}" \
      "mcp-server-fetch==${MCP_FETCH_VERSION}" \
 && chmod -R a+rX "$UV_TOOL_DIR" /opt/uv/python \
 && rm -rf /root/.cache
# gitea-mcp: release binary for the target arch, verified against the release checksums.
RUN set -eu; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      arm64) arch=arm64 ;; amd64) arch=x86_64 ;; *) echo "unsupported arch ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    base="https://gitea.com/gitea/gitea-mcp/releases/download/v${GITEA_MCP_VERSION}"; \
    file="gitea-mcp_Linux_${arch}.tar.gz"; \
    cd /tmp; \
    curl -fsSLO "${base}/${file}"; \
    curl -fsSL "${base}/gitea-mcp_${GITEA_MCP_VERSION}_checksums.txt" | grep " ${file}\$" | sha256sum -c -; \
    tar -xzf "${file}" gitea-mcp; \
    install -m 755 gitea-mcp /usr/local/bin/gitea-mcp; \
    rm -rf /tmp/*
# Runs as any uid (task 207): the node starts containers as its own uid:gid; the entrypoint gives an unknown uid a
# passwd entry (nss_wrapper) and a writable HOME. Dead push URLs end in a readable message (git-remote-vibem-push-denied).
RUN apt-get update \
 && apt-get install -y --no-install-recommends libnss-wrapper \
 && rm -rf /var/lib/apt/lists/*
COPY --chmod=755 images/vibemachine-run/entrypoint.sh /usr/local/bin/vibem-run-entrypoint
COPY --chmod=755 images/vibemachine-run/git-remote-vibem-push-denied /usr/local/bin/git-remote-vibem-push-denied
# vibem CLI (talks to the master with the run token).
COPY --from=build /out/cli /opt/vibem/cli
RUN ln -s /opt/vibem/cli/dist/bundle/vibem.mjs /usr/local/bin/vibem && chmod 755 /opt/vibem/cli/dist/bundle/vibem.mjs
# Default run user `vibem` (uid 1000, the image's `node` user renamed); its home is writable for any run uid (sticky,
# like /tmp). Root runs are a per-project option (task 139).
RUN groupmod -n vibem node \
 && usermod -l vibem -d /home/vibem -m node \
 && chmod 1777 /home/vibem \
 && mkdir -p /workspace && chown vibem:vibem /workspace
USER vibem
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/vibem-run-entrypoint"]
CMD ["bash"]
