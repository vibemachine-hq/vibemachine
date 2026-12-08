# syntax=docker/dockerfile:1
# VibeMachine image: master / node / master+node, chosen by VIBEM_ROLE (SPEC §3.1).
# Build natively for the local arch (no QEMU on the Pi):
#   docker build -f images/vibemachine/Dockerfile -t vibemachine:dev .
ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable --install-directory /usr/local/bin
WORKDIR /src
# Manifests first so the dependency layer is cached across source changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/shared/package.json packages/shared/
COPY packages/agent-adapters/package.json packages/agent-adapters/
COPY packages/master/package.json packages/master/
COPY packages/node/package.json packages/node/
COPY packages/cli/package.json packages/cli/
COPY packages/web/package.json packages/web/
RUN --mount=type=cache,id=vibem-pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile
COPY tsconfig.base.json tsconfig.json ./
COPY packages packages
# The clone step script: the node's build ships it in its dist/ for host runs (task VM-972), so /app/master and the
# native bundle carry it.
COPY images/vibemachine-run/vibem-clone.mjs images/vibemachine-run/
# Build stamp of the master (task 371): there is no .git in the context, so the commit comes as build args.
COPY scripts/build-info.mjs scripts/
# One-byte module sources (VM-1212): after the build, non-Latin-1 characters in dist/*.js become \u escapes.
COPY scripts/latin1-dist.mjs scripts/
# Licence notices the web build copies into Settings › About (task VM-26).
COPY LICENSE THIRD_PARTY.md ./
ARG VIBEM_BUILD_COMMIT=""
ARG VIBEM_BUILD_DIRTY=""
ARG VIBEM_BUILD_TIME=""
ARG VIBEM_BUILD_RELEASE=""
# The version of a nightly (VM-1360, scripts/build-info.mjs); empty = package.json's.
ARG VIBEM_BUILD_PACKAGE_VERSION=""
# Packages built at once and Node options of the build (task VM-920): 2 and none by default. Inside runs the run's
# Docker proxy caps a build at docker_in_run.mem_limit_mb (2 GB by default), master's tsc -b alone peaks ~1.7 GB and
# Node sizes its default heap from that cgroup limit, so scripts/image-build.sh passes 1 and a larger heap there.
ARG VIBEM_BUILD_CONCURRENCY=2
ARG VIBEM_BUILD_NODE_OPTIONS=""
RUN NODE_OPTIONS="${VIBEM_BUILD_NODE_OPTIONS}" pnpm -r --workspace-concurrency=${VIBEM_BUILD_CONCURRENCY} build \
 && node scripts/latin1-dist.mjs packages/shared/dist packages/agent-adapters/dist packages/master/dist packages/node/dist
# Self-contained production bundle of the master (workspace deps injected, dev deps dropped). The bundle keeps the
# package `files`: dist/ and drizzle/ (SQL migrations, applied at startup from ../../drizzle relative to dist/db/).
COPY images/vibemachine/prune-deploy.sh /usr/local/bin/vibem-prune-deploy
RUN --mount=type=cache,id=vibem-pnpm-store,target=/pnpm/store \
    pnpm --filter @vibem/master --prod deploy --legacy /out/master \
 && test -f /out/master/drizzle/meta/_journal.json \
 && sh /usr/local/bin/vibem-prune-deploy /out/master \
 && pnpm --filter @vibem/cli --prod deploy --legacy /out/cli \
 && cp -r packages/web/dist /out/web
# The provisioning probe for both architectures (task 504): one gzipped single executable each, served to new machines
# at /bootstrap/<token>/probe/<arch>. The other architecture's Node comes from nodejs.org, checksum-verified.
RUN node packages/node/build-probe.mjs /out/probe --arch arm64,amd64

# The build context of the node and run images (tasks VM-181, VM-298): a joined node of another architecture than the
# master's builds the node image and the run image natively from it (`GET /nodes/source.tar.gz`, task VM-277). Only
# what this Dockerfile and images/vibemachine-run/Dockerfile copy — never other files of the checkout (e.g. a private
# companion repo next to the sources). scripts/node-source-context.test.mjs keeps it complete.
FROM ${NODE_IMAGE} AS source
WORKDIR /ctx
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json tsconfig.json ./
COPY packages packages
COPY scripts/build-info.mjs scripts/latin1-dist.mjs scripts/
COPY LICENSE THIRD_PARTY.md ./
COPY images/vibemachine images/vibemachine
COPY images/vibemachine-run images/vibemachine-run
RUN tar -czf /node-source.tar.gz -C /ctx .

