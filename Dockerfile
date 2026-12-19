FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS deps

ARG NPM_REGISTRY=https://packagefeedproxy.microsoft.io/npm/
WORKDIR /app
COPY package.json bun.lock ./
RUN BUN_CONFIG_REGISTRY="$NPM_REGISTRY" bun install --frozen-lockfile --production --ignore-scripts

FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS build

ARG NPM_REGISTRY=https://packagefeedproxy.microsoft.io/npm/
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN BUN_CONFIG_REGISTRY="$NPM_REGISTRY" bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN bun run build

FROM node:26.15.1-bookworm-slim@sha256:7aca44a7e957ff8170d0ea1fcfdc4c5828cd31927abd829007d4e5b668ad207e AS runtime

ENV NODE_ENV=production \
    MICO_HOST=0.0.0.0 \
    MICO_PORT=47063 \
    MICO_DB_PATH=/data/board.sqlite \
    MICO_STATIC_DIR=/app/dist
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/src ./src
COPY --from=build /app/scripts/generate-image.ts ./scripts/generate-image.ts
COPY --from=build /app/scripts/verify-managed-ai.ts ./scripts/verify-managed-ai.ts
RUN mkdir -p /data /home/node/.config/mico \
    && chown -R node:node /data /home/node/.config
USER node
EXPOSE 47063
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+process.env.MICO_PORT+'/api/live').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "src/server/index.ts"]
