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
# Build stamp of the master (task 371): there is no .git in the context, so the commit comes as build args.
COPY scripts/build-info.mjs scripts/
ARG VIBEM_BUILD_COMMIT=""
ARG VIBEM_BUILD_DIRTY=""
ARG VIBEM_BUILD_TIME=""
RUN pnpm build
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

# The node image's own build context (task VM-181): a joined node of another architecture than the master's builds
# the node image natively from it (`GET /nodes/source.tar.gz`, task VM-277). Only what this Dockerfile copies — never other
# files of the checkout (e.g. a private companion repo next to the sources).
FROM ${NODE_IMAGE} AS source
WORKDIR /ctx
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json tsconfig.json ./
COPY packages packages
COPY scripts/build-info.mjs scripts/
COPY images/vibemachine images/vibemachine
RUN tar -czf /node-source.tar.gz -C /ctx .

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
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini ca-certificates git openssh-client \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && mkdir -p /data && chown node:node /data
WORKDIR /app
COPY --from=build --chown=node:node /out/master /app/master
COPY --from=build --chown=node:node /out/cli /app/cli
COPY --from=build --chown=node:node /out/web /app/web
COPY --from=build --chown=node:node /out/probe /app/probe
COPY --from=source --chown=node:node /node-source.tar.gz /app/node-source.tar.gz
COPY --chmod=755 images/vibemachine/entrypoint.sh /usr/local/bin/vibem-entrypoint
RUN ln -s /app/cli/dist/bundle/vibem.mjs /usr/local/bin/vibem && chmod 755 /app/cli/dist/bundle/vibem.mjs \
 && ln -s /app/cli/dist/bundle/vibem-mcp.mjs /usr/local/bin/vibem-mcp \
 && ln -s /app/master/dist/main.js /usr/local/bin/vibem-master && chmod 755 /app/master/dist/main.js
USER node
VOLUME ["/data"]
EXPOSE 3100
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.VIBEM_PORT||3100)+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "vibem-entrypoint"]
