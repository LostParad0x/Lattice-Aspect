# The Lattice Aspect relay and rendezvous service. Two stages: the first compiles the TypeScript, the second holds only
# the compiled code and the runtime dependencies (npm ci --omit=dev from the lockfile), and runs as an unprivileged user.
# No install scripts run in either stage: nothing the service depends on needs one.
#
# The base image is pinned by digest (the multi-platform index digest of node:22.20.0-alpine, looked up 2026-11-22);
# the tag stays beside it to say what it is. To update: `docker buildx imagetools inspect node:<new tag>`, put the
# Digest line's value after the new tag in both FROM lines, rebuild, and run the tests (OPERATE.md, "Base images").

FROM node:22.20.0-alpine@sha256:dbcedd8aeab47fbc0f4dd4bffa55b7c3c729a707875968d467aaaea42d6225af AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN node node_modules/typescript/bin/tsc -p tsconfig.build.json

FROM node:22.20.0-alpine@sha256:dbcedd8aeab47fbc0f4dd4bffa55b7c3c729a707875968d467aaaea42d6225af
ENV NODE_ENV=production \
    RELAY_STATE_DIR=/var/lib/collab-relay
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY --from=build /build/dist ./dist
# the state folder belongs to the service account alone (the identity key in it must not be readable by others)
RUN addgroup -S relay && adduser -S -D -H -G relay -s /sbin/nologin relay \
 && mkdir -p /var/lib/collab-relay && chown relay:relay /var/lib/collab-relay && chmod 700 /var/lib/collab-relay
USER relay
VOLUME ["/var/lib/collab-relay"]
# 4001 libp2p TCP, 4002 libp2p WebSockets (behind the TLS proxy), 8080 rendezvous API (behind the proxy), 9464 metrics
EXPOSE 4001 4002 8080 9464
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD ["node", "dist/main.js", "healthcheck"]
STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "dist/main.js"]
CMD ["serve"]
