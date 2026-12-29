import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import manifest from '../../package.json' with { type: 'json' }
import { handleCfLive } from './live.ts'
import type { CloudflareEnv } from './runtimeEnv.ts'

function assertLiveHeaders(response: Response): void {
	assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
	assert.equal(response.headers.get('cache-control'), 'no-store')
	assert.equal(response.headers.get('x-robots-tag'), 'noindex')
	assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
}

describe('handleCfLive', () => {
	test('returns 200 ok with required headers without waking DO stubs or logging on 200', async () => {
		let idFromNameCalls = 0
		const env = {
			BOARDS: {
				idFromName: () => {
					idFromNameCalls += 1
				},
			},
			IMAGES: {},
		} as unknown as Pick<CloudflareEnv, 'BOARDS' | 'IMAGES'>
		const logs: unknown[][] = []
		const infos: unknown[][] = []
		const errors: unknown[][] = []
		const origLog = console.log
		const origInfo = console.info
		const origError = console.error
		console.log = (...args) => {
			logs.push(args)
		}
		console.info = (...args) => {
			infos.push(args)
		}
		console.error = (...args) => {
			errors.push(args)
		}
		try {
			const response = handleCfLive(env, 'https://mico.hexly.ai')
			assert.equal(response.status, 200)
			assertLiveHeaders(response)
			assert.equal(response.headers.get('access-control-allow-origin'), 'https://mico.hexly.ai')
			const text = await response.text()
			assert.ok(text.length <= 4096)
			assert.deepEqual(JSON.parse(text), {
				status: 'ok',
				version: manifest.version,
				checks: { boards: 'ok', images: 'ok' },
			})
			assert.equal(idFromNameCalls, 0)
			assert.equal(logs.length, 0)
			assert.equal(infos.length, 0)
			assert.equal(errors.length, 0)
		} finally {
			console.log = origLog
			console.info = origInfo
			console.error = origError
		}
	})

	test('returns 503 down and logs console.error when BOARDS or IMAGES binding is missing', async () => {
		const errors: unknown[][] = []
		const origError = console.error
		console.error = (...args) => {
			errors.push(args)
		}
		try {
			const missingBoards = handleCfLive({ IMAGES: {} } as unknown as Pick<
				CloudflareEnv,
				'BOARDS' | 'IMAGES'
			>)
			assert.equal(missingBoards.status, 503)
			assertLiveHeaders(missingBoards)
			assert.deepEqual(await missingBoards.json(), {
				status: 'down',
				version: manifest.version,
				checks: { boards: 'error', images: 'ok' },
			})

			const missingImages = handleCfLive({ BOARDS: {} } as unknown as Pick<
				CloudflareEnv,
				'BOARDS' | 'IMAGES'
			>)
			assert.equal(missingImages.status, 503)
			assertLiveHeaders(missingImages)
			assert.deepEqual(await missingImages.json(), {
				status: 'down',
				version: manifest.version,
				checks: { boards: 'ok', images: 'error' },
			})
			assert.equal(errors.length, 2)
		} finally {
			console.error = origError
		}
	})
})
