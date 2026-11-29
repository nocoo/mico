import assert from 'node:assert/strict'
import test from 'node:test'
import { DEV_ORIGIN } from '../shared/config.ts'
import type { CloudflareEnv } from './runtimeEnv.ts'
import {
	isAllowedCfHost,
	isAllowedCfOrigin,
	isLoopbackHostname,
	runtimeConfigFromEnv,
} from './runtimeEnv.ts'

function fakeEnv(overrides: Partial<CloudflareEnv> = {}): CloudflareEnv {
	return {
		BOARDS: {} as CfDurableObjectNamespace,
		IMAGES: {} as CfR2Bucket,
		ASSETS: {} as CfFetcher,
		MICO_RUNTIME: 'deploy',
		MICO_AUTH_MODE: 'demo',
		MICO_AI_ENABLED: 'false',
		MICO_MOSS_ENABLED: 'false',
		MICO_EPHEMERAL: 'false',
		MICO_PUBLIC_ORIGIN: 'https://mico.hexly.ai',
		...overrides,
	}
}

test('runtimeConfigFromEnv maps Cloudflare vars cleanly', () => {
	const config = runtimeConfigFromEnv(fakeEnv())
	assert.equal(config.mode, 'deploy')
	assert.equal(config.auth.mode, 'demo')
	assert.equal(config.aiEnabled, false)
	assert.equal(config.mossEnabled, false)
	assert.equal(config.ephemeral, false)
	assert.equal(config.publicOrigin, 'https://mico.hexly.ai')
})

test('isLoopbackHostname and isAllowedCfHost enforce canonical domain or loopback', () => {
	const config = runtimeConfigFromEnv(fakeEnv())
	const noOriginConfig = runtimeConfigFromEnv(fakeEnv({ MICO_PUBLIC_ORIGIN: undefined }))

	assert.equal(isLoopbackHostname('127.0.0.1'), true)
	assert.equal(isLoopbackHostname('LOCALHOST'), true)
	assert.equal(isLoopbackHostname('[::1]'), true)
	assert.equal(isLoopbackHostname('mico.hexly.ai'), false)

	assert.equal(isAllowedCfHost(new URL('http://127.0.0.1:28787/api/live'), config), true)
	assert.equal(isAllowedCfHost(new URL('https://mico.hexly.ai/api/live'), config), true)
	assert.equal(isAllowedCfHost(new URL('https://evil.example/api/live'), config), false)
	assert.equal(isAllowedCfHost(new URL('https://mico.hexly.ai/api/live'), noOriginConfig), false)
})

test('isAllowedCfOrigin isolates production origin from loopback origins', () => {
	const config = runtimeConfigFromEnv(fakeEnv())
	const prodUrl = new URL('https://mico.hexly.ai/api/operations')
	const localUrl = new URL('http://127.0.0.1:28787/api/operations')

	assert.equal(isAllowedCfOrigin(null, prodUrl, config), false)
	assert.equal(isAllowedCfOrigin('https://mico.hexly.ai', prodUrl, config), true)
	assert.equal(isAllowedCfOrigin('http://127.0.0.1:28787', prodUrl, config), false)
	assert.equal(isAllowedCfOrigin('https://evil.example', prodUrl, config), false)

	assert.equal(isAllowedCfOrigin('http://127.0.0.1:28787', localUrl, config), true)
	assert.equal(isAllowedCfOrigin('http://localhost:8787', localUrl, config), true)
	assert.equal(isAllowedCfOrigin('http://[::1]:8787', localUrl, config), true)
	assert.equal(isAllowedCfOrigin(DEV_ORIGIN, localUrl, config), true)
	assert.equal(isAllowedCfOrigin('https://mico.hexly.ai', localUrl, config), true)
	assert.equal(isAllowedCfOrigin('https://evil.example', localUrl, config), false)
})
