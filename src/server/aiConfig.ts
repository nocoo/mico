import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import {
	DEFAULT_CHAT_REASONING,
	DEFAULT_LECTURE_REASONING,
	isReasoningEffort,
	type ReasoningEffort,
} from '../shared/aiReasoning.ts'
import { isMossEnabled } from '../shared/runtime.ts'

export type RuntimeMode = 'laptop' | 'deploy'

export type AiAuthMode = 'api-key' | 'managed-identity'

export interface ChatSettings {
	baseURL: string
	model: string
	apiKey: string
	authMode: AiAuthMode
}

export interface ImageProviderConfig {
	endpoint: string
	apiKey: string
	model: string
}

export interface AiConfig {
	runtime: RuntimeMode
	authMode: AiAuthMode
	azureClientId?: string
	chat: ChatSettings
	lectureReasoning: ReasoningEffort
	chatReasoning: ReasoningEffort
	summaryModel?: string
	summaryReasoning: ReasoningEffort
	lectureHotMin: number
	lectureChunkSize: number
	mai: { baseUrl: string; apiKey: string; deployment: string }
	image: ImageProviderConfig
	moss: { url: string; apiKey: string }
}

export const DEFAULT_CHAT_BASE_URL = 'http://127.0.0.1:3425/v1'
export const DEFAULT_CHAT_MODEL = 'auto/gpt-6-sol'
export const DEFAULT_CHAT_API_KEY = 'magpie'
export const DEFAULT_IMAGE_MODEL = 'gpt-image-2.5-flare'
export const DEFAULT_MAI_DEPLOYMENT = 'mai-transcribe-2-streaming'
export const DEFAULT_MOSS_URL = 'wss://api.mosi.cn/v1/realtime?model=moss-live-1.0'

const LARKY_ENV_KEYS = ['LARKY_MAI_BASE_URL', 'LARKY_API_KEY', 'LARKY_MAI_DEPLOYMENT'] as const

const BLOCKED_METADATA_HOSTS = new Set([
	'0.0.0.0',
	'::',
	'100.100.100.200',
	'fd00:ec2::254',
	'metadata.google.internal',
	'metadata.goog',
	'metadata.azure.internal',
])

function normalizeHostname(hostname: string): string {
	return hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, '')
		.replace(/\.$/, '')
}

function isBlockedLarkyHost(hostname: string): boolean {
	const host = normalizeHostname(hostname)
	return (
		BLOCKED_METADATA_HOSTS.has(host) ||
		/^169\.254\./.test(host) ||
		/^::ffff:(?:a9fe:|169\.254\.)/.test(host) ||
		/^fe[89ab][0-9a-f]:/.test(host)
	)
}

function isLoopbackHost(hostname: string): boolean {
	const host = normalizeHostname(hostname)
	return host === 'localhost' || host === '127.0.0.1' || host === '::1'
}

export function validateLarkyMaiBaseUrl(value: string): string {
	const trimmed = value.trim()
	if (!trimmed) return ''
	const normalized = endpoint(trimmed, 'LARKY_MAI_BASE_URL')
	const url = new URL(normalized)
	if (isBlockedLarkyHost(url.hostname)) {
		throw new Error('Invalid LARKY_MAI_BASE_URL')
	}
	if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
		throw new Error('Invalid LARKY_MAI_BASE_URL')
	}
	return normalized
}

const AZURE_AI_RESOURCE_SUFFIXES = [
	'.services.ai.azure.com',
	'.openai.azure.com',
	'.cognitiveservices.azure.com',
]

export function isAllowedAzureAiHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/[.]$/, '')
	return AZURE_AI_RESOURCE_SUFFIXES.some((suffix) => host.endsWith(suffix))
}

function endpoint(value: string, name: string, protocols = ['http:', 'https:']): string {
	if (!value) return ''
	let url: URL
	try {
		url = new URL(value)
	} catch {
		throw new Error(`Invalid ${name}`)
	}
	if (
		value.length > 2048 ||
		!protocols.includes(url.protocol) ||
		url.username ||
		url.password ||
		url.hash ||
		(protocols.includes('http:') && url.search)
	) {
		throw new Error(`Invalid ${name}`)
	}
	return protocols.includes('http:') ? value.replace(/\/+$/, '') : value
}

function apiKey(env: NodeJS.ProcessEnv, name: string, defaultValue = ''): string {
	const value = env[name] ?? defaultValue
	if (value.length > 4096 || /[\r\n]/.test(value)) throw new Error(`Invalid ${name}`)
	return value
}