# The docker CLI with the buildx plugin (task VM-291): the node runs `docker` for registry tests (VM-206), node image
# builds with BuildKit (VM-277) and project images; the image had none ("spawn docker ENOENT"). Static binaries from
# download.docker.com and the buildx release (Apache-2.0), pinned per architecture by sha256; only the client is kept.
FROM ${NODE_IMAGE} AS docker-cli
ARG TARGETARCH
ARG DOCKER_VERSION=29.10.1
ARG BUILDX_VERSION=v0.39.1
# gitleaks (MIT) for the pre-push scan of public mirror pushes, a master job (task VM-869).
ARG GITLEAKS_VERSION=8.30.1
# trivy (Apache-2.0) for the periodic dependency vulnerability scan, a master job (task VM-1134).
ARG TRIVY_VERSION=0.77.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
      arm64) d_arch=aarch64; d_sha=a38c8a9ef6d17bce07499bfd3a3688542274769dc3b4f75c06ea2705fe65053e; \
             b_sha=05c88e0f9152825e609a1cdb391faf14d5f94d23d071eaecb87bae69d98da8b8; \
             g_arch=arm64; g_sha=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080; \
             t_arch=ARM64; t_sha=fd74c0251b136a68532f1cdbe38c3a52c2da1b4f11b0b81f643babfbc36ca595 ;; \
      amd64) d_arch=x86_64; d_sha=061642059fa7f2ed9b2f04a327a951cff4249585cf04b2661c2a6539197c9962; \
             b_sha=903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4; \
             g_arch=x64; g_sha=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb; \
             t_arch=64bit; t_sha=c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6 ;; \
      *) echo "no pinned docker CLI for $arch" >&2; exit 1 ;; \
    esac; \
    mkdir -p /out; cd /tmp; \
    curl -fsSLo docker.tgz "https://download.docker.com/linux/static/stable/${d_arch}/docker-${DOCKER_VERSION}.tgz"; \
    echo "${d_sha}  docker.tgz" | sha256sum -c -; \
    tar -xzf docker.tgz docker/docker; mv docker/docker /out/docker; \
    curl -fsSLo /out/docker-buildx \
      "https://github.com/docker/buildx/releases/download/${BUILDX_VERSION}/buildx-${BUILDX_VERSION}.linux-${arch}"; \
    echo "${b_sha}  /out/docker-buildx" | sha256sum -c -; \
    curl -fsSLo gitleaks.tgz \
      "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${g_arch}.tar.gz"; \
    echo "${g_sha}  gitleaks.tgz" | sha256sum -c -; \
    tar -xzf gitleaks.tgz gitleaks; mv gitleaks /out/gitleaks; \
    curl -fsSLo trivy.tgz \
      "https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_Linux-${t_arch}.tar.gz"; \
    echo "${t_sha}  trivy.tgz" | sha256sum -c -; \
    tar -xzf trivy.tgz trivy; mv trivy /out/trivy; rm -f trivy.tgz; \
    chmod 755 /out/docker /out/docker-buildx /out/gitleaks /out/trivy; \
    /out/docker --version; /out/docker-buildx version; /out/gitleaks version; /out/trivy --version

FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="vibemachine" \
      org.opencontainers.image.description="VibeMachine master/node" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production \
    VIBEM_ROLE=master+node \
    VIBEM_DATA_DIR=/data \
    VIBEM_PORT=3100 \
    VIBEM_HOST=0.0.0.0 \
    VIBEM_CLI_BUNDLE=/app/cli/dist/bundle
# git: the in-process node of master+node prepares workspaces with host git (task 205; no image size budget,
# decision 35). openssh-client: SSH remotes with the project's deploy key and ssh-keyscan host key pinning (task 323).
# npm, yarn and corepack are not needed at runtime.
# /etc/passwd and /etc/group are writable for any uid (task VM-1325, like the run image's VM-752): the entrypoint adds
# an entry for a container uid the image does not know (compose's VIBEM_UID), which ssh needs. No setuid/setgid bits
# stay in the image (su, passwd, ssh-keysign, …), so a forged entry gains nothing.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini ca-certificates git openssh-client \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && mkdir -p /data && chown node:node /data \
 && find / -xdev -type f -perm /6000 -exec chmod ug-s {} + \
 && chmod 0666 /etc/passwd /etc/group
WORKDIR /app
COPY --from=build --chown=node:node /out/master /app/master
COPY --from=build --chown=node:node /out/cli /app/cli
COPY --from=build --chown=node:node /out/web /app/web
COPY --from=build --chown=node:node /out/probe /app/probe
COPY --from=source --chown=node:node /node-source.tar.gz /app/node-source.tar.gz
COPY --from=docker-cli /out/docker /usr/local/bin/docker
COPY --from=docker-cli /out/docker-buildx /usr/local/lib/docker/cli-plugins/docker-buildx
COPY --from=docker-cli /out/gitleaks /usr/local/bin/gitleaks
COPY --from=docker-cli /out/trivy /usr/local/bin/trivy
COPY --chmod=755 images/vibemachine/entrypoint.sh /usr/local/bin/vibem-entrypoint
COPY --chmod=755 images/vibemachine/healthcheck.sh /usr/local/bin/vibem-healthcheck
RUN ln -s /app/cli/dist/bundle/vibem.mjs /usr/local/bin/vibem && chmod 755 /app/cli/dist/bundle/vibem.mjs \
 && ln -s /app/cli/dist/bundle/vibem-mcp.mjs /usr/local/bin/vibem-mcp \
 && ln -s /app/master/dist/main.js /usr/local/bin/vibem-master && chmod 755 /app/master/dist/main.js
# Build identity (task VM-533): the commit and `<version>+<short sha>` as OCI labels, last so a new commit only adds
# this metadata layer. Deploy scripts, compose-smoke and node image builds pass them; empty = unknown.
ARG VIBEM_BUILD_COMMIT=""
ARG VIBEM_BUILD_VERSION=""
LABEL org.opencontainers.image.revision="${VIBEM_BUILD_COMMIT}" \
      org.opencontainers.image.version="${VIBEM_BUILD_VERSION}"
USER node
VOLUME ["/data"]
EXPOSE 3100
# By role (task VM-454): the master's HTTP health, or the node agent's health file in the node role (no port there).
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["vibem-healthcheck"]
ENTRYPOINT ["/usr/bin/tini", "--", "vibem-entrypoint"]
