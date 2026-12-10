import { bindings, defineConfig, exports } from 'cf/config'

export default defineConfig({
	worker: {
		name: 'mico',
		compatibilityDate: '2026-11-13',
		compatibilityFlags: ['nodejs_compat'],
		entrypoint: 'src/cloudflare/worker.ts',
		observability: {
			enabled: true,
			traces: {
				enabled: true,
			},
		},
		assets: {
			notFoundHandling: 'single-page-application',
			runWorkerFirst: ['/api/*', '/mai/*', '/moss'],
		},
		domains: ['mico.hexly.ai'],
		env: {
			MICO_RUNTIME: bindings.text('deploy'),
			MICO_AUTH_MODE: bindings.text('demo'),
			MICO_AI_ENABLED: bindings.text('false'),
			MICO_MOSS_ENABLED: bindings.text('false'),
			MICO_EPHEMERAL: bindings.text('false'),
			MICO_PUBLIC_ORIGIN: bindings.text('https://mico.hexly.ai'),
			IMAGES: bindings.r2({
				name: 'mico-images',
			}),
			BOARDS: bindings.durableObject({
				worker: 'mico',
				exportName: 'BoardDurableObject',
			}),
			ASSETS: bindings.assets(),
		},
		exports: {
			BoardDurableObject: exports.durableObject({
				storage: 'sqlite',
			}),
		},
	},
})
