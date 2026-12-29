# API Gateway — GraphQL + REST + FHIR
# The rule evaluator is Go, compiled to WebAssembly. Keep the version in step with
# `toolchain` in packages/cel-evaluator/go.mod; the build fetches that one if it differs.
FROM golang:1.27.5-alpine AS go

FROM node:24-alpine AS builder

COPY --from=go /usr/local/go /usr/local/go
ENV PATH="/usr/local/go/bin:${PATH}"

RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml turbo.json tsconfig.json tsconfig.build.json ./
COPY packages/ packages/
COPY domain-packs/ domain-packs/
COPY tests/ tests/
COPY tools/ tools/

RUN pnpm install --frozen-lockfile
RUN pnpm turbo build --filter=@openfoundry/api...

# Runtime stage
FROM node:24-alpine

# Upgrade every OS package at build time. node:24-alpine is only rebuilt
# periodically, so its Alpine packages lag the security repository; a
# targeted upgrade (this used to name libcrypto3/libssl3 alone) leaves
# every other package at the base image's version, which is how busybox
# 1.38.0-r9 (CVE-2026-124747) reached the images. A full upgrade picks up
# each Alpine fix on the next fresh build: CI and release runners always
# build fresh, but a local daemon reuses this layer from its cache, so
# rebuild with `--pull --no-cache` to pick up a new fix locally. Node
# itself is not an apk package, so this does not change the Node version.
RUN apk upgrade --no-cache

ARG GIT_REVISION=unknown
LABEL org.opencontainers.image.revision="${GIT_REVISION}"
ENV GIT_REVISION="${GIT_REVISION}"

RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

WORKDIR /app

COPY --from=builder /app/package.json /app/pnpm-workspace.yaml /app/pnpm-lock.yaml ./
COPY --from=builder /app/packages/ packages/
COPY --from=builder /app/domain-packs/ domain-packs/
COPY --from=builder /app/tests/ tests/
COPY --from=builder /app/tools/ tools/

RUN pnpm install --frozen-lockfile --prod \
    && rm -rf /root/.cache/node/corepack \
              /usr/local/lib/node_modules/npm \
              /usr/local/bin/npm /usr/local/bin/npx

USER node

EXPOSE 4000

CMD ["node", "packages/api/dist/server.js"]