function optionalModel(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const raw = env[name]?.trim()
	if (!raw) return undefined
	if (raw.length > 256 || /[\r\n]/.test(raw)) throw new Error(`Invalid ${name}`)
	return raw
}

function boundedInt(
	env: NodeJS.ProcessEnv,
	name: string,
	fallback: number,
	min: number,
	max: number,
): number {
	const raw = env[name]?.trim()
	if (!raw) return fallback
	const parsed = Number(raw)
	if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
		throw new Error(`${name} must be an integer between ${min} and ${max}`)
	}
	return parsed
}

function reasoningEffortFromEnv(
	env: NodeJS.ProcessEnv,
	key: string,
	fallback: ReasoningEffort,
): ReasoningEffort {
	const raw = env[key]?.trim()
	if (!raw) return fallback
	if (!isReasoningEffort(raw)) {
		throw new Error(`Invalid ${key}`)
	}
	return raw
}

export function loadImageConfig(env: NodeJS.ProcessEnv = process.env): ImageProviderConfig {
	return {
		endpoint: endpoint(env.AZURE_OPENAI_ENDPOINT?.trim() ?? '', 'AZURE_OPENAI_ENDPOINT'),
		apiKey: apiKey(env, 'AZURE_OPENAI_API_KEY'),
		model: env.AZURE_OPENAI_IMAGE_MODEL?.trim() || DEFAULT_IMAGE_MODEL,
	}
}

export function runtimeMode(env: NodeJS.ProcessEnv = process.env): RuntimeMode {
	const runtime = env.MICO_RUNTIME?.trim() || 'laptop'
	if (runtime !== 'laptop' && runtime !== 'deploy') {
		throw new Error('MICO_RUNTIME must be laptop or deploy')
	}
	return runtime
}

export function defaultLarkyMaiEnvPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const configDir = env.LARKY_CONFIG_DIR?.trim()
	if (configDir) return join(configDir, 'keys', 'mico.env')
	const home = env.HOME?.trim() || env.USERPROFILE?.trim()
	return home ? join(home, '.config', 'larky', 'keys', 'mico.env') : undefined
}

export function applyLarkyMaiFallback(
	merged: NodeJS.ProcessEnv,
	explicitEnv: NodeJS.ProcessEnv = process.env,
	larkyPath = defaultLarkyMaiEnvPath(explicitEnv),
): NodeJS.ProcessEnv {
	if (runtimeMode(merged) === 'deploy' || !larkyPath) return merged
	let larky: NodeJS.ProcessEnv
	try {
		larky = parseEnv(readFileSync(larkyPath, 'utf8'))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return merged
		throw new Error('Could not read Larky environment file')
	}
	const result: NodeJS.ProcessEnv = { ...merged }
	for (const key of LARKY_ENV_KEYS) {
		if (key in explicitEnv && explicitEnv[key] !== undefined) continue
		if (result[key]?.trim()) continue
		const fallback = larky[key]?.trim()
		if (fallback) result[key] = fallback
	}
	return result
}

export function loadRuntimeEnv(
	env: NodeJS.ProcessEnv = process.env,
	path = '.env',
	larkyPath = defaultLarkyMaiEnvPath(env),
): NodeJS.ProcessEnv {
	if (runtimeMode(env) === 'deploy') return { ...env }
	let local: NodeJS.ProcessEnv = {}
	try {
		local = parseEnv(readFileSync(path, 'utf8'))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			throw new Error('Could not read local environment file')
		}
	}
	const merged = { ...local, ...env }
	if (runtimeMode(merged) !== 'laptop') {
		throw new Error('MICO_RUNTIME=deploy must be set in the process environment')
	}
	return applyLarkyMaiFallback(merged, env, larkyPath)
}

