FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS build

ARG NPM_REGISTRY=https://packagefeedproxy.microsoft.io/npm/
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN BUN_CONFIG_REGISTRY="$NPM_REGISTRY" bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN bun run build \
    && bun build --compile --aot --trim \
      --no-compile-autoload-dotenv \
      --no-compile-autoload-bunfig \
      --disallow-code-generation-from-strings=strict \
      scripts/container-main.ts \
      --outfile /app/mico \
    && mkdir -p /tmp/runtime-dirs/data /tmp/runtime-dirs/home/node/.config/mico

FROM gcr.io/distroless/cc-debian13:nonroot@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd AS runtime

ENV HOME=/home/node \
    NODE_ENV=production \
    MICO_HOST=0.0.0.0 \
    MICO_PORT=47063 \
    MICO_DB_PATH=/data/board.sqlite \
    MICO_STATIC_DIR=/app/dist
WORKDIR /app
COPY --from=build /app/mico /app/mico
COPY --from=build /app/dist /app/dist
COPY --from=build --chown=1000:1000 /tmp/runtime-dirs/data /data
COPY --from=build --chown=1000:1000 /tmp/runtime-dirs/home/node/.config /home/node/.config
USER 1000:1000
EXPOSE 47063
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
    CMD ["/app/mico", "--healthcheck"]
ENTRYPOINT ["/app/mico"]
