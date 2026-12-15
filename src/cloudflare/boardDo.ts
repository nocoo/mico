import { DurableObject } from 'cloudflare:workers'
import { createR2BlobStore } from '../server/blob-r2.ts'
import { errorResponse, errorToResponse, handleCoreBoardRequest } from '../server/coreRouter.ts'
import type { RealtimeSocket, RoomScheduler } from '../server/realtime.ts'
import { createDoSqliteSql } from '../server/sql-do.ts'
import {
	CoreBoardStore,
	DEMO_TENANT,
	OperationError,
	type TenantStore,
} from '../server/store-core.ts'
import {
	extractWhiteboardToken,
	type Membership,
	Whiteboards,
	type WhiteboardsSnapshot,
} from '../server/whiteboards.ts'
import { type CloudflareEnv, isAllowedCfOrigin, runtimeConfigFromEnv } from './runtimeEnv.ts'

const META_TABLE_SQL =
	'CREATE TABLE IF NOT EXISTS _mico_do_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
const KEY_WHITEBOARDS = 'whiteboards_snapshot'
const KEY_ALARM = 'auto_approve_alarm'

interface SocketEntry {
	readonly wrapped: RealtimeSocket
	readonly token?: string
}

interface WsAttachment {
	readonly token?: string | null
}

function wrapCfWebSocket(ws: CfWebSocket): RealtimeSocket {
	return {
		get isOpen() {
			return ws.readyState === 1
		},
		send(payload) {
			ws.send(payload)
		},
		close(code, reason) {
			if (code !== undefined) ws.close(code, reason)
			else ws.close()
		},
		terminate() {
			try {
				ws.close(1011, 'Terminated')
			} catch {
				// Socket already closed.
			}
		},
	}
}

/**
 * Single-tenant Durable Object backed by Cloudflare's SQLite storage engine and R2.
 * Uses WebSocket Hibernation + DO Alarms with zero background intervals so idle time
 * incurs zero compute billing.
 */
export class BoardDurableObject extends DurableObject<CloudflareEnv> {
	private readonly boards: CoreBoardStore
	private readonly whiteboards: Whiteboards
	private readonly sockets = new Map<CfWebSocket, SocketEntry>()