export function loadAiConfig(env: NodeJS.ProcessEnv = process.env): AiConfig {
	const runtime = runtimeMode(env)
	const aiEnabledRaw = env.MICO_AI_ENABLED?.trim()
	if (aiEnabledRaw && aiEnabledRaw !== 'true' && aiEnabledRaw !== 'false') {
		throw new Error('MICO_AI_ENABLED must be true or false')
	}
	const aiEnabled = aiEnabledRaw !== 'false'
	const aiAuthMode = env.MICO_AI_AUTH_MODE?.trim() || 'api-key'
	if (aiAuthMode !== 'api-key' && aiAuthMode !== 'managed-identity') {
		throw new Error('MICO_AI_AUTH_MODE must be api-key or managed-identity')
	}
	const azureClientId = env.AZURE_CLIENT_ID?.trim() || undefined
	if (aiEnabled && aiAuthMode === 'managed-identity') {
		if (!azureClientId)
			throw new Error('AZURE_CLIENT_ID is required when managed identity AI is enabled')
		if (!/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(azureClientId)) {
			throw new Error('AZURE_CLIENT_ID must be a GUID')
		}
	}
	if (!aiEnabled) {
		return {
			runtime,
			authMode: aiAuthMode,
			azureClientId,
			chat: { baseURL: '', model: '', apiKey: '', authMode: aiAuthMode },
			lectureReasoning: DEFAULT_LECTURE_REASONING,
			chatReasoning: DEFAULT_CHAT_REASONING,
			summaryModel: undefined,
			summaryReasoning: DEFAULT_LECTURE_REASONING,
			lectureHotMin: 8,
			lectureChunkSize: 12,
			mai: { baseUrl: '', apiKey: '', deployment: '' },
			image: { endpoint: '', apiKey: '', model: DEFAULT_IMAGE_MODEL },
			moss: { url: '', apiKey: '' },
		}
	}
	const local = runtime === 'laptop' && aiAuthMode === 'api-key'
	const baseURL = env.MAGPIE_BASE_URL?.trim() || (local ? DEFAULT_CHAT_BASE_URL : '')
	const model = env.MAGPIE_MODEL?.trim() || (local ? DEFAULT_CHAT_MODEL : '')
	if (!local && (!baseURL || !model)) {
		throw new Error(
			'MAGPIE_BASE_URL and MAGPIE_MODEL are required for deployed or managed identity AI',
		)
	}
	const maiBaseUrl = validateLarkyMaiBaseUrl(env.LARKY_MAI_BASE_URL ?? '')
	const maiApiKey = apiKey(env, 'LARKY_API_KEY')
	const maiDeployment =
		optionalModel(env, 'LARKY_MAI_DEPLOYMENT') ??
		optionalModel(env, 'AZURE_OPENAI_DEPLOYMENT') ??
		DEFAULT_MAI_DEPLOYMENT
	if (aiAuthMode === 'managed-identity' && baseURL) {
		let chatUrl: URL
		try {
			chatUrl = new URL(baseURL)
		} catch {
			throw new Error('Invalid MAGPIE_BASE_URL')
		}
		if (
			chatUrl.protocol !== 'https:' ||
			chatUrl.port ||
			chatUrl.username ||
			chatUrl.password ||
			chatUrl.search ||
			chatUrl.hash ||
			!isAllowedAzureAiHost(chatUrl.hostname)
		) {
			throw new Error('MAGPIE_BASE_URL must use an allowed Azure AI HTTPS resource host')
		}
	}
	const image = loadImageConfig(env)
	const chatReasoning = reasoningEffortFromEnv(env, 'MAGPIE_CHAT_REASONING', DEFAULT_CHAT_REASONING)
	const lectureReasoning = reasoningEffortFromEnv(
		env,
		'MAGPIE_LECTURE_REASONING',
		DEFAULT_LECTURE_REASONING,
	)
	const summaryReasoning = reasoningEffortFromEnv(env, 'MAGPIE_SUMMARY_REASONING', lectureReasoning)
	return {
		runtime,
		authMode: aiAuthMode,
		azureClientId,
		chat: {
			baseURL: endpoint(baseURL, 'MAGPIE_BASE_URL'),
			model,
			apiKey:
				aiAuthMode === 'managed-identity'
					? ''
					: apiKey(env, 'MAGPIE_API_KEY', local ? DEFAULT_CHAT_API_KEY : ''),
			authMode: aiAuthMode,
		},
		lectureReasoning,
		chatReasoning,
		summaryModel: optionalModel(env, 'MAGPIE_SUMMARY_MODEL'),
		summaryReasoning,
		lectureHotMin: boundedInt(env, 'MICO_LECTURE_HOT_MIN', 8, 4, 64),
		lectureChunkSize: boundedInt(env, 'MICO_LECTURE_CHUNK_SIZE', 12, 4, 64),
		mai: {
			baseUrl: maiBaseUrl,
			apiKey: maiApiKey,
			deployment: maiDeployment,
		},
		image,
		moss: isMossEnabled(env)
			? {
					url: endpoint(env.MOSS_REALTIME_URL?.trim() || DEFAULT_MOSS_URL, 'MOSS_REALTIME_URL', [
						'wss:',
					]),
					apiKey: apiKey(env, 'MOSS_API_KEY'),
				}
			: { url: '', apiKey: '' },
	}
}
