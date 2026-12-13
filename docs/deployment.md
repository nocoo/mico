# Deployment

Mico has one Node.js container runtime. Hosting provider, authentication and AI availability are independent choices. Azure is the first automated cloud target; the application does not import Azure resource identifiers or provision cloud resources at startup.

## Choose a host

| Option                             | Current path                                                                                            | Data and operational trade-offs                                                                                                                                                                                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local Docker                       | `docker compose up --build -d --wait`; [guide](docker.md)                                               | Loopback only. Named volumes retain SQLite and local settings.                                                                                                                                                                                                                                    |
| Azure Container Apps               | [Azure preview guide](deployment-azure.md), automated provision/build/deploy                            | HTTPS, ACR and managed-identity image pull. The cloud preview uses ephemeral SQLite and one replica; Chat can be enabled with managed identity and MAI routes through Larky Gateway, while MOSS stays disabled.                                                                                   |
| VM or another container host       | Run the same image behind an HTTPS reverse proxy; set the environment below                             | A local persistent disk can retain SQLite. Operator owns TLS termination, updates and backups. No Azure-specific application changes required.                                                                                                                                                    |
| Cloudflare in front of a container | Proxy the public hostname to an existing container host, or use a Tunnel to that host                   | The container still runs Node and owns SQLite. Configure its canonical HTTPS origin; prevent any unintended alternate-origin access. No Cloudflare automation or acceptance test is included yet.                                                                                                 |
| Cloudflare Workers + DO + R2       | [Cloudflare guide](#cloudflare-workers--durable-objects--r2); `pnpm run cf:build && pnpm run cf:deploy` | Serves static assets at the edge and routes board state, presence WebSockets (`Hibernation` + `Alarm`), and image blobs to a single global SQLite-backed Durable Object (`demo`) + R2 bucket. Zero idle compute cost when inactive; `MICO_AI_ENABLED=false` works out of the box without AI keys. |

A successful Azure deployment does not establish support for untested providers. Do not copy Azure infrastructure settings into application code to add another host.

## Runtime contract

The image serves UI, API and WebSocket traffic on one port. The reverse proxy must preserve the configured public `Host`, support WebSocket upgrades and stream responses without buffering. Terminate TLS at the hosting edge and keep the container port inaccessible except through that edge.

| Variable                  | Meaning                                                                                                                                                                                                   |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MICO_RUNTIME`            | `laptop` (default): local environment/settings sources. `deploy`: process environment only; the AI Settings tab is hidden and its API remains read-only. This does **not** select an authentication mode. |
| `MICO_HOST` / `MICO_PORT` | Bind address and port. The image defaults to `0.0.0.0:47063`.                                                                                                                                             |
| `MICO_STATIC_DIR`         | Built frontend directory; `/app/dist` in the image.                                                                                                                                                       |
| `MICO_DB_PATH`            | SQLite path; choose a writable local filesystem. The Azure preview uses `/tmp/mico/board.sqlite`.                                                                                                         |
| `MICO_PUBLIC_ORIGIN`      | Exact canonical public HTTPS origin, with no path/query/fragment. Required for Entra login. Host/Origin checks use it rather than trusting forwarded headers.                                             |
| `MICO_AUTH_MODE`          | `none` (default), `demo` or `entra`. Optional and independent of runtime/hosting provider. `demo` gives every caller one shared tenant with presenter-gated canvas management.                            |
| `MICO_AI_ENABLED`         | `true` (default) or `false`. False disables AI/voice/image-generation entrypoints and removes the requirement for Chat provider configuration. Manual drawing and image uploads still work.               |
| `MICO_EPHEMERAL`          | `true` displays the temporary-data warning. Default false. This is a notice, not a persistence implementation.                                                                                            |

AI configuration is documented separately in [ai-configuration.md](ai-configuration.md). `MICO_AI_AUTH_MODE` independently selects API-key or managed-identity authentication for Chat (it does not alter user login); MAI always routes through Larky Gateway (`LARKY_MAI_BASE_URL` + `LARKY_API_KEY`). `MICO_MOSS_ENABLED=false` disables MOSS even when Chat/MAI are enabled. With AI disabled, do not supply dummy provider credentials or a laptop gateway URL.

### Authentication is optional, not implicit

`MICO_AUTH_MODE=none` is useful on loopback or a genuinely access-controlled network. A public deployment with this mode gives every reachable caller access to the instance's canvas and its mutations. Merely putting a login page in front of the frontend does not protect API or WebSocket routes.

For Entra login set:

- `MICO_AUTH_MODE=entra`
- `MICO_PUBLIC_ORIGIN`
- `MICO_AUTH_TENANT_ID`: the **login application's tenant**.
- `MICO_AUTH_CLIENT_ID`: the existing or newly registered SPA application ID.
- `MICO_AUTH_ALLOWED_OBJECT_IDS`: comma-separated allowed user object IDs **in the login tenant**.

Use the browser's MSAL authorization-code flow with PKCE. Register `${MICO_PUBLIC_ORIGIN}/auth/callback` on the **Single-page application** platform, not Web or Mobile/Desktop. No client secret, implicit grant or server-side code redemption is needed. When sharing an App ID with another application, add the callback without deleting existing redirects. Shared App IDs share a token audience/trust boundary; Mico keeps its own allowed-user list and session cookies.

The resource tenant and login tenant may be different. Neither the Azure CLI default tenant nor the managed identity determines the login issuer. Keep both sets of configuration outside the repository. Do not commit deployment IDs, user IDs, resource names or the real public origin to source, examples or acceptance reports.

The Debug entry sits immediately after Canvases in the identity bar when hosted status or a signed-in user is present. The panel contains deployment/AI status and sign-out instead of separate floating badges. Signed-in users can display their Microsoft profile photo: the browser silently requests delegated `User.Read` and fetches the fixed Graph photo endpoint, without broadening the base login scopes. Tokens and photo bytes are not sent to the canvas server or stored in SQLite. Missing consent, a missing photo or a failed request leaves a styled initial/icon entry without blocking the canvas; no extra sign-in prompt opens just to load a photo. Photo object URLs are released when the session/view changes.

The service validates token signature, issuer, audience, tenant, expiry and allowed object ID. Sessions are opaque, server-side, bounded and held in memory; cookies are Secure, HttpOnly and SameSite=Lax. Restarting a preview requires signing in again. All canvas/image APIs and WebSocket upgrades are protected when login is enabled; state-changing browser requests require the configured Origin. Health and login bootstrap remain public. Invalid configuration stops startup instead of silently turning authentication off. The daemon waits for storage initialization before listening; failed initialization exits unsuccessfully and remains a `503 UNAVAILABLE` health response for embedded servers. Shutdown drains accepted storage operations and propagates cleanup failures.

## Preview storage contract

The first Azure target is a **disposable preview**, not durable hosting:

- SQLite and uploaded/generated image bytes live in the replica's temporary filesystem.
- Container restarts, replacements, new revisions and platform maintenance can lose all preview data.
- One replica and `minReplicas=1` prevent neither replacement nor data loss.
- A single-revision rollout may briefly have old and new processes with different temporary databases. Do not use this deployment for important work.
- Login sessions also disappear on replacement. Rollback restores code, not data.
- Do not upload a daily/local database as part of the image.

Durable deployment is a separate change: use a local disk on a single host with verified backups, or move authoritative data to a managed database. Do not treat copying a live SQLite file to Blob or mounting it over a network filesystem as a persistence guarantee.

Each signed-in identity gets its own workspace: a personal tenant with its own canvas list, active canvas and image assets, derived from the verified object id. A signed-in user never sees another user's canvases, and no request can reach a canvas belonging to a different tenant. Anonymous mode (`MICO_AUTH_MODE=none`) keeps one `local` tenant for the whole instance, so a public deployment without login still shares every canvas with every caller.

Private tenants are not shared, and there is no separate shared collection of boards. Multi-user sessions are presence rooms inside one tenant: `MICO_AUTH_MODE=demo` gives every caller of that daemon one shared tenant, and `?meetingid=<id>` (or the `X-Mico-Meeting` header) scopes a tenant to one meeting by hash. Roles are trusted, client-declared presenter roles, not invitation-based authorization: anyone with access may request the single presenter slot with `sharer=true`. Participants draw and read like the presenter; only canvas management in demo mode and the AI/voice endpoints require the presenter role. Presence, role reservations and viewports are in-memory and require one live replica, while the boards themselves persist in that tenant's SQLite database. See the [demo and multi-user contract](../README.md#演示与多人在线).

## Acceptance

1. `/api/live` returns the deployed version without exposing data or credentials.
2. With Entra enabled, anonymous `/` opens the sign-in flow; `/api/state`, images and WebSocket upgrades reject anonymous callers.
3. Sign-in reaches the registered SPA callback, establishes a server session and opens the canvas. Logout revokes the session.
4. Draw a note, edit it and refresh; verify WebSocket synchronization in the same live replica.
5. Open Debug beside Canvases to inspect the preview notice, AI availability, account and application version. Disabled AI must not contact providers or request the microphone. For a managed-AI profile, validate Chat and MAI only after explicit usage authorization and verify MOSS remains disabled.
6. Foreign Origin and forged/expired sessions are rejected.

Local automated tests use mock identity keys and isolated databases; they do not prove the live Entra callback is registered. Record real browser sign-in as a separate manual acceptance step.

## Cloudflare Workers + Durable Objects + R2

`cloudflare.config.ts` configures a Cloudflare-native deployment (`src/cloudflare/worker.ts` + `BoardDurableObject` in `src/cloudflare/boardDo.ts`) built with `cf@1.0.0` + `@cloudflare/vite-plugin@2.0.0` into `.cloudflare/output/v1/workers/default/` and backed by:

- **Workers Static Assets** for the built SPA bundle (`notFoundHandling: 'single-page-application'`).
- **Single SQLite-backed Durable Object (`demo`)** using `createDoSqliteSql` (`src/server/sql-do.ts`) for interactive SQLite transaction rollback, and `Whiteboards` with `heartbeatIntervalMs: 0`, WebSocket Hibernation (`ctx.acceptWebSocket` + auto-response `ping`/`pong`), and DO Alarms (active only while a presenter handoff request is pending) so idle boards consume zero compute.
- **R2 (`IMAGES`)** via `createR2BlobStore` (`src/server/blob-r2.ts`) for uploaded images.

Default Cloudflare configuration (`cloudflare.config.ts` `worker.env`):

- `MICO_RUNTIME=deploy`, `MICO_AUTH_MODE=demo`, `MICO_AI_ENABLED=false`, `MICO_MOSS_ENABLED=false`, `MICO_EPHEMERAL=false`, `MICO_PUBLIC_ORIGIN=https://mico.hexly.ai`.
- Stateless endpoints (`/api/live`, `/api/runtime`, `/api/auth/session`, `/api/auth/logout`, `OPTIONS`, and disabled `/api/ai/*` or `/api/moss/*`) respond directly in the Worker without waking the Durable Object.
- Board API and `/api/events` routes always resolve to the single global `demo` Durable Object regardless of `?meetingid=` or `X-Mico-Meeting`.

Build and verify locally before deploying:

```sh
pnpm run cf:build
pnpm run cf:deploy:check
pnpm run cf:dev -- --host 127.0.0.1 --port 28787 --strictPort
```
