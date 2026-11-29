import { ALLOWED_ORIGINS } from '../shared/config.ts'
import { loadRuntimeConfig, type RuntimeConfig } from '../shared/runtime.ts'

export interface CloudflareEnv {
	readonly BOARDS: CfDurableObjectNamespace
	readonly IMAGES: CfR2Bucket
	readonly ASSETS: CfFetcher
	readonly MICO_RUNTIME?: string
	readonly MICO_AUTH_MODE?: string
	readonly MICO_AI_ENABLED?: string
	readonly MICO_MOSS_ENABLED?: string
	readonly MICO_EPHEMERAL?: string
	readonly MICO_PUBLIC_ORIGIN?: string
}

export function runtimeConfigFromEnv(env: CloudflareEnv): RuntimeConfig {
	return loadRuntimeConfig({
		MICO_RUNTIME: env.MICO_RUNTIME,
		MICO_AUTH_MODE: env.MICO_AUTH_MODE,
		MICO_AI_ENABLED: env.MICO_AI_ENABLED,
		MICO_MOSS_ENABLED: env.MICO_MOSS_ENABLED,
		MICO_EPHEMERAL: env.MICO_EPHEMERAL,
		MICO_PUBLIC_ORIGIN: env.MICO_PUBLIC_ORIGIN,
	})
}

export function isLoopbackHostname(hostname: string): boolean {
	const normalized = hostname.toLowerCase()
	return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '[::1]'
}

export function isAllowedCfHost(requestUrl: URL, runtimeConfig: RuntimeConfig): boolean {
	if (isLoopbackHostname(requestUrl.hostname)) return true
	if (!runtimeConfig.publicOrigin) return false
	const publicHost = new URL(runtimeConfig.publicOrigin).host.toLowerCase()
	return requestUrl.host.toLowerCase() === publicHost
}

export function isAllowedCfOrigin(
	origin: string | null,
	requestUrl: URL,
	runtimeConfig: RuntimeConfig,
): boolean {
	if (!origin) return false
	if (runtimeConfig.publicOrigin && origin === runtimeConfig.publicOrigin) return true
	if (!isLoopbackHostname(requestUrl.hostname)) return false
	if (ALLOWED_ORIGINS.has(origin)) return true
	return /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)
}
