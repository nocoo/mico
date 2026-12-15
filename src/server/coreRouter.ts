import type { RuntimeConfig } from '../shared/runtime.ts'
import { boardEvent } from './boardEvent.ts'
import { OperationError, type TenantStore } from './store-core.ts'
import type { Membership, Whiteboards } from './whiteboards.ts'

export const MAX_JSON_BYTES = 1024 * 1024
export const MAX_RESTORE_BYTES = 64 * MAX_JSON_BYTES
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

export function detectImageType(
	bytes: Uint8Array,
): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | undefined {
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return 'image/png'
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return 'image/jpeg'
	}
	if (
		bytes.length >= 6 &&
		bytes[0] === 0x47 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x38 &&
		(bytes[4] === 0x37 || bytes[4] === 0x39) &&
		bytes[5] === 0x61
	) {
		return 'image/gif'
	}
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		return 'image/webp'
	}
	return undefined
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function exactKeys(value: Record<string, unknown>, optional: string[] = []): boolean {
	const allowed = new Set(optional)
	return Object.keys(value).every((key) => allowed.has(key))
}

function invalid(message: string): never {
	throw new OperationError(400, 'INVALID_REQUEST', message)
}

export function isCoreBoardPath(pathname: string): boolean {
	const segments = pathname.split('/').filter(Boolean)
	if (segments[0] !== 'api') return false
	if (segments.length === 2) {
		return ['state', 'board', 'images', 'canvases', 'active-canvas', 'operations'].includes(
			segments[1],
		)
	}
	if (segments.length === 3) {
		return (
			(segments[1] === 'whiteboards' && segments[2] === 'join') ||
			segments[1] === 'images' ||
			segments[1] === 'canvases'
		)
	}
	if (segments.length === 4) {
		return segments[1] === 'canvases' && segments[3] === 'permissions'
	}
	return false
}

export function knownApiPath(pathname: string): boolean {
	const segments = pathname.split('/').filter(Boolean)
	if (segments[0] !== 'api') return false
	if (segments.length === 2) {
		return [
			'live',
			'runtime',
			'state',
			'board',
			'operations',
			'events',
			'canvases',
			'images',
			'active-canvas',
			'auth',
		].includes(segments[1])
	}
	if (segments.length === 3) {
		return (
			(segments[1] === 'auth' && ['session', 'logout'].includes(segments[2])) ||
			(segments[1] === 'whiteboards' && segments[2] === 'join') ||
			segments[1] === 'canvases' ||
			segments[1] === 'images' ||
			(segments[1] === 'moss' && ['session', 'tool'].includes(segments[2])) ||
			(segments[1] === 'ai' && ['chat', 'models', 'settings'].includes(segments[2]))
		)
	}
	if (segments.length === 4) return segments[1] === 'canvases' && segments[3] === 'permissions'
	return false
}

export function corsHeadersFor(corsOrigin?: string): Record<string, string> {
	return corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin, Vary: 'Origin' } : {}
}

export function jsonResponse(
	status: number,
	body: unknown,
	corsOrigin?: string,
	extraHeaders?: Record<string, string>,
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			...corsHeadersFor(corsOrigin),
			'Content-Type': 'application/json; charset=utf-8',
			...extraHeaders,
		},
	})
}

export function errorResponse(
	status: number,
	code: string,
	message: string,
	corsOrigin?: string,
	extraHeaders?: Record<string, string>,
): Response {
	return jsonResponse(status, { error: code, message }, corsOrigin, extraHeaders)
}

export function errorToResponse(error: unknown, corsOrigin?: string): Response {
	if (error instanceof OperationError) {
		return errorResponse(error.status, error.code, error.message, corsOrigin)
	}
	console.error(error)
	return errorResponse(500, 'INTERNAL_ERROR', 'Internal server error', corsOrigin)
}

export async function readLimitedBytes(
	request: Request,
	maxBytes: number,
	maxLabel: string,
): Promise<Uint8Array> {
	const contentLength = request.headers.get('content-length')
	if (contentLength !== null) {
		const parsedLength = Number(contentLength)
		if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
			throw new OperationError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxLabel}`)
		}
	}
	if (!request.body) return new Uint8Array(0)
	const reader = request.body.getReader()
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		while (true) {
			const { done, value } = await reader.read()
			if (done) break
			if (!value || value.byteLength === 0) continue
			size += value.byteLength
			if (size > maxBytes) {
				await reader.cancel().catch(() => undefined)
				throw new OperationError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxLabel}`)
			}
			chunks.push(value)
		}
	} finally {
		reader.releaseLock()
	}
	if (chunks.length === 0) return new Uint8Array(0)
	if (chunks.length === 1) return chunks[0]
	const out = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		out.set(chunk, offset)
		offset += chunk.byteLength
	}
	return out
}

