import manifest from '../../package.json' with { type: 'json' }
import { errorResponse, isCoreBoardPath, jsonResponse, knownApiPath } from '../server/coreRouter.ts'
import { DEMO_TENANT } from '../server/store-core.ts'
import { DEFAULT_CHAT_REASONING, DEFAULT_LECTURE_REASONING } from '../shared/aiReasoning.ts'
import { publicRuntimeContract } from '../shared/runtime.ts'
import { BoardDurableObject } from './boardDo.ts'
import {
	type CloudflareEnv,
	isAllowedCfHost,
	isAllowedCfOrigin,
	isLoopbackHostname,
	runtimeConfigFromEnv,
} from './runtimeEnv.ts'

export { BoardDurableObject }

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

function noStoreJson(status: number, body: unknown, corsOrigin?: string): Response {
	return jsonResponse(status, body, corsOrigin, { 'Cache-Control': 'no-store' })
}

export default {
	async fetch(request: Request, env: CloudflareEnv): Promise<Response> {
		const runtimeConfig = runtimeConfigFromEnv(env)
		const url = new URL(request.url)
		const { pathname } = url

		if (!isAllowedCfHost(url, runtimeConfig)) {
			return errorResponse(403, 'FORBIDDEN_HOST', 'Host is not allowed')
		}

		const origin = request.headers.get('origin')
		const allowedOrigin = isAllowedCfOrigin(origin, url, runtimeConfig)
		if (origin && !allowedOrigin) {
			return errorResponse(403, 'FORBIDDEN_ORIGIN', 'Origin is not allowed')
		}
		const corsOrigin = origin && allowedOrigin ? origin : undefined

		if (request.method === 'OPTIONS') {
			if (!knownApiPath(pathname)) {
				return errorResponse(404, 'NOT_FOUND', 'Endpoint not found', corsOrigin)
			}
			const headers: Record<string, string> = {}
			if (corsOrigin) {
				headers['Access-Control-Allow-Origin'] = corsOrigin
				headers['Access-Control-Allow-Headers'] = 'Content-Type, X-Mico-Whiteboard, X-Mico-Meeting'
				headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
				headers.Vary = 'Origin'
			}
			return new Response(null, { status: 204, headers })
		}

		if (MUTATING_METHODS.has(request.method) && !isLoopbackHostname(url.hostname) && !corsOrigin) {
			return errorResponse(
				403,
				'FORBIDDEN_ORIGIN',
				'Origin is required and must match the canonical origin',
				corsOrigin,
			)
		}

		if (pathname === '/api/live') {
			if (request.method !== 'GET') {
				return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', corsOrigin, {
					Allow: 'GET, OPTIONS',
				})
			}
			return jsonResponse(200, { status: 'ok', version: manifest.version }, corsOrigin)
		}

		if (pathname === '/api/runtime') {
			if (request.method !== 'GET') {
				return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', corsOrigin, {
					Allow: 'GET, OPTIONS',
				})
			}
			return noStoreJson(200, publicRuntimeContract(runtimeConfig), corsOrigin)
		}

		if (pathname === '/api/auth/session') {
			if (request.method === 'GET') {
				return noStoreJson(200, { user: null }, corsOrigin)
			}
			if (request.method === 'POST') {
				return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
			}
			return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', corsOrigin, {
				Allow: 'GET, POST, OPTIONS',
			})
		}

		if (pathname === '/api/auth/logout') {
			if (request.method !== 'POST') {
				return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', corsOrigin, {
					Allow: 'POST, OPTIONS',
				})
			}
			return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
		}

		if (pathname === '/api/ai/settings') {
			if (request.method === 'GET') {
				return jsonResponse(
					200,
					{
						baseURL: '',
						model: '',
						hasApiKey: false,
						authMode: 'api-key',
						readOnly: true,
						lectureReasoning: DEFAULT_LECTURE_REASONING,
						chatReasoning: DEFAULT_CHAT_REASONING,
					},
					corsOrigin,
				)
			}
			if (request.method === 'PUT') {
				return errorResponse(503, 'AI_DISABLED', 'AI features are disabled', corsOrigin)
			}
			return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', corsOrigin, {
				Allow: 'GET, PUT, OPTIONS',
			})
		}

		if (
			pathname === '/api/ai/models' ||
			pathname === '/api/ai/chat' ||
			pathname === '/api/moss/session' ||
			pathname === '/api/moss/tool' ||
			pathname.startsWith('/mai/') ||
			pathname === '/moss' ||
			pathname.startsWith('/api/whiteboard-voice/')
		) {
			return errorResponse(503, 'AI_DISABLED', 'AI features are disabled', corsOrigin)
		}

		if (isCoreBoardPath(pathname) || pathname === '/api/events') {
			if (pathname === '/api/events' && !isLoopbackHostname(url.hostname) && !corsOrigin) {
				return errorResponse(
					403,
					'FORBIDDEN_ORIGIN',
					'Origin is required and must match the canonical origin',
					corsOrigin,
				)
			}
			// Single global tenant on Cloudflare so only the 'demo' Durable Object exists.
			const stub = env.BOARDS.getByName(DEMO_TENANT.tenantId)
			return stub.fetch(request)
		}

		if (pathname.startsWith('/api/')) {
			return errorResponse(404, 'NOT_FOUND', 'Endpoint not found', corsOrigin)
		}

		return env.ASSETS.fetch(request)
	},
}
