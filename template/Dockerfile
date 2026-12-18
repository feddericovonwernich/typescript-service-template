FROM node:26.13.0-alpine3.23@sha256:44a3247313f9bc069a4ec25d01b66254ed7dc4d0408727d8720dc827f0753423 AS base
ARG TARGETARCH
RUN case "$TARGETARCH" in \
      amd64) pnpm_arch=x64; pnpm_sha256=6e4c6b73b212e31e934eca04574bf59d693f8bd3482c3b74307a46f6f1e53a79 ;; \
      arm64) pnpm_arch=arm64; pnpm_sha256=8182e2397e5bfc81b6db60713330774332f35e680f1dcf838a28a479f6302a29 ;; \
      *) echo "Unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && wget -q "https://github.com/pnpm/pnpm/releases/download/v12.27.0/pnpm-linux-${pnpm_arch}-musl.tar.gz" -O /tmp/pnpm.tar.gz \
 && echo "$pnpm_sha256  /tmp/pnpm.tar.gz" | sha256sum -c - \
 && mkdir -p /opt/pnpm \
 && tar -xzf /tmp/pnpm.tar.gz -C /opt/pnpm \
 && rm /tmp/pnpm.tar.gz \
 && ln -s /opt/pnpm/pnpm /usr/local/bin/pnpm \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
 && test "$(pnpm --version)" = "12.27.0"
WORKDIR /app
COPY package.json pnpm-lock.yaml ./

FROM base AS build
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY . .
RUN pnpm run build

FROM base AS production-dependencies
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

FROM node:26.13.0-alpine3.23@sha256:44a3247313f9bc069a4ec25d01b66254ed7dc4d0408727d8720dc827f0753423
# Security floors, not exact revisions: Alpine drops superseded revisions, so an exact pin breaks
# the build at its next patch release (see ADR-004 in the typescript-service-template repository).
RUN apk add --no-cache --upgrade \
    'busybox>=1.37.0-r31' 'busybox-binsh>=1.37.0-r31' 'ssl_client>=1.37.0-r31' \
    'libcrypto3>=3.5.10-r0' 'libssl3>=3.5.10-r0' \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/migrations ./migrations
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
