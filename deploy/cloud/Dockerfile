# driftnet cloud (many accounts, one catalogue each) as a container, built from this repository.
# Build from the repository root:
#   docker build -f deploy/cloud/Dockerfile -t driftnet-cloud .
# How to run it, and what must sit in front of it: docs/cloud.md
FROM node:22-slim

LABEL org.opencontainers.image.source="https://github.com/KevinChu1110/driftnet" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.description="driftnet cloud: the multi-account server."

WORKDIR /app
RUN corepack enable

# Dependencies first, so a source change does not reinstall them. tsx (a dev dependency) runs the
# TypeScript sources directly, exactly as `pnpm cloud` does.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY packages/core/package.json packages/core/
RUN pnpm install --frozen-lockfile --filter driftnet --filter @driftnet/server --filter @driftnet/core && pnpm store prune

COPY tsconfig.json ./
COPY packages/core packages/core
COPY apps/server apps/server

ENV NODE_ENV=production \
    DRIFTNET_CLOUD_DATA=/data \
    PORT=8790
# Not root: the server fetches strangers' links.
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8790
# The server answers /healthz on the apex domain; DRIFTNET_CLOUD_DOMAIN is required, so it is set here.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "require('node:http').get({host:'127.0.0.1',port:process.env.PORT,path:'/healthz',headers:{host:process.env.DRIFTNET_CLOUD_DOMAIN}},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"
CMD ["node", "--import", "tsx", "apps/server/src/cloud/main.ts"]
