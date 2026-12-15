import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
	applyLarkyMaiFallback,
	DEFAULT_CHAT_BASE_URL,
	DEFAULT_CHAT_MODEL,
	DEFAULT_IMAGE_MODEL,
	DEFAULT_MAI_DEPLOYMENT,
	DEFAULT_MOSS_URL,
	defaultLarkyMaiEnvPath,
	loadAiConfig,
	loadImageConfig,
	loadRuntimeEnv,
	validateLarkyMaiBaseUrl,
} from './aiConfig.ts'

test('local startup loads .env below process values while deploy never reads it', () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-env-'))
	const path = join(directory, '.env')
	try {
		writeFileSync(
			path,
			'MAGPIE_BASE_URL=http://127.0.0.1:3425/v1\nMAGPIE_API_KEY=file-key\nMOSS_API_KEY=file-voice-key\n',
		)
		assert.deepEqual(loadRuntimeEnv({ MAGPIE_API_KEY: '' }, path), {
			MAGPIE_BASE_URL: 'http://127.0.0.1:3425/v1',
			MAGPIE_API_KEY: '',
			MOSS_API_KEY: 'file-voice-key',
		})
		const deploy = {
			MICO_RUNTIME: 'deploy',
			MAGPIE_BASE_URL: 'https://cloud.example/v1',
			MAGPIE_MODEL: 'cloud',
		}
		assert.deepEqual(loadRuntimeEnv(deploy, path), deploy)
		assert.deepEqual(loadRuntimeEnv(deploy, directory), deploy)
		assert.deepEqual(loadRuntimeEnv({}, join(directory, 'missing')), {})
		assert.throws(() => loadRuntimeEnv({}, directory), /Could not read local environment file/)
		writeFileSync(path, 'MICO_RUNTIME=deploy\nMAGPIE_API_KEY=file-key\n')
		assert.throws(() => loadRuntimeEnv({}, path), /must be set in the process environment/)
		assert.equal(loadRuntimeEnv({ MICO_RUNTIME: 'laptop' }, path).MICO_RUNTIME, 'laptop')

		const larkyDir = join(directory, '.config', 'larky', 'keys')
		mkdirSync(larkyDir, { recursive: true })
		const larkyPath = join(larkyDir, 'mico.env')
		writeFileSync(
			larkyPath,
			'LARKY_MAI_BASE_URL=https://larky.example.com/mai\nLARKY_API_KEY=lky_test_secret\nLARKY_MAI_DEPLOYMENT=custom-larky-mai\nMICO_RUNTIME=deploy\n',
		)
		writeFileSync(path, 'LARKY_MAI_BASE_URL=\nMAGPIE_API_KEY=file-key\n')
		assert.equal(
			defaultLarkyMaiEnvPath({ LARKY_CONFIG_DIR: join(directory, '.config', 'larky') }),
			larkyPath,
		)
		assert.equal(defaultLarkyMaiEnvPath({ HOME: directory }), larkyPath)
		assert.equal(defaultLarkyMaiEnvPath({}), undefined)

		const fromLarky = loadRuntimeEnv({ HOME: directory }, path)
		assert.equal(fromLarky.LARKY_MAI_BASE_URL, 'https://larky.example.com/mai')
		assert.equal(fromLarky.LARKY_API_KEY, 'lky_test_secret')
		assert.equal(fromLarky.LARKY_MAI_DEPLOYMENT, 'custom-larky-mai')
		assert.equal(fromLarky.MICO_RUNTIME, undefined)

		const overriddenByEnv = loadRuntimeEnv(
			{ HOME: directory, LARKY_MAI_BASE_URL: 'http://127.0.0.1:37071/mai', LARKY_API_KEY: '' },
			path,
		)
		assert.equal(overriddenByEnv.LARKY_MAI_BASE_URL, 'http://127.0.0.1:37071/mai')
		assert.equal(overriddenByEnv.LARKY_API_KEY, '')

		writeFileSync(path, 'LARKY_MAI_BASE_URL=https://override.example.com/mai\n')
		const overriddenByDotenv = loadRuntimeEnv({ HOME: directory }, path)
		assert.equal(overriddenByDotenv.LARKY_MAI_BASE_URL, 'https://override.example.com/mai')
		assert.equal(overriddenByDotenv.LARKY_API_KEY, 'lky_test_secret')

		assert.deepEqual(loadRuntimeEnv({ ...deploy, HOME: directory }, path), {
			...deploy,
			HOME: directory,
		})
		assert.deepEqual(
			applyLarkyMaiFallback({ MICO_RUNTIME: 'deploy' }, { HOME: directory }, larkyPath),
			{ MICO_RUNTIME: 'deploy' },
		)
		assert.throws(
			() => loadRuntimeEnv({ HOME: directory }, path, directory),
			/Could not read Larky environment file/,
		)
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test('laptop and local production builds keep the existing provider defaults', () => {
	const config = loadAiConfig({})
	assert.equal(config.runtime, 'laptop')
	assert.deepEqual(config.chat, {
		baseURL: DEFAULT_CHAT_BASE_URL,
		model: DEFAULT_CHAT_MODEL,
		apiKey: 'magpie',
		authMode: 'api-key',
	})
	assert.equal(DEFAULT_MAI_DEPLOYMENT, '')
	assert.deepEqual(config.mai, { baseUrl: '', apiKey: '', deployment: DEFAULT_MAI_DEPLOYMENT })
	assert.deepEqual(config.image, { endpoint: '', apiKey: '', model: DEFAULT_IMAGE_MODEL })
	assert.deepEqual(config.moss, { url: DEFAULT_MOSS_URL, apiKey: '' })
	assert.equal(config.lectureReasoning, 'none')
	assert.equal(config.chatReasoning, 'low')
	assert.equal(config.summaryModel, undefined)
	assert.equal(config.summaryReasoning, 'none')
	assert.equal(config.lectureHotMin, 8)
	assert.equal(config.lectureChunkSize, 12)
	assert.deepEqual(loadAiConfig({ NODE_ENV: 'production' }), config)
	assert.equal(loadAiConfig({ MAGPIE_API_KEY: '' }).chat.apiKey, '')
})

test('deploy requires an explicit chat endpoint and model without a default credential', () => {
	for (const env of [
		{},
		{ MAGPIE_BASE_URL: 'https://gateway.example/v1' },
		{ MAGPIE_MODEL: 'cloud-model' },
		{ MAGPIE_BASE_URL: ' ', MAGPIE_MODEL: 'cloud-model' },
	]) {
		assert.throws(
			() => loadAiConfig({ ...env, MICO_RUNTIME: 'deploy' }),
			/MAGPIE_BASE_URL and MAGPIE_MODEL are required/,
		)
	}
	const config = loadAiConfig({
		MICO_RUNTIME: 'deploy',
		MAGPIE_BASE_URL: 'https://gateway.example/v1/',
		MAGPIE_MODEL: 'cloud-model',
	})
	assert.equal(config.runtime, 'deploy')
	assert.deepEqual(config.chat, {
		baseURL: 'https://gateway.example/v1',
		model: 'cloud-model',
		apiKey: '',
		authMode: 'api-key',
	})
})

test('one environment snapshot configures all four AI paths', () => {
	const env = Object.freeze({
		MICO_RUNTIME: 'deploy',
		MAGPIE_BASE_URL: ' https://gateway.example/prefix/v1/ ',
		MAGPIE_MODEL: ' cloud-chat ',
		MAGPIE_API_KEY: 'chat-test-secret',
		MAGPIE_LECTURE_REASONING: 'medium',
		MAGPIE_CHAT_REASONING: 'high',
		MAGPIE_SUMMARY_MODEL: ' summary-chat ',
		MAGPIE_SUMMARY_REASONING: 'low',
		MICO_LECTURE_HOT_MIN: '6',
		MICO_LECTURE_CHUNK_SIZE: '8',
		LARKY_MAI_BASE_URL: 'https://larky.example.com/mai/',
		LARKY_API_KEY: 'lky_test_secret',
		LARKY_MAI_DEPLOYMENT: 'custom-transcription',
		AZURE_OPENAI_ENDPOINT: 'https://resource.openai.azure.com/openai/v1/',
		AZURE_OPENAI_API_KEY: 'azure-test-secret',
		AZURE_OPENAI_IMAGE_MODEL: 'custom-image',
		MOSS_REALTIME_URL: 'wss://voice.example/realtime?model=custom-voice',
		MOSS_API_KEY: 'voice-test-secret',
	})
	assert.deepEqual(loadAiConfig(env), {
		runtime: 'deploy',
		authMode: 'api-key',
		azureClientId: undefined,
		chat: {
			baseURL: 'https://gateway.example/prefix/v1',
			model: 'cloud-chat',
			apiKey: 'chat-test-secret',
			authMode: 'api-key',
		},
		lectureReasoning: 'medium',
		chatReasoning: 'high',
		summaryModel: 'summary-chat',
		summaryReasoning: 'low',
		lectureHotMin: 6,
		lectureChunkSize: 8,
		mai: {
			baseUrl: 'https://larky.example.com/mai',
			apiKey: 'lky_test_secret',
			deployment: 'custom-transcription',
		},
		image: {
			endpoint: 'https://resource.openai.azure.com/openai/v1',
			apiKey: 'azure-test-secret',
			model: 'custom-image',
		},
		moss: { url: 'wss://voice.example/realtime?model=custom-voice', apiKey: 'voice-test-secret' },
	})
	assert.throws(() => loadAiConfig({ MICO_LECTURE_HOT_MIN: '2' }), /MICO_LECTURE_HOT_MIN/)
	assert.throws(() => loadAiConfig({ MICO_LECTURE_CHUNK_SIZE: '99' }), /MICO_LECTURE_CHUNK_SIZE/)
})

test('managed identity uses Azure hosts for chat while MAI uses Larky gateway', () => {
	const config = loadAiConfig({
		MICO_RUNTIME: 'laptop',
		MICO_AI_AUTH_MODE: 'managed-identity',
		AZURE_CLIENT_ID: '11111111-1111-1111-1111-111111111111',
		MAGPIE_BASE_URL: 'https://resource.services.ai.azure.com/openai/v1',
		MAGPIE_MODEL: 'chat-deployment',
		MAGPIE_API_KEY: 'must-not-leak',
		LARKY_MAI_BASE_URL: 'https://larky.example.com/mai',
		LARKY_API_KEY: 'lky_test_secret',
		AZURE_OPENAI_DEPLOYMENT: 'voice-deployment',
		AZURE_OPENAI_API_KEY: 'must-not-leak-mai',
	})
	assert.equal(config.authMode, 'managed-identity')
	assert.equal(config.chat.authMode, 'managed-identity')
	assert.equal(config.chat.apiKey, '')
	assert.equal(config.mai.baseUrl, 'https://larky.example.com/mai')
	assert.equal(config.mai.apiKey, 'lky_test_secret')
	assert.equal(config.mai.deployment, '')

	assert.throws(
		() =>
			loadAiConfig({
				MICO_AI_AUTH_MODE: 'managed-identity',
				AZURE_CLIENT_ID: '11111111-1111-1111-1111-111111111111',
				MAGPIE_BASE_URL: 'http://resource.services.ai.azure.com/openai/v1',
				MAGPIE_MODEL: 'chat-deployment',
			}),
		/MAGPIE_BASE_URL must use an allowed Azure AI HTTPS resource host/,
	)
	assert.throws(
		() =>
			loadAiConfig({
				MICO_AI_AUTH_MODE: 'managed-identity',
				AZURE_CLIENT_ID: '11111111-1111-1111-1111-111111111111',
				MAGPIE_BASE_URL: 'https://resource.example/openai/v1',
				MAGPIE_MODEL: 'chat-deployment',
			}),
		/MAGPIE_BASE_URL must use an allowed Azure AI HTTPS resource host/,
	)
	assert.throws(
		() =>
			loadAiConfig({
				MICO_AI_AUTH_MODE: 'managed-identity',
				AZURE_CLIENT_ID: 'not-a-guid',
				MAGPIE_BASE_URL: 'https://resource.services.ai.azure.com/openai/v1',
				MAGPIE_MODEL: 'chat-deployment',
			}),
		/AZURE_CLIENT_ID must be a GUID/,
	)
})

test('managed identity requires explicit identity and deployment settings', () => {
	assert.throws(
		() => loadAiConfig({ MICO_AI_AUTH_MODE: 'managed-identity' }),
		/AZURE_CLIENT_ID is required/,
	)
	assert.throws(
		() => loadAiConfig({ MICO_AI_AUTH_MODE: 'managed-identity', AZURE_CLIENT_ID: 'invalid' }),
		/AZURE_CLIENT_ID must be a GUID/,
	)
	assert.throws(
		() =>
			loadAiConfig({
				MICO_AI_AUTH_MODE: 'managed-identity',
				AZURE_CLIENT_ID: '11111111-1111-1111-1111-111111111111',
			}),
		/MAGPIE_BASE_URL and MAGPIE_MODEL are required/,
	)
	assert.equal(validateLarkyMaiBaseUrl('http://127.0.0.1:37071/mai/'), 'http://127.0.0.1:37071/mai')
	assert.equal(validateLarkyMaiBaseUrl('http://localhost:37071/mai/'), 'http://localhost:37071/mai')
	assert.equal(validateLarkyMaiBaseUrl('http://[::1]:37071/mai'), 'http://[::1]:37071/mai')
	assert.equal(
		validateLarkyMaiBaseUrl('https://larky.example.com/mai/'),
		'https://larky.example.com/mai',
	)
	assert.deepEqual(
		loadAiConfig({
			MICO_MOSS_ENABLED: 'false',
			MOSS_REALTIME_URL: 'invalid',
			MOSS_API_KEY: 'invalid\r\n',
		}).moss,
		{ url: '', apiKey: '' },
	)
})

test('invalid configuration fails without including credential-bearing values', () => {
	for (const [name, value] of [
		['MICO_RUNTIME', 'unknown'],
		['MAGPIE_LECTURE_REASONING', 'extreme'],
		['MAGPIE_CHAT_REASONING', 'turbo'],
		['MAGPIE_BASE_URL', 'https://user:private-value@gateway.example/v1'],
		['MAGPIE_BASE_URL', 'https://gateway.example/v1?token=private-value'],
		['MAGPIE_BASE_URL', 'file:///private-value'],
		['AZURE_OPENAI_ENDPOINT', '/private-value'],
		['LARKY_MAI_BASE_URL', 'http://larky.example.com/private-value'],
		['LARKY_MAI_BASE_URL', 'https://user:private-value@larky.example.com/mai'],
		['LARKY_MAI_BASE_URL', 'https://larky.example.com/mai?token=private-value'],
		['LARKY_MAI_BASE_URL', 'https://169.254.169.254/private-value'],
		['LARKY_MAI_BASE_URL', 'https://[::ffff:169.254.169.254]/private-value'],
		['LARKY_MAI_BASE_URL', 'https://[fe80::1]/private-value'],
		['LARKY_MAI_BASE_URL', 'https://[fd00:ec2::254]/private-value'],
		['LARKY_MAI_BASE_URL', 'https://metadata.google.internal/private-value'],
		['LARKY_MAI_BASE_URL', 'https://100.100.100.200/private-value'],
		['LARKY_MAI_BASE_URL', 'https://0.0.0.0/private-value'],
		['LARKY_MAI_BASE_URL', 'ftp://larky.example.com/private-value'],
		['LARKY_API_KEY', 'private-value\r\n'],
		['MOSS_REALTIME_URL', 'http://voice.example'],
		['MAGPIE_API_KEY', 'private-value\r\nAuthorization: other'],
		['AZURE_OPENAI_API_KEY', 'private-value\n'],
		['MOSS_API_KEY', 'private-value\r'],
	]) {
		assert.throws(
			() => loadAiConfig({ [name]: value }),
			(error: unknown) => {
				assert.ok(error instanceof Error)
				assert.match(error.message, new RegExp(name))
				assert.equal(error.message.includes('private-value'), false)
				return true
			},
		)
	}
})

test('the standalone image script needs only its own environment configuration', () => {
	assert.deepEqual(
		loadImageConfig({
			MICO_RUNTIME: 'deploy',
			AZURE_OPENAI_ENDPOINT: 'https://images.example/prefix/v1/',
			AZURE_OPENAI_API_KEY: 'image-test-secret',
			AZURE_OPENAI_IMAGE_MODEL: 'image-deployment',
		}),
		{
			endpoint: 'https://images.example/prefix/v1',
			apiKey: 'image-test-secret',
			model: 'image-deployment',
		},
	)
	assert.equal(
		loadImageConfig({ AZURE_OPENAI_ENDPOINT: 'https://resource.openai.azure.com/' }).endpoint,
		'https://resource.openai.azure.com',
	)
})
