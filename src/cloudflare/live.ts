import manifest from '../../package.json' with { type: 'json' }
import { jsonResponse } from '../server/coreRouter.ts'
import type { CloudflareEnv } from './runtimeEnv.ts'

const LIVE_HEADERS = {
	'Cache-Control': 'no-store',
	'X-Content-Type-Options': 'nosniff',
	'X-Robots-Tag': 'noindex',
}

export function handleCfLive(
	env: Pick<CloudflareEnv, 'BOARDS' | 'IMAGES'>,
	corsOrigin?: string,
): Response {
	const boardsOk = Boolean(env?.BOARDS)
	const imagesOk = Boolean(env?.IMAGES)
	if (!boardsOk) console.error('live_check_missing_binding', 'BOARDS')
	if (!imagesOk) console.error('live_check_missing_binding', 'IMAGES')
	const healthy = boardsOk && imagesOk
	return jsonResponse(
		healthy ? 200 : 503,
		{
			status: healthy ? 'ok' : 'down',
			version: manifest.version,
			checks: {
				boards: boardsOk ? 'ok' : 'error',
				images: imagesOk ? 'ok' : 'error',
			},
		},
		corsOrigin,
		LIVE_HEADERS,
	)
}
