import { readFileSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TokenCredential } from '@azure/identity'
import type { LanguageModel } from 'ai'
import type { JWTVerifyGetKey } from 'jose'
import serveStatic from 'serve-static'
import WebSocket, { WebSocketServer } from 'ws'
import manifest from '../../package.json' with { type: 'json' }
import { ALLOWED_ORIGINS, DAEMON_PORT } from '../shared/config.ts'
import { loadRuntimeConfig, publicRuntimeContract, type RuntimeConfig } from '../shared/runtime.ts'
import {
	createMagpieModel,
	fetchAiModels,
	isPostSessionSummaryRequest,
	parseAiChatRequest,
	streamAiChat,
} from './ai.ts'
import { type ChatSettings, loadAiConfig, loadRuntimeEnv } from './aiConfig.ts'
import { AI_SETTINGS_PATH, AiSettingsStore } from './aiSettings.ts'
import { AuthManager } from './auth.ts'
import {
	handleCoreBoardRequest,
	isCoreBoardPath,
	isRecord,
	knownApiPath,
	MAX_IMAGE_BYTES,
	MAX_JSON_BYTES,
	MAX_RESTORE_BYTES,
} from './coreRouter.ts'
import { ImageGenerationService, type ImageGenerator } from './imageGeneration.ts'
import { extractClientIp, isIpAllowed, parseCidrList } from './ipAllowlist.ts'
import {
	createMaiProxy,
	MAI_CONFIG_PATH,
	MAI_LOCAL_PATH,
	type MaiProxyOptions,
} from './maiProxy.ts'
import { createManagedIdentityAuth } from './managedIdentity.ts'
import { createMossSession, executeMossTool } from './mossApi.ts'
import { createMossProxy, MOSS_LOCAL_PATH, type MossRealtimeProxyOptions } from './mossProxy.ts'
import type { RealtimeSocket } from './realtime.ts'
import { parseRequestTarget } from './requestTarget.ts'
import { createBoardStoreFromEnv } from './storage.ts'
import { type BoardStore, LOCAL_TENANT, OperationError, type TenantStore } from './store.ts'
import { tenantScopeFor } from './tenant.ts'
import { extractWhiteboardToken, Whiteboards } from './whiteboards.ts'

function wrapNodeWebSocket(ws: WebSocket): RealtimeSocket {
	return {
		get isOpen() {
			return ws.readyState === WebSocket.OPEN
		},
		send(payload) {
			ws.send(payload)
		},
		close(code, reason) {
			ws.close(code, reason)
		},
		terminate() {
			ws.terminate()
		},
		ping() {
			ws.ping()
		},
	}
}

function parsePort(env: NodeJS.ProcessEnv): number {
	const raw = env.MICO_PORT
	if (!raw) return DAEMON_PORT
	const port = Number(raw)
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error('MICO_PORT must be an integer from 1 to 65535')
	}
	return port
}

const MAX_AUTH_JSON_BYTES = 64 * 1024
const LIVE_TIMEOUT_MS = 2_000

async function withDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
	const remaining = deadline - Date.now()
	if (remaining <= 0) throw new Error('live_timeout')
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error('live_timeout')), remaining)
			}),
		])
	} finally {
		if (timer !== undefined) clearTimeout(timer)
	}
}