export function parseJsonBytes(bytes: Uint8Array): unknown {
	try {
		const text = new TextDecoder('utf-8').decode(bytes)
		return text.length === 0 ? undefined : JSON.parse(text)
	} catch {
		throw new OperationError(400, 'INVALID_JSON', 'Request body is not valid JSON')
	}
}

export async function readJsonRequest(request: Request, allowRestore = false): Promise<unknown> {
	const bytes = await readLimitedBytes(
		request,
		allowRestore ? MAX_RESTORE_BYTES : MAX_JSON_BYTES,
		allowRestore ? '64 MB' : '1 MB',
	)
	const body = parseJsonBytes(bytes)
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
	if (bytes.byteLength > MAX_JSON_BYTES && !restore) {
		throw new OperationError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 1 MB')
	}
	return body
}

export interface CoreRouterContext {
	readonly runtimeConfig: RuntimeConfig
	readonly store: TenantStore
	readonly whiteboards: Whiteboards
	readonly membership: Membership | undefined
	readonly tenantId: string
	readonly broadcast: (event: unknown) => void
	readonly corsOrigin?: string
	readonly imageCorsOrigin?: string
	readonly includePreviews: boolean
}

export async function handleCoreBoardRequest(
	request: Request,
	ctx: CoreRouterContext,
): Promise<Response | null> {
	const url = new URL(request.url)
	const pathname = url.pathname
	const segments = pathname.split('/').filter(Boolean)
	const isPath = (...parts: string[]) =>
		segments.length === parts.length && parts.every((part, index) => segments[index] === part)
	const canvasId =
		segments[0] === 'api' && segments[1] === 'canvases' && segments.length === 3
			? segments[2]
			: null

	const methodNotAllowed = (allow: string, message = 'Method not allowed') =>
		errorResponse(405, 'METHOD_NOT_ALLOWED', message, ctx.corsOrigin, { Allow: allow })

	try {
		if (isPath('api', 'whiteboards', 'join')) {
			if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS', 'Use POST')
			const session = await ctx.whiteboards.join(await readJsonRequest(request), ctx.tenantId)
			return jsonResponse(200, session, ctx.corsOrigin)
		}

		if (isPath('api', 'state')) {
			if (request.method !== 'GET') return methodNotAllowed('GET, OPTIONS')
			return jsonResponse(200, await ctx.store.getState(ctx.includePreviews), ctx.corsOrigin)
		}

		if (isPath('api', 'board')) {
			if (request.method !== 'GET') return methodNotAllowed('GET, OPTIONS')
			return jsonResponse(200, await ctx.store.getBoard(), ctx.corsOrigin)
		}

		if (isPath('api', 'images')) {
			if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS')
			if (ctx.runtimeConfig.auth.mode === 'demo') {
				ctx.whiteboards.demoActor(ctx.membership)
			}
			const contentLength = request.headers.get('content-length')
			if (contentLength !== null && Number(contentLength) > MAX_IMAGE_BYTES) {
				throw new OperationError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 10 MB')
			}
			const declared = (request.headers.get('content-type') ?? '')
				.split(';', 1)[0]
				.trim()
				.toLowerCase()
			if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(declared)) {
				throw new OperationError(
					415,
					'UNSUPPORTED_MEDIA_TYPE',
					'Content-Type must be a supported image type',
				)
			}
			const bytes = await readLimitedBytes(request, MAX_IMAGE_BYTES, '10 MB')
			const detected = detectImageType(bytes)
			if (!detected) {
				throw new OperationError(
					415,
					'UNSUPPORTED_MEDIA_TYPE',
					'Image bytes do not contain a supported signature',
				)
			}
			if (detected !== declared) {
				throw new OperationError(
					415,
					'UNSUPPORTED_MEDIA_TYPE',
					'Content-Type does not match image bytes',
				)
			}
			const id = await ctx.store.saveImage(bytes, detected)
			return jsonResponse(200, { id }, ctx.corsOrigin)
		}

		if (segments.length === 3 && segments[0] === 'api' && segments[1] === 'images') {
			if (request.method !== 'GET') return methodNotAllowed('GET, OPTIONS')
			const asset = await ctx.store.getImage(segments[2])
			if (!asset) throw new OperationError(404, 'NOT_FOUND', 'Image not found')
			const cors = ctx.imageCorsOrigin ?? ctx.corsOrigin
			return new Response(new Uint8Array(asset.bytes), {
				status: 200,
				headers: {
					...corsHeadersFor(cors),
					'Content-Type': asset.contentType,
					'Content-Length': String(asset.bytes.byteLength),
					'Cache-Control': 'private, no-store',
					'X-Content-Type-Options': 'nosniff',
					'Cross-Origin-Resource-Policy': 'same-origin',
				},
			})
		}

		if (
			segments.length === 4 &&
			segments[0] === 'api' &&
			segments[1] === 'canvases' &&
			segments[3] === 'permissions'
		) {
			if (ctx.runtimeConfig.auth.mode !== 'demo') {
				return errorResponse(
					404,
					'NOT_FOUND',
					'Canvas grants are only available in demo mode',
					ctx.corsOrigin,
				)
			}
			if (request.method !== 'PUT') return methodNotAllowed('PUT, OPTIONS', 'Use PUT')
			const body = await readJsonRequest(request)
			if (
				!isRecord(body) ||
				!exactKeys(body, ['participantId', 'allowed']) ||
				typeof body.participantId !== 'string' ||
				typeof body.allowed !== 'boolean'
			) {
				invalid('Expected participantId and allowed')
			}
			const state = await ctx.store.setCanvasEditor(segments[2], body.participantId, body.allowed)
			ctx.broadcast({ type: 'snapshot', ...state })
			return jsonResponse(200, state, ctx.corsOrigin)
		}

		if (
			ctx.runtimeConfig.auth.mode === 'demo' &&
			((isPath('api', 'canvases') && request.method === 'POST') ||
				(canvasId !== null && (request.method === 'PATCH' || request.method === 'DELETE')) ||
				(isPath('api', 'active-canvas') && request.method === 'PUT'))
		) {
			ctx.whiteboards.requirePresenter(
				ctx.membership?.publicWhiteboardid === 'demo' ? ctx.membership : undefined,
				'Only the presenter can create or change demo canvases. Use Workspace profile to become or request presenter.',
			)
		}

		if (isPath('api', 'canvases')) {
			if (request.method === 'GET') {
				return jsonResponse(200, await ctx.store.getCanvasList(ctx.includePreviews), ctx.corsOrigin)
			}
			if (request.method !== 'POST') return methodNotAllowed('GET, POST, OPTIONS')
			const body = await readJsonRequest(request)
			if (body !== undefined && !isRecord(body)) invalid('request must be an object')
			const record = isRecord(body) ? body : {}
			if (!exactKeys(record, ['name', 'activate'])) invalid('invalid canvas request')
			if (record.activate !== undefined && typeof record.activate !== 'boolean') {
				invalid('activate must be a boolean')
			}
			const created = await ctx.store.createCanvas(record.name, record.activate === true)
			ctx.broadcast({ type: 'snapshot', ...created.state })
			return jsonResponse(
				200,
				{ ...created.state, createdCanvasId: created.canvas.id },
				ctx.corsOrigin,
			)
		}

		if (canvasId !== null) {
			if (request.method === 'GET') {
				return jsonResponse(200, await ctx.store.getCanvas(canvasId), ctx.corsOrigin)
			}
			if (request.method === 'PATCH') {
				const body = await readJsonRequest(request)
				if (!isRecord(body) || !exactKeys(body, ['name'])) invalid('invalid canvas request')
				const state = await ctx.store.renameCanvas(canvasId, body.name)
				ctx.broadcast({ type: 'snapshot', ...state })
				return jsonResponse(200, state, ctx.corsOrigin)
			}
			if (request.method === 'DELETE') {
				const state = await ctx.store.deleteCanvas(canvasId)
				ctx.broadcast({ type: 'snapshot', ...state })
				return jsonResponse(200, state, ctx.corsOrigin)
			}
			return methodNotAllowed('GET, PATCH, DELETE, OPTIONS')
		}

		if (isPath('api', 'active-canvas')) {
			if (request.method !== 'PUT') return methodNotAllowed('PUT, OPTIONS')
			const body = await readJsonRequest(request)
			if (!isRecord(body) || !exactKeys(body, ['id'])) invalid('invalid active canvas request')
			if (typeof body.id !== 'string') invalid('canvas id must be a string')
			const state = await ctx.store.activateCanvas(body.id)
			ctx.broadcast({ type: 'snapshot', ...state })
			return jsonResponse(200, state, ctx.corsOrigin)
		}

		if (isPath('api', 'operations')) {
			if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS')
			const result = await ctx.store.applyRequest(await readJsonRequest(request, true))
			ctx.broadcast(boardEvent(result))
			return jsonResponse(200, result.board, ctx.corsOrigin)
		}

		return null
	} catch (error) {
		return errorToResponse(error, ctx.corsOrigin)
	}
}
