import { cloudflare } from '@cloudflare/vite-plugin'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'
import { applyLarkyMaiFallback, loadAiConfig, runtimeMode } from './src/server/aiConfig.ts'
import { maiRealtimeProxy } from './src/server/maiProxy.ts'
import { mossRealtimeProxy } from './src/server/mossProxy.ts'
import { DAEMON_PORT, DEV_HOST, DEV_PORT } from './src/shared/config.ts'
import { isMossEnabled } from './src/shared/runtime.ts'

export function micoViteConfig() {
	return {
		plugins: [react()],
		server: {
			host: '127.0.0.1',
			port: DEV_PORT,
			strictPort: true,
			allowedHosts: [DEV_HOST],
			proxy: {
				'/api': {
					target: `http://127.0.0.1:${process.env.MICO_PORT || DAEMON_PORT}`,
					changeOrigin: true,
					ws: true,
				},
			},
		},
	}
}

export default defineConfig(({ mode }) => {
	if (process.env.CLOUDFLARE_CF_AUTH === 'true') {
		return {
			plugins: [react(), cloudflare()],
		}
	}
	const runtime = runtimeMode()
	const loaded = runtime === 'deploy' ? process.env : loadEnv(mode, process.cwd(), '')
	if (runtimeMode(loaded) !== runtime) {
		throw new Error('MICO_RUNTIME=deploy must be set in the process environment')
	}
	const env = runtime === 'deploy' ? loaded : applyLarkyMaiFallback(loaded, process.env)
	const config = loadAiConfig(env)
	if (!config.mai.baseUrl || !config.mai.apiKey || !config.mai.deployment) {
		console.warn(
			'[mai] LARKY_MAI_BASE_URL or LARKY_API_KEY is missing (set in env, .env, or ~/.config/larky/keys/mico.env)',
		)
	}
	if (isMossEnabled(env) && !config.moss.apiKey) {
		console.warn('[moss] MOSS_API_KEY is missing')
	}
	const base = micoViteConfig()
	return {
		...base,
		envDir: runtime === 'deploy' ? false : undefined,
		plugins: [
			...base.plugins,
			maiRealtimeProxy(config.mai),
			mossRealtimeProxy({ ...config.moss, enabled: isMossEnabled(env) }),
		],
	}
})
