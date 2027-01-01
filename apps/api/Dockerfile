# SPDX-License-Identifier: AGPL-3.0-only
# Production image for the Ploydok API (Bun runtime).
# Build context must be the monorepo root.
#   docker build -f apps/api/Dockerfile -t ghcr.io/makfly/ploydok-api:0.0.1 .

FROM oven/bun:1-debian AS dependencies
WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      libsecret-1-dev \
      python3 \
      build-essential \
 && rm -rf /var/lib/apt/lists/*

# Swarm can override USER bun with a host UID. Ignore owner-only checkout modes.
COPY --chmod=0644 package.json bun.lock ./
# Manifests only: a source edit must not reinstall the dependencies. A workspace
# missing from this list fails the frozen install.
COPY --chmod=0644 apps/api/package.json ./apps/api/package.json
COPY --chmod=0644 apps/web/package.json ./apps/web/package.json
COPY --chmod=0644 packages/agent-proto/package.json ./packages/agent-proto/package.json
COPY --chmod=0644 packages/app-auditor/package.json ./packages/app-auditor/package.json
COPY --chmod=0644 packages/db/package.json ./packages/db/package.json
COPY --chmod=0644 packages/shared/package.json ./packages/shared/package.json
COPY --chmod=0644 packages/ui/package.json ./packages/ui/package.json

# Filter out web/UI runtime dependencies too: their production graph includes
# bundlers. Boot migrations use drizzle-orm and the checked-in SQL files.
# Type declarations and source maps are never loaded at run time: about half of
# the installed size.
RUN bun install --frozen-lockfile --production --filter '@ploydok/*' \
 && rm -rf /root/.bun/install/cache /app/apps/web /app/packages/ui \
 && find /app/node_modules -type f \
      \( -name '*.d.ts' -o -name '*.d.cts' -o -name '*.d.mts' -o -name '*.map' \) -delete \
 && test -z "$(find /app/node_modules -type f -name esbuild -print -quit)"

# Architecture-independent: run it once, never under emulation.
FROM --platform=$BUILDPLATFORM oven/bun:1-debian AS sources
WORKDIR /app
# Read by the platform dependency scan.
COPY agent/Cargo.lock ./agent/Cargo.lock
COPY apps/api ./apps/api
COPY packages ./packages
# chmod: COPY keeps the host file modes and the read bit is not versioned, so a
# 0600 source file would be unreadable by the non-root runtime user.
RUN rm -rf packages/ui \
 && find apps packages -type f -name '*.test.ts' -delete \
 && rm -rf apps/api/tests \
 && chmod -R a+rX /app

FROM moby/buildkit:v0.35.2-rootless AS buildkit

FROM debian:bookworm-slim AS railpack
ARG TARGETARCH
ARG RAILPACK_VERSION=0.46.2
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && case "$TARGETARCH" in \
      amd64) artifact="railpack-v${RAILPACK_VERSION}-x86_64-unknown-linux-musl.tar.gz"; checksum="95342c705a29a0bed31108d03726dbdfb9d4e128464926e13430ce2cf3ebca6c" ;; \
      arm64) artifact="railpack-v${RAILPACK_VERSION}-arm64-unknown-linux-musl.tar.gz"; checksum="0b78b33ae8c3331a8442a0956959dea3b5febda0de1525d8c088c7544c779984" ;; \
      *) echo "unsupported Railpack architecture: $TARGETARCH" >&2; exit 2 ;; \
    esac \
 && curl -fsSL --retry 3 \
      "https://github.com/railwayapp/railpack/releases/download/v${RAILPACK_VERSION}/${artifact}" \
      -o /tmp/railpack.tar.gz \
 && echo "${checksum}  /tmp/railpack.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/railpack.tar.gz -C /usr/local/bin railpack \
 && chmod 0755 /usr/local/bin/railpack

FROM debian:bookworm-slim AS nixpacks
ARG TARGETARCH
ARG NIXPACKS_VERSION=1.41.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && case "$TARGETARCH" in \
      amd64) artifact="nixpacks-v${NIXPACKS_VERSION}-x86_64-unknown-linux-gnu.tar.gz"; checksum="194bcad8c379f78a309eee1a88b2e6b2abc59f354efe7ecd7b4bbaf21de99a06" ;; \
      arm64) artifact="nixpacks-v${NIXPACKS_VERSION}-aarch64-unknown-linux-musl.tar.gz"; checksum="912bd02dd2bb6f9c3a9ed965fe8a68b4aa318dc7a2546e2eca6f2806a894ba39" ;; \
      *) echo "unsupported Nixpacks architecture: $TARGETARCH" >&2; exit 2 ;; \
    esac \
 && curl -fsSL --retry 3 \
      "https://github.com/railwayapp/nixpacks/releases/download/v${NIXPACKS_VERSION}/${artifact}" \
      -o /tmp/nixpacks.tar.gz \
 && echo "${checksum}  /tmp/nixpacks.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/nixpacks.tar.gz -C /usr/local/bin nixpacks \
 && chmod 0755 /usr/local/bin/nixpacks

FROM oven/bun:1-debian AS runtime
WORKDIR /app

# CI passes the UTC date: the cached packages are upgraded again every day.
ARG PLOYDOK_APT_REFRESH=
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends \
      age \
      ca-certificates \
      git \
      libsecret-1-0 \
      tini \
 && rm -rf /var/lib/apt/lists/*

# Changes on every commit: keep it below the package installation.
ARG PLOYDOK_BUILD_VERSION=dev
ENV NODE_ENV=prod \
    PORT=3335 \
    PLOYDOK_BUILD_VERSION=${PLOYDOK_BUILD_VERSION}

COPY --from=buildkit /usr/bin/buildctl /usr/local/bin/buildctl
COPY --from=nixpacks /usr/local/bin/nixpacks /usr/local/bin/nixpacks
COPY --from=railpack /usr/local/bin/railpack /usr/local/bin/railpack
# Two layers: a source edit leaves the dependency layer unchanged on the hosts.
COPY --from=dependencies /app /app
COPY --from=sources /app /app

EXPOSE 3335

WORKDIR /app/apps/api
USER bun
RUN cat /app/package.json /app/bun.lock >/dev/null
LABEL org.opencontainers.image.version="${PLOYDOK_BUILD_VERSION}"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bun", "--preload", "./src/production-preload.ts", "src/index.ts"]