function readRaw(
	req: IncomingMessage,
	maxBytes = MAX_IMAGE_BYTES,
	maxLabel = '10 MB',
): Promise<Buffer> {
	return new Promise((resolveBody, reject) => {
		const chunks: Buffer[] = []
		let size = 0
		let tooLarge = false
		req.on('data', (chunk: Buffer) => {
			if (tooLarge) return
			size += chunk.length
			if (size > maxBytes) {
				tooLarge = true
				reject(new OperationError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxLabel}`))
				return
			}
			chunks.push(chunk)
		})
		req.on('end', () => {
			if (!tooLarge) resolveBody(Buffer.concat(chunks))
		})
		req.on('aborted', () => reject(new OperationError(400, 'REQUEST_ABORTED', 'Request aborted')))
		req.on('error', (error) => reject(error))
	})
}

async function readJsonBody(bytes: Buffer): Promise<unknown> {
	try {
		const text = bytes.toString('utf8')
		return text.length === 0 ? undefined : JSON.parse(text)
	} catch {
		throw new OperationError(400, 'INVALID_JSON', 'Request body is not valid JSON')
	}
}

async function readJson(req: IncomingMessage, allowRestore = false): Promise<unknown> {
	const bytes = await readRaw(
		req,
		allowRestore ? MAX_RESTORE_BYTES : MAX_JSON_BYTES,
		allowRestore ? '64 MB' : '1 MB',
	)
	const body = await readJsonBody(bytes)
	const restore =
		allowRestore &&
		isRecord(body) &&
		Number.isInteger(body.expectedRevision) &&
		Array.isArray(body.operations) &&
		body.operations.some(
			(operation: unknown) => isRecord(operation) && operation.type === 'restore',
		) &&
		body.operations.every(
			(operation: unknown) =>
				isRecord(operation) && (operation.type === 'restore' || operation.type === 'delete'),
		)
	if (bytes.length > MAX_JSON_BYTES && !restore) {
		throw new OperationError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 1 MB')
	}
	return body
}

async function readAuthJson(req: IncomingMessage): Promise<unknown> {
	return readJsonBody(await readRaw(req, MAX_AUTH_JSON_BYTES, '64 KB'))
}

function headersFromNode(reqHeaders: IncomingMessage['headers']): Headers {
	const headers = new Headers()
	for (const [key, value] of Object.entries(reqHeaders)) {
		if (value === undefined) continue
		if (Array.isArray(value)) {
			for (const entry of value) headers.append(key, entry)
		} else {
			headers.set(key, value)
		}
	}
	return headers
}

function nodeRequestToWebRequest(req: IncomingMessage, requestUrl: URL): Request {
	const method = req.method ?? 'GET'
	const headers = headersFromNode(req.headers)
	if (method === 'GET' || method === 'HEAD') {
		return new Request(requestUrl, { method, headers })
	}
	let finished = false
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			req.on('data', (chunk: Buffer) => {
				if (finished) return
				controller.enqueue(new Uint8Array(chunk))
			})
			req.on('end', () => {
				if (finished) return
				finished = true
				controller.close()
			})
			req.on('aborted', () => {
				if (finished) return
				finished = true
				controller.error(new OperationError(400, 'REQUEST_ABORTED', 'Request aborted'))
			})
			req.on('error', (error) => {
				if (finished) return
				finished = true
				controller.error(error)
			})
		},
		cancel() {
			finished = true
			req.resume()
		},
	})
	return new Request(requestUrl, {
		method,
		headers,
		body,
		duplex: 'half',
	} as RequestInit)
}

async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
	response.headers.forEach((value, key) => {
		res.setHeader(key, value)
	})
	res.writeHead(response.status)
	if (response.status === 204 || !response.body) {
		res.end()
		return
	}
	res.end(new Uint8Array(await response.arrayBuffer()))
}

function sendJson(res: ServerResponse, status: number, body: unknown, origin?: string): void {
	if (origin && ALLOWED_ORIGINS.has(origin)) {
		res.setHeader('Access-Control-Allow-Origin', origin)
		res.setHeader('Vary', 'Origin')
	}
	res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
	res.end(JSON.stringify(body))
}

function sendError(
	res: ServerResponse,
	status: number,
	code: string,
	message: string,
	origin?: string,
): void {
	sendJson(res, status, { error: code, message }, origin)
}

export interface Daemon {
	server: ReturnType<typeof createServer>
	runtimeConfig: RuntimeConfig
	boards: BoardStore
	store: TenantStore
	aiSettings: AiSettingsStore
	imageGeneration: ImageGenerationService
	wss: WebSocketServer
	close(): Promise<void>
}

export function createDaemon(
	options: {
		port?: number
		dbPath?: string
		aiModel?: LanguageModel
		settingsPath?: string
		env?: NodeJS.ProcessEnv
		createAiModel?: (settings: ChatSettings) => LanguageModel
		imageGenerator?: ImageGenerator
		staticDir?: string
		authJwksResolver?: JWTVerifyGetKey
		createMaiUpstream?: MaiProxyOptions['createUpstream']
		createMossUpstream?: MossRealtimeProxyOptions['createUpstream']
		managedIdentityCredential?: TokenCredential
	} = {},
): Daemon {
	const env = options.env ?? process.env
	const runtimeConfig = loadRuntimeConfig(env)
	const aiIpRanges = parseCidrList(runtimeConfig.aiIpAllowlist.join(','))
	const isAiIpAllowed = (req: IncomingMessage): boolean =>
		isIpAllowed(extractClientIp(req), aiIpRanges)
	const logAiIpCheck = (req: IncomingMessage, route: string, allowed: boolean): void => {
		if (aiIpRanges.length === 0) return
		console.info(
			JSON.stringify({
				event: 'ai_ip_check',
				route,
				allowed,
				clientIp: extractClientIp(req) ?? null,
				xEnvoyExternalAddress: req.headers['x-envoy-external-address'] ?? null,
				xForwardedFor: req.headers['x-forwarded-for'] ?? null,
				remoteAddress: req.socket?.remoteAddress ?? null,
			}),
		)
	}
	const port = options.port ?? parsePort(env)
	const config = loadAiConfig(env)
	const explicitSummaryReasoning = Boolean(env.MAGPIE_SUMMARY_REASONING?.trim())
	const managedIdentityAuth =
		runtimeConfig.aiEnabled && config.authMode === 'managed-identity'
			? createManagedIdentityAuth(config.azureClientId as string, options.managedIdentityCredential)
			: undefined
	if (options.staticDir && !statSync(resolve(options.staticDir, 'index.html')).isFile()) {
		throw new Error('MICO_STATIC_DIR must contain a built index.html')
	}
	const assets = options.staticDir
		? serveStatic(options.staticDir, {
				etag: true,
				maxAge: 0,
				setHeaders: (res) => {
					res.setHeader('X-Content-Type-Options', 'nosniff')
					if (runtimeConfig.auth.mode === 'entra')
						res.setHeader('Cache-Control', 'private, no-store')
				},
			})
		: undefined
	const mai = runtimeConfig.aiEnabled
		? createMaiProxy({
				...config.mai,
				allowedOrigin: runtimeConfig.publicOrigin,
				isUpgradeAllowed: isVoiceUpgradeAllowed,
				createUpstream: options.createMaiUpstream,
				onConnection: (req, client) => attachVoiceSession(req, client),
			})
		: undefined
	const moss =
		runtimeConfig.aiEnabled && runtimeConfig.mossEnabled
			? createMossProxy({
					enabled: true,
					...config.moss,
					allowedOrigin: runtimeConfig.publicOrigin,
					isUpgradeAllowed: isVoiceUpgradeAllowed,
					createUpstream: options.createMossUpstream,
					onConnection: (req, client) => attachVoiceSession(req, client),
				})
			: undefined
	const boards = createBoardStoreFromEnv(env, {
		dbPath: options.dbPath,
		managedIdentityCredential: options.managedIdentityCredential,
	})
	const store = boards.forTenant(LOCAL_TENANT)
	const settingsPath = options.settingsPath
	const aiSettings = new AiSettingsStore({
		path: settingsPath ?? AI_SETTINGS_PATH,
		config,
		persist: settingsPath !== undefined || options.aiModel === undefined,
		aiEnabled: runtimeConfig.aiEnabled,
	})
	const aiModel = options.aiModel
	const modelFactory =
		options.createAiModel ??
		((settings: ChatSettings) => createMagpieModel(settings, managedIdentityAuth?.chatBearer))
	const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 })
	const auth = new AuthManager(runtimeConfig, options.authJwksResolver)
	const whiteboards = new Whiteboards()
	const meetingIdFromRequest = (req: IncomingMessage, requestUrl: URL): string | undefined => {
		const fromQuery = requestUrl.searchParams.get('meetingid')?.trim()
		if (fromQuery) return fromQuery.slice(0, 256)
		const header = req.headers['x-mico-meeting']
		if (typeof header === 'string') {
			const trimmed = header.trim()
			if (trimmed) return trimmed.slice(0, 256)
		}
		return undefined
	}

	function attachVoiceSession(req: IncomingMessage, client: WebSocket) {
		auth.attachSocket(req, client)
		try {
			const targetUrl = parseRequestTarget(req.url).url
			const member = whiteboards.resolve(
				extractWhiteboardToken(req.headers['x-mico-whiteboard'], targetUrl),
				tenantScopeFor(
					runtimeConfig.auth.mode === 'entra' ? auth.getSession(req) : undefined,
					runtimeConfig.auth.mode,
					meetingIdFromRequest(req, targetUrl),
				).tenantId,
			)
			if (member) {
				const wrapped = wrapNodeWebSocket(client)
				whiteboards.attachVoice(member, wrapped)
				client.once('close', () => whiteboards.detachVoice(member, wrapped))
			}
		} catch {
			client.close(1008, 'Whiteboard session expired')
		}
	}

	const socketTenant = new WeakMap<WebSocket, string>()
	const tenantSockets = new Map<string, Set<WebSocket>>()

	const trackTenantSocket = (client: WebSocket, tenantId: string): void => {
		socketTenant.set(client, tenantId)
		let group = tenantSockets.get(tenantId)
		if (!group) {
			group = new Set()
			tenantSockets.set(tenantId, group)
		}
		group.add(client)
		client.once('close', () => {
			group.delete(client)
			if (group.size === 0) tenantSockets.delete(tenantId)
		})
	}

	const broadcast = (event: unknown, tenantId: string): void => {
		const group = tenantSockets.get(tenantId)
		if (!group || group.size === 0) return
		const payload = JSON.stringify(event)
		for (const client of group) {
			if (client.readyState !== WebSocket.OPEN) continue
			client.send(payload)
		}
	}
	const imageGenerators = new Map<string, ImageGenerationService>()
	const imageGenerationFor = (tenantId: string): ImageGenerationService => {
		const existing = imageGenerators.get(tenantId)
		if (existing) return existing
		const created = new ImageGenerationService(
			boards.forTenant({ tenantId }),
			(event) => broadcast(event, tenantId),
			{
				generator: options.imageGenerator,
				config: config.image,
				env,
			},
		)
		imageGenerators.set(tenantId, created)
		return created
	}
	const imageGeneration = imageGenerationFor(LOCAL_TENANT.tenantId)
	const imageCleanupTimer = setInterval(() => {
		void boards.pruneExpiredImages().catch(() => undefined)
	}, 60_000)
	imageCleanupTimer.unref()

	function isAllowedHost(host: string | undefined, pathname: string): boolean {
		if (runtimeConfig.publicOrigin) {
			const publicUrl = new URL(runtimeConfig.publicOrigin)
			if (host?.toLowerCase() === publicUrl.host.toLowerCase()) return true
			if (pathname === '/api/live' && host) {
				const address = server.address()
				const listeningPort = address && typeof address !== 'string' ? address.port : port
				if (host === `127.0.0.1:${listeningPort}` || host === `localhost:${listeningPort}`)
					return true
			}
			return false
		}
		const address = server.address()
		const listeningPort = address && typeof address !== 'string' ? address.port : port
		return host === `127.0.0.1:${listeningPort}` || host === `localhost:${listeningPort}`
	}

	function isAllowedOrigin(origin: string | undefined): boolean {
		if (runtimeConfig.publicOrigin) return origin === runtimeConfig.publicOrigin
		return origin !== undefined && ALLOWED_ORIGINS.has(origin)
	}

	function isVoiceUpgradeAllowed(req: IncomingMessage): boolean {
		return (
			isAllowedHost(req.headers.host, parseRequestTarget(req.url).pathname) &&
			isAllowedOrigin(req.headers.origin)
		)
	}

	function canonicalRequestOrigin(req: IncomingMessage): string | undefined {
		return typeof req.headers.origin === 'string' ? req.headers.origin : undefined
	}

	function sendAiDisabled(res: ServerResponse, origin?: string): void {
		sendError(res, 503, 'AI_DISABLED', 'AI features are disabled', origin)
	}

	function sendAiForbidden(res: ServerResponse, origin?: string): void {
		sendError(res, 403, 'AI_FORBIDDEN', 'AI features are not enabled for this client IP', origin)
	}

	function ensureAiAllowed(req: IncomingMessage, res: ServerResponse, origin?: string): boolean {
		if (!runtimeConfig.aiEnabled) {
			sendAiDisabled(res, origin)
			return false
		}
		const allowed = isAiIpAllowed(req)
		if (!allowed) {
			logAiIpCheck(req, req.url ?? 'unknown', false)
			sendAiForbidden(res, origin)
			return false
		}
		return true
	}

	const replyError = (res: ServerResponse, error: unknown, origin?: string): void => {
		if (error instanceof OperationError) {
			sendError(res, error.status, error.code, error.message, origin)
			return
		}
		console.error(error)
		sendError(res, 500, 'INTERNAL_ERROR', 'Internal server error', origin)
	}

	const server = createServer(async (req, res) => {
		if (runtimeConfig.auth.mode === 'entra') res.setHeader('Cache-Control', 'private, no-store')
		let pathname: string
		let requestUrl: URL
		try {
			const target = parseRequestTarget(req.url)
			requestUrl = target.url
			pathname = target.pathname
		} catch {
			sendError(res, 400, 'INVALID_REQUEST', 'Invalid request URL')
			return
		}

		if (!isAllowedHost(req.headers.host, pathname)) {
			sendError(res, 403, 'FORBIDDEN_HOST', 'Host is not allowed')
			return
		}

		const origin = canonicalRequestOrigin(req)
		if (origin && !isAllowedOrigin(origin)) {
			sendError(res, 403, 'FORBIDDEN_ORIGIN', 'Origin is not allowed', origin)
			return
		}
		const includePreviews = requestUrl.searchParams.get('previews') !== '0'

		const segments = pathname.split('/').filter(Boolean)
		const isPath = (...parts: string[]) =>
			segments.length === parts.length && parts.every((part, index) => segments[index] === part)

		if (req.method === 'OPTIONS') {
			if (!knownApiPath(pathname)) {
				sendError(res, 404, 'NOT_FOUND', 'Endpoint not found', origin)
				return
			}
			if (origin && isAllowedOrigin(origin)) {
				res.setHeader('Access-Control-Allow-Origin', origin)
				res.setHeader(
					'Access-Control-Allow-Headers',
					'Content-Type, X-Mico-Whiteboard, X-Mico-Meeting',
				)
				res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
				res.setHeader('Vary', 'Origin')
			}
			res.writeHead(204)
			res.end()
			return
		}

		try {
			if (isPath('api', 'runtime')) {
				res.setHeader('Cache-Control', 'no-store')
				if (req.method !== 'GET') {
					res.setHeader('Allow', 'GET, OPTIONS')
					sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', origin)
					return
				}
				const contract = publicRuntimeContract(runtimeConfig)
				const allowed = isAiIpAllowed(req)
				logAiIpCheck(req, '/api/runtime', allowed)
				if (!allowed) {
					sendJson(
						res,
						200,
						{
							...contract,
							aiEnabled: false,
							aiSettingsVisible: false,
							mossEnabled: false,
						},
						origin,
					)
					return
				}
				sendJson(res, 200, contract, origin)
				return
			}

			if (isPath('api', 'auth', 'session')) {
				res.setHeader('Cache-Control', 'no-store')
				if (req.method === 'GET') {
					if (runtimeConfig.auth.mode === 'entra') {
						const session = auth.getSession(req)
						if (!session) {
							sendError(res, 401, 'UNAUTHENTICATED', 'Authentication required', origin)
							return
						}
						sendJson(
							res,
							200,
							{ user: { name: session.name, expiresAt: session.expiresAt } },
							origin,
						)
						return
					}
					sendJson(res, 200, { user: null }, origin)
					return
				}
				if (req.method !== 'POST') {
					res.setHeader('Allow', 'GET, POST, OPTIONS')
					sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', origin)
					return
				}
				if (runtimeConfig.auth.mode !== 'entra') {
					res.writeHead(204)
					res.end()
					return
				}
				if (!origin || !isAllowedOrigin(origin)) {
					sendError(
						res,
						403,
						'FORBIDDEN_ORIGIN',
						'Origin is required and must match the public origin',
						origin,
					)
					return
				}
				const contentType =
					typeof req.headers['content-type'] === 'string'
						? req.headers['content-type'].split(';', 1)[0].trim().toLowerCase()
						: ''
				if (contentType !== 'application/json') {
					sendError(
						res,
						415,
						'UNSUPPORTED_MEDIA_TYPE',
						'Content-Type must be application/json',
						origin,
					)
					return
				}
				const body = await readAuthJson(req)
				if (
					!isRecord(body) ||
					Object.keys(body).length !== 1 ||
					typeof body.id_token !== 'string'
				) {
					throw new OperationError(400, 'INVALID_REQUEST', 'id_token must be a string')
				}
				const user = await auth.verifyIdToken(body.id_token)
				const token = auth.issueSession(user)
				auth.setSessionCookie(res, token, user.expiresAt)
				res.writeHead(204)
				res.end()
				return
			}

			if (isPath('api', 'auth', 'logout')) {
				res.setHeader('Cache-Control', 'no-store')
				if (req.method !== 'POST') {
					res.setHeader('Allow', 'POST, OPTIONS')
					sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', origin)
					return
				}
				if (
					(runtimeConfig.auth.mode === 'entra' || runtimeConfig.publicOrigin) &&
					(!origin || !isAllowedOrigin(origin))
				) {
					sendError(
						res,
						403,
						'FORBIDDEN_ORIGIN',
						'Origin is required and must match the public origin',
						origin,
					)
					return
				}
				auth.revokeRequest(req)
				auth.clearSessionCookie(res)
				res.writeHead(204)
				res.end()
				return
			}

			if (
				(runtimeConfig.auth.mode === 'entra' || runtimeConfig.publicOrigin) &&
				(req.method === 'POST' ||
					req.method === 'PUT' ||
					req.method === 'PATCH' ||
					req.method === 'DELETE') &&
				(!origin || !isAllowedOrigin(origin))
			) {
				sendError(
					res,
					403,
					'FORBIDDEN_ORIGIN',
					'Origin is required and must match the canonical origin',
					origin,
				)
				return
			}

			const session = runtimeConfig.auth.mode === 'entra' ? auth.getSession(req) : undefined
			if (
				runtimeConfig.auth.mode === 'entra' &&
				pathname !== '/api/live' &&
				!session &&
				(pathname.startsWith('/api/') || pathname.startsWith('/mai/') || pathname === '/moss')
			) {
				sendError(res, 401, 'UNAUTHENTICATED', 'Authentication required', origin)
				return
			}

			const owner = tenantScopeFor(
				session,
				runtimeConfig.auth.mode,
				meetingIdFromRequest(req, requestUrl),
			).tenantId
			const membership = whiteboards.resolve(
				extractWhiteboardToken(req.headers['x-mico-whiteboard'], requestUrl),
				owner,
			)
			const tenantId = owner
			const tenantStore = boards.forTenant({ tenantId })
			const store =
				runtimeConfig.auth.mode === 'demo'
					? tenantStore.forDemoParticipant(() => whiteboards.demoActor(membership))
					: tenantStore
			const send = (event: unknown): void => broadcast(event, tenantId)
			const readCanvasRequest = (allowRestore = false) => readJson(req, allowRestore)
			let tenantImages: ImageGenerationService | undefined
			const images = (): ImageGenerationService => {
				tenantImages ??= imageGenerationFor(tenantId)
				return tenantImages
			}
			if (isCoreBoardPath(pathname)) {
				const corsOrigin = origin && ALLOWED_ORIGINS.has(origin) ? origin : undefined
				const imageCorsOrigin = origin && isAllowedOrigin(origin) ? origin : undefined
				const coreResponse = await handleCoreBoardRequest(
					nodeRequestToWebRequest(req, requestUrl),
					{
						runtimeConfig,
						store,
						whiteboards,
						membership,
						tenantId,
						broadcast: send,
						corsOrigin,
						imageCorsOrigin,
						includePreviews,
					},
				)
				if (coreResponse) {
					await writeWebResponse(res, coreResponse)
					return
				}
			}

			if (
				runtimeConfig.auth.mode === 'entra' &&
				req.method === 'GET' &&
				(pathname === '/login' || pathname === '/auth/callback')
			) {
				if (assets) {
					res.writeHead(200, {
						'Content-Type': 'text/html; charset=utf-8',
						'Cache-Control': 'no-store',
					})
					res.end(readFileSync(resolve(options.staticDir as string, 'index.html')))
					return
				}
				sendError(res, 404, 'NOT_FOUND', 'Built index.html is not configured', origin)
				return
			}

			const publicAsset =
				pathname.startsWith('/assets/') || pathname === '/favicon.ico' || pathname === '/logo.png'
			if (
				runtimeConfig.auth.mode === 'entra' &&
				assets &&
				(req.method === 'GET' || req.method === 'HEAD') &&
				!pathname.startsWith('/api/') &&
				!publicAsset
			) {
				if (!auth.getSession(req)) {
					const sharedLink =
						requestUrl.searchParams.has('whiteboardid') ||
						requestUrl.searchParams.has('whiteboards')
					res.writeHead(302, {
						Location: `/login${sharedLink ? requestUrl.search : ''}`,
						'Cache-Control': 'no-store',
					})
					res.end()
					return
				}
			}

			if (pathname === MAI_CONFIG_PATH && (!runtimeConfig.aiEnabled || !isAiIpAllowed(req))) {
				if (req.method !== 'GET') {
					res.setHeader('Allow', 'GET')
					sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', origin)
					return
				}
				if (!runtimeConfig.aiEnabled) sendAiDisabled(res, origin)
				else sendAiForbidden(res, origin)
				return
			}
			if (runtimeConfig.aiEnabled && assets && pathname === MAI_CONFIG_PATH) {
				if (req.method !== 'GET') {
					res.setHeader('Allow', 'GET')
					sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', origin)
					return
				}
				sendJson(
					res,
					200,
					{
						configured: Boolean(config.mai.baseUrl && config.mai.apiKey),
						deployment: config.mai.deployment,
						localPath: MAI_LOCAL_PATH,
					},
					origin,
				)
				return
			}
			if (assets && (req.method === 'GET' || req.method === 'HEAD') && segments[0] !== 'api') {
				assets(req, res, (error) => {
					if (res.headersSent) {
						res.destroy()
						return
					}
					res.removeHeader('Content-Length')
					const status = error?.statusCode ?? 404
					sendError(res, status, 'STATIC_FILE_ERROR', 'Could not serve file', origin)
				})
				return
			}

			if (isPath('api', 'live')) {
				if (req.method !== 'GET') {
					res.setHeader('Allow', 'GET, OPTIONS')
					sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', origin)
					return
				}
				res.setHeader('Cache-Control', 'no-store')
				res.setHeader('X-Content-Type-Options', 'nosniff')
				res.setHeader('X-Robots-Tag', 'noindex')
				try {
					await withDeadline(boards.waitUntilReady(), Date.now() + LIVE_TIMEOUT_MS)
				} catch (err) {
					console.error(
						'live_check_storage_failed',
						err instanceof Error ? err.message : String(err),
					)
					sendJson(res, 503, { status: 'down', version: manifest.version }, origin)
					return
				}
				sendJson(res, 200, { status: 'ok', version: manifest.version }, origin)
				return
			}

			if (isPath('api', 'moss', 'session')) {
				if (!ensureAiAllowed(req, res, origin)) return
				if (!runtimeConfig.mossEnabled) {
					sendError(res, 503, 'MOSS_DISABLED', 'MOSS Live is disabled', origin)
					return
				}
				if (req.method !== 'POST') {
					res.setHeader('Allow', 'POST, OPTIONS')
					sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', origin)
					return
				}
				if (runtimeConfig.auth.mode === 'demo' || membership)
					whiteboards.requirePresenter(membership)
				const response = await createMossSession(store, send, await readCanvasRequest(), images())
				sendJson(res, 200, response, origin)
				return
			}

			if (isPath('api', 'moss', 'tool')) {
				if (!ensureAiAllowed(req, res, origin)) return
				if (!runtimeConfig.mossEnabled) {
					sendError(res, 503, 'MOSS_DISABLED', 'MOSS Live is disabled', origin)
					return
				}
				if (req.method !== 'POST') {
					res.setHeader('Allow', 'POST, OPTIONS')
					sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', origin)
					return
				}
				if (runtimeConfig.auth.mode === 'demo' || membership)
					whiteboards.requirePresenter(membership)
				const response = await executeMossTool(store, send, await readCanvasRequest(), images())
				sendJson(res, 200, response, origin)
				return
			}

			if (isPath('api', 'ai', 'settings')) {
				if (runtimeConfig.aiEnabled && !isAiIpAllowed(req)) {
					sendAiForbidden(res, origin)
					return
				}
				if (req.method === 'GET') {
					sendJson(res, 200, aiSettings.getPublic(), origin)
					return
				}
				if (req.method !== 'PUT') {
					res.setHeader('Allow', 'GET, PUT, OPTIONS')
					sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', origin)
					return
				}
				if (runtimeConfig.auth.mode === 'demo' || membership)
					whiteboards.requirePresenter(membership)
				const settings = await aiSettings.update(await readJson(req))
				sendJson(res, 200, settings, origin)
				return
			}

			if (isPath('api', 'ai', 'models')) {
				if (!ensureAiAllowed(req, res, origin)) return
				if (req.method !== 'GET') {
					res.setHeader('Allow', 'GET, OPTIONS')
					sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', origin)
					return
				}
				const models = await fetchAiModels(
					aiSettings.getEffective(),
					5000,
					managedIdentityAuth?.chatBearer,
				)
				sendJson(res, 200, { models }, origin)
				return
			}

			if (isPath('api', 'ai', 'chat')) {
				if (!ensureAiAllowed(req, res, origin)) return
				if (req.method !== 'POST') {
					res.setHeader('Allow', 'POST, OPTIONS')
					sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', origin)
					return
				}
				if (runtimeConfig.auth.mode === 'demo' || membership)
					whiteboards.requirePresenter(membership)
				const request = await parseAiChatRequest(await readCanvasRequest(), {
					hotMin: config.lectureHotMin,
					chunkSize: config.lectureChunkSize,
				})
				const effectiveSettings = aiSettings.getEffective()
				const reasoning = aiSettings.getReasoning()
				const routedSettings =
					isPostSessionSummaryRequest(request) && config.summaryModel
						? { ...effectiveSettings, model: config.summaryModel }
						: effectiveSettings
				const model = aiModel ? aiModel : modelFactory(routedSettings)
				await streamAiChat({
					res,
					store,
					broadcast: send,
					model,
					request,
					origin,
					imageGeneration: images(),
					lectureReasoning: reasoning.lectureReasoning,
					summaryReasoning: explicitSummaryReasoning
						? config.summaryReasoning
						: reasoning.lectureReasoning,
					chatReasoning: reasoning.chatReasoning,
				})
				return
			}
		} catch (error) {
			replyError(res, error, origin)
			return
		}

		if (
			req.method === 'GET' ||
			req.method === 'POST' ||
			req.method === 'PUT' ||
			req.method === 'PATCH' ||
			req.method === 'DELETE'
		) {
			sendError(res, 404, 'NOT_FOUND', 'Endpoint not found', origin)
			return
		}
		res.setHeader('Allow', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
		sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', origin)
	})

	wss.on('connection', (socket: WebSocket, req: IncomingMessage) => {
		socket.on('error', () => socket.terminate())
		const targetUrl = parseRequestTarget(req.url).url
		const member = whiteboards.resolve(
			extractWhiteboardToken(req.headers['x-mico-whiteboard'], targetUrl),
			tenantScopeFor(
				runtimeConfig.auth.mode === 'entra' ? auth.getSession(req) : undefined,
				runtimeConfig.auth.mode,
				meetingIdFromRequest(req, targetUrl),
			).tenantId,
		)
		if (member) {
			const wrapped = wrapNodeWebSocket(socket)
			if (whiteboards.attach(member, wrapped)) {
				socket.on('pong', () => whiteboards.handlePong(member))
				socket.on('close', () => whiteboards.handleClose(member, wrapped))
				socket.on('message', (data) => whiteboards.handleMessage(member, data.toString(), wrapped))
			}
		}
		const socketScope = { tenantId: socketTenant.get(socket) ?? LOCAL_TENANT.tenantId }
		const tenantStore = boards.forTenant(socketScope)
		const snapshotStore =
			runtimeConfig.auth.mode === 'demo'
				? tenantStore.forDemoParticipant(() => whiteboards.demoActor(member))
				: tenantStore
		snapshotStore
			.getState()
			.then((state) => socket.send(JSON.stringify({ type: 'snapshot', ...state })))
			.catch((error: unknown) => {
				console.error(error)
				socket.close(1011, 'Could not read the board')
			})
	})

	server.on('upgrade', (req, socket, head) => {
		let pathname: string
		let sharedVoice: boolean
		try {
			pathname = parseRequestTarget(req.url).pathname
			sharedVoice =
				pathname === '/api/whiteboard-voice/mai/realtime' ||
				pathname === '/api/whiteboard-voice/moss'
			if (sharedVoice) pathname = pathname.slice('/api/whiteboard-voice'.length)
		} catch {
			socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
			socket.destroy()
			return
		}
		if (!isAllowedHost(req.headers.host, pathname)) {
			socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
			socket.destroy()
			return
		}

		const origin = req.headers.origin
		if (
			(runtimeConfig.auth.mode === 'entra' || runtimeConfig.publicOrigin) &&
			(!origin || !isAllowedOrigin(origin))
		) {
			socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
			socket.destroy()
			return
		}
		if (origin && !isAllowedOrigin(origin)) {
			socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
			socket.destroy()
			return
		}

		const session = runtimeConfig.auth.mode === 'entra' ? auth.getSession(req) : undefined
		if (runtimeConfig.auth.mode === 'entra' && !session) {
			socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
			socket.destroy()
			return
		}
		const targetUrl = parseRequestTarget(req.url).url
		const tenantId = tenantScopeFor(
			session,
			runtimeConfig.auth.mode,
			meetingIdFromRequest(req, targetUrl),
		).tenantId
		try {
			const member = whiteboards.resolve(
				extractWhiteboardToken(req.headers['x-mico-whiteboard'], targetUrl),
				tenantId,
			)
			if (sharedVoice && !member)
				throw new OperationError(403, 'WHITEBOARD_SESSION_REQUIRED', 'Join a whiteboard first')
			if (
				runtimeConfig.aiEnabled &&
				isAiIpAllowed(req) &&
				(pathname === MAI_LOCAL_PATH || pathname === MOSS_LOCAL_PATH) &&
				(runtimeConfig.auth.mode === 'demo' || member)
			) {
				whiteboards.requirePresenter(member)
			}
			if (member) req.headers['x-mico-whiteboard'] = member.token
		} catch {
			socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
			socket.destroy()
			return
		}

		if (!runtimeConfig.aiEnabled && (pathname === MAI_LOCAL_PATH || pathname === MOSS_LOCAL_PATH)) {
			socket.write(
				'HTTP/1.1 503 Service Unavailable\r\nX-Mico-Error: AI_DISABLED\r\nConnection: close\r\n\r\n',
			)
			socket.destroy()
			return
		}
		if (
			runtimeConfig.aiEnabled &&
			!isAiIpAllowed(req) &&
			(pathname === MAI_LOCAL_PATH || pathname === MOSS_LOCAL_PATH)
		) {
			socket.write(
				'HTTP/1.1 403 Forbidden\r\nX-Mico-Error: AI_FORBIDDEN\r\nConnection: close\r\n\r\n',
			)
			socket.destroy()
			return
		}
		if (runtimeConfig.aiEnabled && !runtimeConfig.mossEnabled && pathname === MOSS_LOCAL_PATH) {
			socket.write(
				'HTTP/1.1 503 Service Unavailable\r\nX-Mico-Error: MOSS_DISABLED\r\nConnection: close\r\n\r\n',
			)
			socket.destroy()
			return
		}
		if (mai && pathname === MAI_LOCAL_PATH) {
			req.url = pathname
			mai.upgrade(req, socket, head)
			return
		}
		if (moss && pathname === MOSS_LOCAL_PATH) {
			req.url = pathname
			moss.upgrade(req, socket, head)
			return
		}
		if (pathname !== '/api/events') {
			socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
			socket.destroy()
			return
		}

		wss.handleUpgrade(req, socket, head, (client) => {
			trackTenantSocket(client, tenantId)
			if (runtimeConfig.auth.mode === 'entra') auth.attachSocket(req, client)
			wss.emit('connection', client, req)
		})
	})

	let closing: Promise<void> | undefined
	return {
		server,
		runtimeConfig,
		boards,
		store,
		aiSettings,
		imageGeneration,
		wss,
		close(): Promise<void> {
			closing ??= new Promise<void>((resolveClose, rejectClose) => {
				clearInterval(imageCleanupTimer)
				auth.close()
				whiteboards.close()
				const timeout = setTimeout(() => server.closeAllConnections(), 5000)
				timeout.unref()
				server.close(() => {
					clearTimeout(timeout)
					void boards.close().then(resolveClose, rejectClose)
				})
				for (const service of imageGenerators.values()) service.close()
				mai?.close()
				moss?.close()
				for (const client of wss.clients) client.terminate()
				wss.close()
			})
			return closing
		},
	}
}

export async function startDaemon(): Promise<Daemon> {
	const env = loadRuntimeEnv()
	const port = parsePort(env)
	const host = env.MICO_HOST || '127.0.0.1'
	const daemon = createDaemon({ port, staticDir: env.MICO_STATIC_DIR, env })
	try {
		await daemon.boards.waitUntilReady()
		await new Promise<void>((resolveListen, rejectListen) => {
			daemon.server.once('error', rejectListen)
			daemon.server.listen(port, host, () => {
				daemon.server.off('error', rejectListen)
				resolveListen()
			})
		})
		console.log(`MICO daemon listening on http://${host}:${port}`)
		return daemon
	} catch (error) {
		await daemon.close()
		throw error
	}
}

const entry = process.argv[1] ? resolve(process.argv[1]) : undefined
if (entry === fileURLToPath(import.meta.url)) {
	try {
		const daemon = await startDaemon()
		const shutdown = (): void => {
			console.log('MICO daemon stopping')
			void daemon.close().then(
				() => process.exit(0),
				(error: unknown) => {
					console.error('MICO daemon shutdown failed', error)
					process.exit(1)
				},
			)
		}
		process.on('SIGINT', shutdown)
		process.on('SIGTERM', shutdown)
	} catch (error) {
		console.error('MICO daemon startup failed', error)
		process.exitCode = 1
	}
}
