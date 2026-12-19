# Build stage
# Pin the patched toolchain so the compiled Go stdlib is reproducible and does
# not depend on a moving tag. go.mod previously held the language version a
# release behind the builder on purpose; taking the patched x/net (with x/sys
# and x/text alongside it) forced that to move, because those releases require
# the newer language version and the module will not build without it.
# The image scan reports stdlib advisories against whichever toolchain built the
# binary, so this pin moves when one lands. 1.27.5 clears CVE-2026-97044 (IDNA
# conversion of long Unicode hostnames), CVE-2026-97047 (a backend sending very
# many trailers), CVE-2026-97048 and CVE-2026-97049 (crafted Content-Type /
# Content-Disposition parsing in mime and mime/multipart) and CVE-2026-97053 (an
# HTTPS proxy seeing request content); earlier pins cleared crypto/x509 and
# crypto/tls advisories. Our own code imports none of net/http, mime or
# net/http/httputil, but grpc-go links them (its transport and proxy resolver,
# and x/net/trace), so the packages are in both binaries. No path to them looks
# reachable as deployed: the server speaks gRPC over grpc-go's own HTTP/2
# transport, never parses multipart bodies or proxies to a backend, makes no
# outbound connections, and is plaintext; the health probe dials the local
# server only. These bumps are scanner remediation and defence in depth, not
# fixes for exploitable paths.
FROM golang:1.27.5-alpine AS builder

WORKDIR /app

# Cache dependency downloads
COPY go.mod go.sum ./
RUN go mod download

# Copy source and build the server + the gRPC health probe. Both are compiled
# in the builder (which has the Go toolchain); only the resulting static
# binaries are copied into the runtime image — never the toolchain itself
# (copying /usr/local/go added ~400MB to the final image as a permanent layer).
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -o /cel-evaluator .

# grpc-health-probe is built from a throwaway module rather than
# `go install pkg@version`, which would resolve the TOOL's own go.mod and bake
# its pinned transitive deps (v0.4.53 still ships an older grpc —
# GHSA-hrxh-6v49-42gf) with no way for us to override them. Inside a module we
# can require the patched grpc explicitly; MVS then selects it for the build.
# Keep the grpc version here in step with the one in go.mod.
#
# go-jose is pinned for the same reason. The probe pulls it in through its SPIFFE
# support, and the image scan flags the version it would otherwise resolve
# (CVE-2026-116587, CPU exhaustion parsing a crafted JWK). The probe here only
# ever runs as a plaintext health check, so that path is never entered — but the
# service image is scanned as a whole, and this module is the only place the
# version can be forced.
#
# x/net and x/text move in step with go.mod. v0.64.0 clears CVE-2026-97044 and
# CVE-2026-97047 in x/net (the idna and http2 counterparts of the stdlib fixes
# above; v0.62.0 had cleared CVE-2026-78661 in x/net/html, which neither binary
# links). `go list -deps` shows http2, hpack, httpguts, idna and trace from
# x/net, all via grpc; x/net v0.64.0 requires x/text v0.44.0.
RUN mkdir -p /tools && cd /tools \
    && go mod init tools \
    && GOFLAGS=-mod=mod go get github.com/grpc-ecosystem/grpc-health-probe@v0.4.53 \
    && GOFLAGS=-mod=mod go get google.golang.org/grpc@v1.83.2 \
    && GOFLAGS=-mod=mod go get golang.org/x/text@v0.44.0 \
    && GOFLAGS=-mod=mod go get golang.org/x/net@v0.64.0 \
    && GOFLAGS=-mod=mod go get github.com/go-jose/go-jose/v4@v4.1.8 \
    && GOFLAGS=-mod=mod CGO_ENABLED=0 GOOS=linux go build -o /usr/local/bin/grpc-health-probe \
       github.com/grpc-ecosystem/grpc-health-probe

# Runtime stage
FROM alpine:3.25

ARG GIT_REVISION=unknown
LABEL org.opencontainers.image.revision="${GIT_REVISION}"
ENV GIT_REVISION="${GIT_REVISION}"

# `apk upgrade` before installing: the alpine:3.25 tag is only rebuilt
# periodically, so a base-image CVE stays present until it is. Upgrading against
# the current package index closes that window at build time — this is how
# CVE-2026-14456 (openssl DoS, libcrypto3/libssl3 3.5.7-r0 -> 3.5.8-r0) reached
# the runtime image. The node:24-alpine service images run the same full
# upgrade for the same reason (busybox, CVE-2026-124747).
RUN apk --no-cache upgrade \
    && apk --no-cache add ca-certificates \
    && adduser -D -u 1000 cel

COPY --from=builder /usr/local/bin/grpc-health-probe /usr/local/bin/grpc-health-probe
COPY --from=builder /cel-evaluator /usr/local/bin/cel-evaluator

USER cel

EXPOSE 50051

ENTRYPOINT ["cel-evaluator"]
