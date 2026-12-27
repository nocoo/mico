import { readFileSync } from 'node:fs'

const [command, ...rest] = process.argv.slice(2)

if (command === '--healthcheck') {
	const port = process.env.MICO_PORT || '47063'
	try {
		const response = await fetch(`http://127.0.0.1:${port}/api/live`, {
			signal: AbortSignal.timeout(2500),
		})
		process.exit(response.ok ? 0 : 1)
	} catch {
		process.exit(1)
	}
} else if (command === '--uid') {
	console.log(String(process.getuid?.() ?? ''))
} else if (command === '--cli') {
	const { runCli } = await import('../src/cli/index.ts')
	try {
		await runCli(rest)
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error))
		process.exitCode = 1
	}
} else if (command === '--generate-image') {
	const { runGenerateImageCli } = await import('./generate-image.ts')
	await runGenerateImageCli()
} else if (command === '--verify-managed-ai') {
	const audioIndex = rest.indexOf('--audio')
	if (!rest.includes('--confirm-provider-usage') || audioIndex < 0 || !rest[audioIndex + 1]) {
		console.error(
			'Usage: /app/mico --verify-managed-ai --confirm-provider-usage --audio <pcm16-file>',
		)
		process.exitCode = 1
	} else {
		const { verifyManagedAi } = await import('./verify-managed-ai.ts')
		try {
			console.log(
				JSON.stringify(
					await verifyManagedAi({
						pcm: readFileSync(rest[audioIndex + 1]),
						confirmProviderUsage: true,
					}),
				),
			)
		} catch (error) {
			console.error(error instanceof Error ? error.message : 'Managed AI verification failed')
			process.exitCode = 1
		}
	}
} else {
	const { startDaemon } = await import('../src/server/index.ts')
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