	constructor(ctx: CfDurableObjectState, env: CloudflareEnv) {
		super(ctx, env)
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))

		this.boards = new CoreBoardStore({
			sql: createDoSqliteSql(ctx.storage),
			blobs: createR2BlobStore(env.IMAGES),
			ownsSql: false,
		})

		const alarmScheduler: RoomScheduler = {
			schedule: (roomId, delayMs) => {
				const fireAt = Date.now() + delayMs
				this.upsertMeta(KEY_ALARM, JSON.stringify({ roomId, fireAt }))
				ctx.waitUntil(this.syncAlarm())
			},
			cancel: () => {
				this.deleteMeta(KEY_ALARM)
				ctx.waitUntil(this.syncAlarm())
			},
		}

		this.whiteboards = new Whiteboards({
			scheduler: alarmScheduler,
			heartbeatIntervalMs: 0,
			onStateChange: () => this.persistWhiteboards(),
		})

		ctx.storage.sql.exec(META_TABLE_SQL).toArray()
		const attachedByToken = new Map<string, RealtimeSocket>()
		for (const ws of ctx.getWebSockets()) {
			const attachment = ws.deserializeAttachment() as WsAttachment | null | undefined
			const token = typeof attachment?.token === 'string' ? attachment.token : undefined
			const wrapped = wrapCfWebSocket(ws)
			this.sockets.set(ws, { wrapped, token })
			if (token) attachedByToken.set(token, wrapped)
		}
		const rawSnapshot = this.readMeta(KEY_WHITEBOARDS)
		if (rawSnapshot) {
			try {
				const snapshot = JSON.parse(rawSnapshot) as WhiteboardsSnapshot
				this.whiteboards.restoreState(snapshot, attachedByToken)
			} catch {
				// Corrupt transient presence metadata should never block board recovery.
			}
		}
	}

	private readMeta(key: string): string | undefined {
		const row = this.ctx.storage.sql
			.exec<{ value: string }>('SELECT value FROM _mico_do_meta WHERE key = ?', key)
			.toArray()[0]
		return row?.value
	}

	private upsertMeta(key: string, value: string): void {
		this.ctx.storage.sql
			.exec(
				'INSERT INTO _mico_do_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
				key,
				value,
			)
			.toArray()
	}

	private deleteMeta(key: string): void {
		this.ctx.storage.sql.exec('DELETE FROM _mico_do_meta WHERE key = ?', key).toArray()
	}

	private persistWhiteboards(): void {
		this.upsertMeta(KEY_WHITEBOARDS, JSON.stringify(this.whiteboards.snapshotState()))
	}

	private scopedStore(membership: Membership | undefined, authMode: string): TenantStore {
		const tenantStore = this.boards.forTenant(DEMO_TENANT)
		return authMode === 'demo'
			? tenantStore.forDemoParticipant(() => this.whiteboards.demoActor(membership))
			: tenantStore
	}

	private broadcast(event: unknown): void {
		const liveSockets = this.ctx.getWebSockets()
		if (liveSockets.length === 0) return
		const payload = JSON.stringify(event)
		for (const ws of liveSockets) {
			if (ws.readyState !== 1) continue
			try {
				ws.send(payload)
			} catch {
				// Ignore concurrently closing sockets; webSocketClose cleans up state.
			}
		}
	}

	private resolveMemberForSocket(ws: CfWebSocket): {
		entry: SocketEntry
		member: Membership | undefined
	} {
		let entry = this.sockets.get(ws)
		if (!entry) {
			const attachment = ws.deserializeAttachment() as WsAttachment | null | undefined
			const token = typeof attachment?.token === 'string' ? attachment.token : undefined
			entry = { wrapped: wrapCfWebSocket(ws), token }
			this.sockets.set(ws, entry)
		}
		let member: Membership | undefined
		if (entry.token) {
			try {
				member = this.whiteboards.resolve(entry.token, DEMO_TENANT.tenantId)
			} catch {
				member = undefined
			}
		}
		return { entry, member }
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url)
		const runtimeConfig = runtimeConfigFromEnv(this.env)
		const origin = request.headers.get('origin')
		const corsOrigin = isAllowedCfOrigin(origin, url, runtimeConfig)
			? (origin ?? undefined)
			: undefined

		if (url.pathname === '/api/events') {
			if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
				return errorResponse(426, 'UPGRADE_REQUIRED', 'Expected WebSocket upgrade', corsOrigin)
			}
			let membership: Membership | undefined
			try {
				membership = this.whiteboards.resolve(
					extractWhiteboardToken(request.headers.get('x-mico-whiteboard'), url),
					DEMO_TENANT.tenantId,
				)
			} catch (error) {
				if (error instanceof OperationError) {
					return errorResponse(403, error.code, error.message, corsOrigin)
				}
				return errorResponse(403, 'FORBIDDEN', 'Forbidden', corsOrigin)
			}

			const pair = new WebSocketPair()
			const client = pair[0]
			const server = pair[1]
			const wrapped = wrapCfWebSocket(server)
			this.ctx.acceptWebSocket(server)
			server.serializeAttachment({ token: membership?.token ?? null } satisfies WsAttachment)
			this.sockets.set(server, { wrapped, token: membership?.token })
			if (membership) {
				this.whiteboards.attach(membership, wrapped)
			}
			try {
				const state = await this.scopedStore(membership, runtimeConfig.auth.mode).getState()
				wrapped.send(JSON.stringify({ type: 'snapshot', ...state }))
			} catch (error) {
				console.error(error)
				wrapped.close(1011, 'Could not read the board')
			}
			return new Response(null, { status: 101, webSocket: client })
		}

		let membership: Membership | undefined
		try {
			membership = this.whiteboards.resolve(
				extractWhiteboardToken(request.headers.get('x-mico-whiteboard'), url),
				DEMO_TENANT.tenantId,
			)
		} catch (error) {
			return errorToResponse(error, corsOrigin)
		}

		const response = await handleCoreBoardRequest(request, {
			runtimeConfig,
			store: this.scopedStore(membership, runtimeConfig.auth.mode),
			whiteboards: this.whiteboards,
			membership,
			tenantId: DEMO_TENANT.tenantId,
			broadcast: (event) => this.broadcast(event),
			corsOrigin,
			imageCorsOrigin: corsOrigin,
			includePreviews: url.searchParams.get('previews') !== '0',
		})
		if (request.method === 'POST' && url.pathname === '/api/images' && response?.status === 200) {
			this.ctx.waitUntil(this.syncAlarm())
		}
		return response ?? errorResponse(404, 'NOT_FOUND', 'Endpoint not found', corsOrigin)
	}

	webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer): void {
		const { entry, member } = this.resolveMemberForSocket(ws)
		if (!member) return
		const text = typeof message === 'string' ? message : new TextDecoder().decode(message)
		this.whiteboards.handleMessage(member, text, entry.wrapped)
	}

	webSocketClose(ws: CfWebSocket): void {
		const { entry, member } = this.resolveMemberForSocket(ws)
		this.sockets.delete(ws)
		if (member) {
			this.whiteboards.handleClose(member, entry.wrapped)
		}
	}

	webSocketError(ws: CfWebSocket): void {
		const { entry, member } = this.resolveMemberForSocket(ws)
		this.sockets.delete(ws)
		if (member) {
			this.whiteboards.handleClose(member, entry.wrapped)
		}
	}

	private readAutoApproveAlarm(): { roomId: string; fireAt: number } | undefined {
		const raw = this.readMeta(KEY_ALARM)
		if (!raw) return undefined
		try {
			const parsed = JSON.parse(raw) as { roomId?: unknown; fireAt?: unknown }
			if (typeof parsed.roomId === 'string' && typeof parsed.fireAt === 'number') {
				return { roomId: parsed.roomId, fireAt: parsed.fireAt }
			}
		} catch {
			// Ignore malformed alarm state.
		}
		this.deleteMeta(KEY_ALARM)
		return undefined
	}

	private async syncAlarm(): Promise<void> {
		const autoApprove = this.readAutoApproveAlarm()
		const imageExpiry = await this.boards.forTenant(DEMO_TENANT).nextUnattachedImageExpiry()
		const candidates = [autoApprove?.fireAt, imageExpiry].filter(
			(value): value is number => typeof value === 'number' && Number.isFinite(value),
		)
		if (candidates.length === 0) {
			await this.ctx.storage.deleteAlarm()
			return
		}
		await this.ctx.storage.setAlarm(Math.max(Date.now(), Math.min(...candidates)))
	}

	async alarm(): Promise<void> {
		const autoApprove = this.readAutoApproveAlarm()
		if (autoApprove && autoApprove.fireAt <= Date.now()) {
			this.deleteMeta(KEY_ALARM)
			this.whiteboards.handleAutoApproveTimeout(autoApprove.roomId)
		}
		await this.boards.forTenant(DEMO_TENANT).pruneExpiredImages()
		await this.syncAlarm()
	}
}
