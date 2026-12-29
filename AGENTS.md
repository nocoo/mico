# Mico

Visual canvas workspace with browser canvas (React/Vite), HTTP/WebSocket daemon, and `mico` agent CLI backed by `node:sqlite`.
Docs: [README](README.md) · [Testing & API](docs/testing.md) · [Deployment](docs/deployment.md) · [Docker](docs/docker.md) · [Azure](docs/deployment-azure.md) · [Retrospective](Retrospective.md)

## Commands & Pitfalls

- Dependencies: use `bun install --frozen-lockfile` only; never set a global registry or leave mirror URLs in `bun.lock` (`rg -c '", "https://' bun.lock` must be `0`).
- Hooks: run `bun run hooks:install` once per clone to point `core.hooksPath` to `.githooks/`.
- Local dev: `bun run dev` (`https://mico.dev.hexly.ai` → `127.0.0.1:7063`) and `bun run daemon` (`127.0.0.1:37063`, Node runtime); local env variable names live in `.env.example` (MAI routes via Larky Gateway and falls back to `~/.config/larky/keys/mico.env` in `laptop` mode).
- Cloudflare Worker (`cloudflare.config.ts`, Build Output v1 under `.cloudflare/output/v1/workers/default/`): `bun run cf:dev` (`cf dev`), `bun run cf:typegen` (`cf workers types`), `bun run cf:build` (`cf build`), `bun run cf:deploy:check` (`cf deploy --prebuilt --dry-run`), and `bun run cf:deploy` (`cf deploy --prebuilt`). Plain `bun run dev` / `bun run build` stay on the Node/Docker SPA pipeline (`dist/`).
- Checks & tests: `bun run check` (`bun fmt --check` + `bun lint --max-warnings=0` + `bun check`), `bun run test:unit` (L1), `bun run test:integration` (L3), `bun run test:e2e` (L4); never start a dev server before Playwright (it manages its own fixture). Keep `Bun.*` globals out of `src/` runtime code (local dev/CLI runs on Node and Cloudflare Workers, while `Dockerfile` compiles `scripts/container-main.ts` with Bun 1.5 AOT onto distroless).
- Container smoke: `node scripts/container-smoke.ts` supports `apple/container` without Docker Desktop (`MICO_CONTAINER_CLI`, `MICO_CONTAINER_DNS`, `crane`).

## Invariants

- Never target `.mico/board.sqlite` or daily ports from tests; Node uses `mkdtempSync` + port `0`, Playwright uses `127.0.0.1:27063` with `MICO_AI_MOCK=1`.
- Keep real AI gateway calls out of CI.
- `MICO_RUNTIME=deploy` must come from process env (never `.env`) and keeps AI Settings read-only; invalid `MICO_AUTH_MODE` or Entra config fails closed.
- Keep deployment IDs, tenant/subscription values, and secrets out of Git.
- `examples/` are executable specs verified by `scripts/examples.test.ts`; update them alongside API changes.
- `docs/prototypes/` contains frozen visual references compared by browser tests and is excluded from `bun fmt` (`bunfig.toml`).
- Do not publish, deploy, or alter branch protection without explicit authorization. For `/api/live` and monitoring setup, use `system1-live`.

## Quality Exceptions

Follows `system1-quality` ([quality-slots.yml](.github/workflows/quality-slots.yml)); `pipeline.yml` also deploys `docs/architecture` to GitHub Pages on `main`.

- `L2 Runtime`: `N/A` (plain Node runtime; `node:sqlite` is exercised in L1 and L3).
- `L1 Unit`: aggregate 90% lines / 90% functions via `base-ci` `lcov_gate.ts` on non-view logic, store, and helpers (excludes `.tsx`, `use*` hooks, static locales, L3 routes; branch coverage is `N/A` in Bun 1.5 LCOV output).
- `S2 Lint`: `bun lint` does not include Biome's CSS/HTML/secret rules; secrets are enforced by G1 `gitleaks`.
- `P1 Package`: `enforced` (production Docker build + container smoke check).

## Skills

- `mico-ai-eval` ([SKILL.md](.agents/skills/mico-ai-eval/SKILL.md)): layered L1–L5 AI prompt, tool, compaction, VAD, and summary evals.
- `mico-canvas-eval` ([SKILL.md](.agents/skills/mico-canvas-eval/SKILL.md)): isolated coding-agent canvas drawing benchmarks and screenshot reviews.
- `mico-deploy` ([SKILL.md](.agents/skills/mico-deploy/SKILL.md)): hosted Azure Container Apps preview build, digest-pinned deploy, and verification.

## Resources & Isolation

| Lane          | Endpoint / State                                                                               | Boundary                                                                 |
| ------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Dev           | `https://mico.dev.hexly.ai` → `127.0.0.1:7063`, daemon `127.0.0.1:37063`, `.mico/board.sqlite` | Daily local board; never target from automated tests                     |
| Tests         | Node: port `0` + `mkdtempSync` DB; Playwright: `127.0.0.1:27063` (`MICO_AI_MOCK=1`)            | Isolated fixtures only; Playwright manages its own server                |
| Container     | `127.0.0.1:47063`, isolated volumes / temp dirs                                                | Local Docker Compose or `container-smoke.ts`; stop daily container first |
| Cloud Preview | Azure Container Apps (ephemeral SQLite, single replica)                                        | Read-only checks unless deployment is authorized                         |
