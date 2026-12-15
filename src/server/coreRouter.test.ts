import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { loadRuntimeConfig } from '../shared/runtime.ts'
import type { CanvasSnapshot } from '../shared/types.ts'
import type { WhiteboardSession } from '../shared/whiteboards.ts'
import { createMemoryBlobStore, imageBlobKey } from './blob.ts'
import {
	detectImageType,
	errorToResponse,
	handleCoreBoardRequest,
	isCoreBoardPath,
	knownApiPath,
	MAX_IMAGE_BYTES,
	MAX_JSON_BYTES,
	parseJsonBytes,
	readJsonRequest,
} from './coreRouter.ts'
import { createSqliteSql } from './sql-sqlite.ts'
import { CoreBoardStore, DEMO_TENANT } from './store-core.ts'
import { extractWhiteboardToken, type Membership, Whiteboards } from './whiteboards.ts'

test('isCoreBoardPath and knownApiPath classify routes cleanly', () => {
	assert.equal(isCoreBoardPath('/api/state'), true)
	assert.equal(isCoreBoardPath('/api/whiteboards/join'), true)
	assert.equal(isCoreBoardPath('/api/canvases/c1/permissions'), true)
	assert.equal(isCoreBoardPath('/api/canvases/c1/unknown'), false)
	assert.equal(isCoreBoardPath('/api/live'), false)
	assert.equal(knownApiPath('/api/live'), true)
	assert.equal(knownApiPath('/api/whiteboards/join'), true)
	assert.equal(knownApiPath('/api/unknown'), false)
})

test('handleCoreBoardRequest runs full demo board, canvas, permission, and image lifecycle over Web Request/Response', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'mico-core-router-'))
	const boards = new CoreBoardStore({
		sql: createSqliteSql(join(dir, 'board.sqlite')),
		blobs: createMemoryBlobStore(),
	})
	const whiteboards = new Whiteboards({ heartbeatIntervalMs: 0 })
	const runtimeConfig = loadRuntimeConfig({
		MICO_RUNTIME: 'deploy',
		MICO_AUTH_MODE: 'demo',
		MICO_AI_ENABLED: 'false',
	})
	const broadcasts: unknown[] = []

	const dispatch = async (request: Request): Promise<Response | null> => {
		const url = new URL(request.url)
		const membership: Membership | undefined = whiteboards.resolve(
			extractWhiteboardToken(request.headers.get('x-mico-whiteboard'), url),
			DEMO_TENANT.tenantId,
		)
		const tenantStore = boards.forTenant(DEMO_TENANT)
		const store = tenantStore.forDemoParticipant(() => whiteboards.demoActor(membership))
		return handleCoreBoardRequest(request, {
			runtimeConfig,
			store,
			whiteboards,
			membership,
			tenantId: DEMO_TENANT.tenantId,
			broadcast: (event) => broadcasts.push(event),
			corsOrigin: 'https://mico.hexly.ai',
			includePreviews: true,
		})
	}

	try {
		const nonBoard = await dispatch(new Request('https://mico.hexly.ai/api/live'))
		assert.equal(nonBoard, null)

		const dispatchOrFail = async (request: Request): Promise<Response> => {
			const response = await dispatch(request)
			assert.ok(response)
			return response
		}

		const joinPresenterRes = await dispatchOrFail(
			new Request('https://mico.hexly.ai/api/whiteboards/join', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					whiteboardid: 'demo',
					username: 'Alice',
					sharer: true,
					clientId: randomUUID(),
				}),
			}),
		)
		assert.equal(joinPresenterRes.status, 200)
		const presenter = (await joinPresenterRes.json()) as WhiteboardSession

		const joinGuestRes = await dispatchOrFail(
			new Request('https://mico.hexly.ai/api/whiteboards/join', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					whiteboardid: 'demo',
					username: 'Bob',
					sharer: false,
					clientId: randomUUID(),
				}),
			}),
		)
		const guest = (await joinGuestRes.json()) as WhiteboardSession

		// Guest cannot create canvas
		const guestCreateRes = await dispatchOrFail(
			new Request('https://mico.hexly.ai/api/canvases', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-Mico-Whiteboard': guest.token,
				},
				body: JSON.stringify({ name: 'Blocked' }),
			}),
		)
		assert.equal(guestCreateRes.status, 403)

		// Presenter creates & activates canvas
		const createRes = await dispatchOrFail(
			new Request('https://mico.hexly.ai/api/canvases', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-Mico-Whiteboard': presenter.token,
				},
				body: JSON.stringify({ name: 'CF Sketch', activate: true }),
			}),
		)
		assert.equal(createRes.status, 200)
		assert.equal(createRes.headers.get('access-control-allow-origin'), 'https://mico.hexly.ai')
		const created = (await createRes.json()) as CanvasSnapshot & { createdCanvasId: string }
		assert.equal(created.activeCanvasId, created.createdCanvasId)

		// Guest edits shape with presenter membership
		const opRes = await dispatchOrFail(
			new Request('https://mico.hexly.ai/api/operations', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-Mico-Whiteboard': guest.token,
				},
				body: JSON.stringify({
					expectedRevision: 0,
					operations: [
						{
							type: 'create',
							shape: {
								id: 'rect-1',
								type: 'rectangle',
								x: 10,
								y: 20,
								w: 100,
								h: 60,
								color: '#000000',
							},
						},
					],
				}),
			}),
		)
		assert.equal(opRes.status, 200)

		// Unauthenticated demo image upload is rejected before reading bytes
		const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
		const unauthUploadRes = await dispatchOrFail(
			new Request('https://mico.hexly.ai/api/images', {
				method: 'POST',
				headers: { 'Content-Type': 'image/png' },
				body: png,
			}),
		)
		assert.equal(unauthUploadRes.status, 403)
		assert.equal(
			((await unauthUploadRes.json()) as { error: string }).error,
			'DEMO_SESSION_REQUIRED',
		)

		// Upload and read PNG image with a valid demo membership
		const uploadRes = await dispatchOrFail(
			new Request('https://mico.hexly.ai/api/images', {
				method: 'POST',
				headers: {
					'Content-Type': 'image/png',
					'X-Mico-Whiteboard': guest.token,
				},
				body: png,
			}),
		)
		assert.equal(uploadRes.status, 200)
		const { id: imageId } = (await uploadRes.json()) as { id: string }

		const getImageRes = await dispatchOrFail(
			new Request(`https://mico.hexly.ai/api/images/${imageId}`),
		)
		assert.equal(getImageRes.status, 200)
		assert.equal(getImageRes.headers.get('cache-control'), 'private, no-store')
		assert.equal(getImageRes.headers.get('x-content-type-options'), 'nosniff')
		assert.deepEqual(new Uint8Array(await getImageRes.arrayBuffer()), png)

		// Reject MIME mismatch
		const badUpload = await dispatchOrFail(
			new Request('https://mico.hexly.ai/api/images', {
				method: 'POST',
				headers: {
					'Content-Type': 'image/jpeg',
					'X-Mico-Whiteboard': guest.token,
				},
				body: png,
			}),
		)
		assert.equal(badUpload.status, 415)

		// Presenter grants permissions, reads state/board/canvases, renames, switches, and deletes canvas
		const participantId = presenter.member.participantId as string
		const permRes = await dispatchOrFail(
			new Request(`https://mico.hexly.ai/api/canvases/${created.createdCanvasId}/permissions`, {
				method: 'PUT',
				headers: {
					'Content-Type': 'application/json',
					'X-Mico-Whiteboard': presenter.token,
				},
				body: JSON.stringify({ participantId, allowed: true }),
			}),
		)
		assert.equal(permRes.status, 200)

		assert.equal((await dispatchOrFail(new Request('https://mico.hexly.ai/api/state'))).status, 200)
		assert.equal((await dispatchOrFail(new Request('https://mico.hexly.ai/api/board'))).status, 200)
		assert.equal(
			(await dispatchOrFail(new Request('https://mico.hexly.ai/api/canvases'))).status,
			200,
		)
		assert.equal(
			(
				await dispatchOrFail(
					new Request(`https://mico.hexly.ai/api/canvases/${created.createdCanvasId}`),
				)
			).status,
			200,
		)

		const renameRes = await dispatchOrFail(
			new Request(`https://mico.hexly.ai/api/canvases/${created.createdCanvasId}`, {
				method: 'PATCH',
				headers: {
					'Content-Type': 'application/json',
					'X-Mico-Whiteboard': presenter.token,
				},
				body: JSON.stringify({ name: 'Renamed' }),
			}),
		)
		assert.equal(renameRes.status, 200)

		const activateRes = await dispatchOrFail(
			new Request('https://mico.hexly.ai/api/active-canvas', {
				method: 'PUT',
				headers: {
					'Content-Type': 'application/json',
					'X-Mico-Whiteboard': presenter.token,
				},
				body: JSON.stringify({ id: created.createdCanvasId }),
			}),
		)
		assert.equal(activateRes.status, 200)

		const deleteRes = await dispatchOrFail(
			new Request(`https://mico.hexly.ai/api/canvases/${created.createdCanvasId}`, {
				method: 'DELETE',
				headers: { 'X-Mico-Whiteboard': presenter.token },
			}),
		)
		assert.equal(deleteRes.status, 200)

		// 405 Method Not Allowed & validation branches
		const methodChecks: Array<[string, string]> = [
			['/api/whiteboards/join', 'GET'],
			['/api/state', 'POST'],
			['/api/board', 'POST'],
			['/api/images', 'GET'],
			[`/api/images/${imageId}`, 'POST'],
			['/api/canvases', 'DELETE'],
			[`/api/canvases/${created.createdCanvasId}`, 'POST'],
			[`/api/canvases/${created.createdCanvasId}/permissions`, 'GET'],
			['/api/active-canvas', 'GET'],
			['/api/operations', 'GET'],
		]
		for (const [path, method] of methodChecks) {
			const res = await dispatchOrFail(new Request(`https://mico.hexly.ai${path}`, { method }))
			assert.equal(res.status, 405, `${method} ${path}`)
		}

		// Missing image 404, unsupported content-type 415, corrupt image signature 415
		assert.equal(
			(
				await dispatchOrFail(
					new Request('https://mico.hexly.ai/api/images/00000000-0000-4000-8000-000000000000'),
				)
			).status,
			404,
		)
		assert.equal(
			(
				await dispatchOrFail(
					new Request('https://mico.hexly.ai/api/images', {
						method: 'POST',
						headers: {
							'Content-Type': 'text/plain',
							'X-Mico-Whiteboard': guest.token,
						},
						body: png,
					}),
				)
			).status,
			415,
		)
		assert.equal(
			(
				await dispatchOrFail(
					new Request('https://mico.hexly.ai/api/images', {
						method: 'POST',
						headers: {
							'Content-Type': 'image/png',
							'X-Mico-Whiteboard': guest.token,
						},
						body: new Uint8Array([1, 2, 3, 4]),
					}),
				)
			).status,
			415,
		)

		// Validation 400s
		assert.equal(
			(
				await dispatchOrFail(
					new Request('https://mico.hexly.ai/api/canvases', {
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							'X-Mico-Whiteboard': presenter.token,
						},
						body: '[]',
					}),
				)
			).status,
			400,
		)
		assert.equal(
			(
				await dispatchOrFail(
					new Request('https://mico.hexly.ai/api/canvases', {
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							'X-Mico-Whiteboard': presenter.token,
						},
						body: JSON.stringify({ activate: 'yes' }),
					}),
				)
			).status,
			400,
		)
		assert.equal(
			(
				await dispatchOrFail(
					new Request('https://mico.hexly.ai/api/active-canvas', {
						method: 'PUT',
						headers: {
							'Content-Type': 'application/json',
							'X-Mico-Whiteboard': presenter.token,
						},
						body: JSON.stringify({ id: 123 }),
					}),
				)
			).status,
			400,
		)
		assert.equal(
			(
				await dispatchOrFail(
					new Request(`https://mico.hexly.ai/api/canvases/${created.createdCanvasId}/permissions`, {
						method: 'PUT',
						headers: {
							'Content-Type': 'application/json',
							'X-Mico-Whiteboard': presenter.token,
						},
						body: JSON.stringify({ participantId: 123, allowed: true }),
					}),
				)
			).status,
			400,
		)

		assert.ok(broadcasts.length >= 2)
	} finally {
		whiteboards.close()
		await boards.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('coreRouter helpers validate signatures, body limits, JSON parsing, non-demo permissions, and 500 fallback', async () => {
	assert.equal(detectImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
	assert.equal(detectImageType(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61])), 'image/gif')
	assert.equal(detectImageType(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), 'image/gif')
	assert.equal(
		detectImageType(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])),
		'image/webp',
	)
	assert.equal(detectImageType(new Uint8Array([1, 2, 3])), undefined)

	assert.equal(parseJsonBytes(new Uint8Array(0)), undefined)
	assert.throws(() => parseJsonBytes(new TextEncoder().encode('{bad json')))

	await assert.rejects(() =>
		readJsonRequest(
			new Request('https://mico.hexly.ai/api/operations', {
				method: 'POST',
				headers: { 'Content-Length': String(MAX_IMAGE_BYTES + 1) },
				body: 'x',
			}),
		),
	)

	const hugeNonRestore = new Uint8Array(MAX_JSON_BYTES + 8)
	hugeNonRestore.fill(0x20)
	hugeNonRestore.set(new TextEncoder().encode('{"operations":[]}'), 0)
	await assert.rejects(() =>
		readJsonRequest(
			new Request('https://mico.hexly.ai/api/operations', {
				method: 'POST',
				body: hugeNonRestore,
			}),
			true,
		),
	)

	const hugeRestore = JSON.stringify({
		expectedRevision: 0,
		operations: [{ type: 'restore', shape: { id: '1' }, index: 0 }],
	}).padEnd(MAX_JSON_BYTES + 64, ' ')
	const parsedRestore = (await readJsonRequest(
		new Request('https://mico.hexly.ai/api/operations', {
			method: 'POST',
			body: hugeRestore,
		}),
		true,
	)) as { expectedRevision: number }
	assert.equal(parsedRestore.expectedRevision, 0)

	const nonDemoDir = mkdtempSync(join(tmpdir(), 'mico-core-nondemo-'))
	const boards = new CoreBoardStore({ sql: createSqliteSql(join(nonDemoDir, 'board.sqlite')) })
	const whiteboards = new Whiteboards({ heartbeatIntervalMs: 0 })
	try {
		const res = await handleCoreBoardRequest(
			new Request('https://mico.hexly.ai/api/canvases/main/permissions', { method: 'PUT' }),
			{
				runtimeConfig: loadRuntimeConfig({ MICO_AUTH_MODE: 'none' }),
				store: boards.forTenant(DEMO_TENANT),
				whiteboards,
				membership: undefined,
				tenantId: 'local',
				broadcast: () => undefined,
				includePreviews: true,
			},
		)
		assert.equal(res?.status, 404)
	} finally {
		whiteboards.close()
		await boards.close()
		rmSync(nonDemoDir, { recursive: true, force: true })
	}

	const prevError = console.error
	console.error = () => undefined
	try {
		const errRes = errorToResponse(new Error('unexpected failure'), 'https://mico.hexly.ai')
		assert.equal(errRes.status, 500)
		assert.deepEqual(await errRes.json(), {
			error: 'INTERNAL_ERROR',
			message: 'Internal server error',
		})
	} finally {
		console.error = prevError
	}
})

test('demo image uploads enforce membership, owner/tenant quotas, attachment ownership, and short TTL cleanup', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'mico-image-lifecycle-'))
	let now = Date.parse('2026-12-15T10:00:00.000Z')
	const blobs = createMemoryBlobStore()
	const boards = new CoreBoardStore({
		sql: createSqliteSql(join(dir, 'board.sqlite')),
		blobs,
		imagePolicy: {
			unattachedTtlMs: 60_000,
			maxOwnerImages: 2,
			maxOwnerBytes: 40,
			maxTenantImages: 3,
			maxTenantBytes: 70,
			now: () => now,
		},
	})
	const whiteboards = new Whiteboards({ heartbeatIntervalMs: 0 })
	const runtimeConfig = loadRuntimeConfig({
		MICO_RUNTIME: 'deploy',
		MICO_AUTH_MODE: 'demo',
		MICO_AI_ENABLED: 'false',
	})

	const dispatch = async (request: Request): Promise<Response> => {
		const url = new URL(request.url)
		let membership: Membership | undefined
		try {
			membership = whiteboards.resolve(
				extractWhiteboardToken(request.headers.get('x-mico-whiteboard'), url),
				DEMO_TENANT.tenantId,
			)
		} catch (error) {
			return errorToResponse(error)
		}
		const tenantStore = boards.forTenant(DEMO_TENANT)
		const store = tenantStore.forDemoParticipant(() => whiteboards.demoActor(membership))
		const response = await handleCoreBoardRequest(request, {
			runtimeConfig,
			store,
			whiteboards,
			membership,
			tenantId: DEMO_TENANT.tenantId,
			broadcast: () => undefined,
			includePreviews: true,
		})
		assert.ok(response)
		return response
	}

	const joinRoom = async (whiteboardid: string, username: string, sharer: boolean) => {
		const res = await dispatch(
			new Request('https://mico.hexly.ai/api/whiteboards/join', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					whiteboardid,
					username,
					sharer,
					clientId: randomUUID(),
				}),
			}),
		)
		assert.equal(res.status, 200)
		return (await res.json()) as WhiteboardSession
	}

	const makePng = (extraBytes: number) => {
		const header = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
		const out = new Uint8Array(header.length + extraBytes)
		out.set(header, 0)
		return out
	}

	try {
		const alice = await joinRoom('demo', 'Alice', true)
		const bob = await joinRoom('demo', 'Bob', false)
		const nonDemo = await joinRoom('other-room', 'Mallory', false)
		const png16 = makePng(8) // 16 bytes

		// Missing token, unknown token, and non-demo room token must all be rejected
		assert.equal(
			(
				await dispatch(
					new Request('https://mico.hexly.ai/api/images', {
						method: 'POST',
						headers: { 'Content-Type': 'image/png' },
						body: png16,
					}),
				)
			).status,
			403,
		)
		assert.equal(
			(
				await dispatch(
					new Request('https://mico.hexly.ai/api/images', {
						method: 'POST',
						headers: { 'Content-Type': 'image/png', 'X-Mico-Whiteboard': 'invalid-token' },
						body: png16,
					}),
				)
			).status,
			401,
		)
		assert.equal(
			(
				await dispatch(
					new Request('https://mico.hexly.ai/api/images', {
						method: 'POST',
						headers: { 'Content-Type': 'image/png', 'X-Mico-Whiteboard': nonDemo.token },
						body: png16,
					}),
				)
			).status,
			403,
		)
		assert.equal((await boards.sql.all<{ id: string }>('SELECT id FROM image_assets')).length, 0)

		// Alice uploads image 1 (16 bytes) -> persisted with owner_id, attached=0, expires_at
		const aliceUpload1 = await dispatch(
			new Request('https://mico.hexly.ai/api/images', {
				method: 'POST',
				headers: { 'Content-Type': 'image/png', 'X-Mico-Whiteboard': alice.token },
				body: png16,
			}),
		)
		assert.equal(aliceUpload1.status, 200)
		const { id: aliceImg1 } = (await aliceUpload1.json()) as { id: string }

		const meta1 = await boards.sql.get<{
			owner_id: string
			attached: number
			expires_at: string | null
			size: number
		}>('SELECT owner_id, attached, expires_at, size FROM image_assets WHERE id = ?', [aliceImg1])
		assert.equal(meta1?.owner_id, alice.member.participantId)
		assert.equal(meta1?.attached, 0)
		assert.equal(meta1?.expires_at, new Date(now + 60_000).toISOString())
		assert.equal(meta1?.size, 16)
		assert.equal(await boards.forTenant(DEMO_TENANT).nextUnattachedImageExpiry(), now + 60_000)

		// Bob cannot attach Alice's unattached image
		const hijackRes = await dispatch(
			new Request('https://mico.hexly.ai/api/operations', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'X-Mico-Whiteboard': bob.token },
				body: JSON.stringify({
					operations: [
						{
							type: 'create',
							shape: {
								id: 'hijack-img',
								type: 'image',
								x: 0,
								y: 0,
								w: 100,
								h: 100,
								color: '#000000',
								imageId: aliceImg1,
							},
						},
					],
				}),
			}),
		)
		assert.equal(hijackRes.status, 403)
		assert.equal(((await hijackRes.json()) as { error: string }).error, 'IMAGE_OWNER_MISMATCH')

		// Alice attaches image 1 -> attached=1, expires_at=NULL
		const attachRes = await dispatch(
			new Request('https://mico.hexly.ai/api/operations', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'X-Mico-Whiteboard': alice.token },
				body: JSON.stringify({
					operations: [
						{
							type: 'create',
							shape: {
								id: 'alice-img-shape',
								type: 'image',
								x: 0,
								y: 0,
								w: 100,
								h: 100,
								color: '#000000',
								imageId: aliceImg1,
							},
						},
					],
				}),
			}),
		)
		assert.equal(attachRes.status, 200)
		const metaAttached = await boards.sql.get<{ attached: number; expires_at: string | null }>(
			'SELECT attached, expires_at FROM image_assets WHERE id = ?',
			[aliceImg1],
		)
		assert.equal(metaAttached?.attached, 1)
		assert.equal(metaAttached?.expires_at, null)
		assert.equal(await boards.forTenant(DEMO_TENANT).nextUnattachedImageExpiry(), undefined)

		// Owner byte quota: Alice already uses 16 bytes; a 25-byte image (total 41 > 40) is rejected
		const aliceTooBig = await dispatch(
			new Request('https://mico.hexly.ai/api/images', {
				method: 'POST',
				headers: { 'Content-Type': 'image/png', 'X-Mico-Whiteboard': alice.token },
				body: makePng(17),
			}),
		)
		assert.equal(aliceTooBig.status, 429)
		assert.equal(((await aliceTooBig.json()) as { error: string }).error, 'IMAGE_QUOTA_EXCEEDED')

		// Alice uploads image 2 (16 bytes, unattached -> total 2 images, 32 bytes)
		const aliceUpload2 = await dispatch(
			new Request('https://mico.hexly.ai/api/images', {
				method: 'POST',
				headers: { 'Content-Type': 'image/png', 'X-Mico-Whiteboard': alice.token },
				body: png16,
			}),
		)
		assert.equal(aliceUpload2.status, 200)
		const { id: aliceImg2 } = (await aliceUpload2.json()) as { id: string }

		// Owner object count quota: Alice's 3rd image (> maxOwnerImages=2) is rejected
		const aliceThird = await dispatch(
			new Request('https://mico.hexly.ai/api/images', {
				method: 'POST',
				headers: { 'Content-Type': 'image/png', 'X-Mico-Whiteboard': alice.token },
				body: makePng(0),
			}),
		)
		assert.equal(aliceThird.status, 429)

		// Bob uploads 1 image (16 bytes -> tenant now has 3 images, 48 bytes)
		const bobUpload1 = await dispatch(
			new Request('https://mico.hexly.ai/api/images', {
				method: 'POST',
				headers: { 'Content-Type': 'image/png', 'X-Mico-Whiteboard': bob.token },
				body: png16,
			}),
		)
		assert.equal(bobUpload1.status, 200)
		const { id: bobImg1 } = (await bobUpload1.json()) as { id: string }

		// Global tenant object quota: Bob's 2nd image would make 4 > maxTenantImages=3 -> rejected
		const tenantQuotaHit = await dispatch(
			new Request('https://mico.hexly.ai/api/images', {
				method: 'POST',
				headers: { 'Content-Type': 'image/png', 'X-Mico-Whiteboard': bob.token },
				body: makePng(0),
			}),
		)
		assert.equal(tenantQuotaHit.status, 429)
		assert.equal(((await tenantQuotaHit.json()) as { error: string }).error, 'IMAGE_QUOTA_EXCEEDED')

		// Advance clock past short TTL (60s): unattached aliceImg2 and bobImg1 expire, attached aliceImg1 stays!
		now += 61_000

		// Reading expired unattached aliceImg2 cleans up SQL + blob and returns 404
		const expiredGet = await dispatch(new Request(`https://mico.hexly.ai/api/images/${aliceImg2}`))
		assert.equal(expiredGet.status, 404)
		assert.equal(await blobs.get(imageBlobKey(DEMO_TENANT.tenantId, aliceImg2)), undefined)

		// Attached aliceImg1 survives past TTL
		const attachedGet = await dispatch(new Request(`https://mico.hexly.ai/api/images/${aliceImg1}`))
		assert.equal(attachedGet.status, 200)

		// Trying to attach expired unattached bobImg1 fails with 400 and cleans up bobImg1
		const attachExpired = await dispatch(
			new Request('https://mico.hexly.ai/api/operations', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'X-Mico-Whiteboard': bob.token },
				body: JSON.stringify({
					operations: [
						{
							type: 'create',
							shape: {
								id: 'bob-expired-shape',
								type: 'image',
								x: 200,
								y: 0,
								w: 100,
								h: 100,
								color: '#000000',
								imageId: bobImg1,
							},
						},
					],
				}),
			}),
		)
		assert.equal(attachExpired.status, 400)
		assert.equal(((await attachExpired.json()) as { error: string }).error, 'MISSING_IMAGE_ASSET')

		// Explicit alarm/periodic prune cleans up any remaining expired unattached images and restores quota
		const bobUploadAfterExpiry = await dispatch(
			new Request('https://mico.hexly.ai/api/images', {
				method: 'POST',
				headers: { 'Content-Type': 'image/png', 'X-Mico-Whiteboard': bob.token },
				body: png16,
			}),
		)
		assert.equal(bobUploadAfterExpiry.status, 200)
		const { id: bobImg2 } = (await bobUploadAfterExpiry.json()) as { id: string }

		now += 61_000
		const pruned = await boards.pruneExpiredImages()
		assert.equal(pruned, 1)
		assert.equal(await blobs.get(imageBlobKey(DEMO_TENANT.tenantId, bobImg2)), undefined)
		assert.equal(
			(await boards.sql.all<{ id: string }>('SELECT id FROM image_assets')).map((r) => r.id).length,
			1,
		)
	} finally {
		whiteboards.close()
		await boards.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('CoreBoardStore upgrades pre-existing SQLite image_assets schema in place', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'mico-image-upgrade-'))
	const dbPath = join(dir, 'board.sqlite')
	const existingId = randomUUID()
	const legacyDb = new DatabaseSync(dbPath)
	legacyDb.exec(`
		CREATE TABLE tenants (
			id TEXT PRIMARY KEY,
			active_canvas_id TEXT,
			state_version INTEGER NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE TABLE canvases (
			tenant_id TEXT NOT NULL,
			id TEXT NOT NULL,
			name TEXT NOT NULL,
			revision INTEGER NOT NULL,
			shapes TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (tenant_id, id)
		);
		CREATE TABLE image_assets (
			tenant_id TEXT NOT NULL,
			id TEXT NOT NULL,
			content_type TEXT NOT NULL,
			bytes BLOB,
			size INTEGER NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY (tenant_id, id)
		);
	`)
	legacyDb
		.prepare(
			'INSERT INTO image_assets (tenant_id, id, content_type, bytes, size, created_at) VALUES (?, ?, ?, ?, ?, ?)',
		)
		.run(
			'demo',
			existingId,
			'image/png',
			new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			8,
			'2026-01-01T00:00:00.000Z',
		)
	legacyDb.close()

	let now = Date.parse('2026-12-15T10:00:00.000Z')
	const boards = new CoreBoardStore({
		sql: createSqliteSql(dbPath),
		imagePolicy: { unattachedTtlMs: 1_000, now: () => now },
	})
	try {
		const store = boards.forTenant(DEMO_TENANT)
		// Legacy row is preserved as attached=1 and survives past TTL
		now += 10_000
		assert.equal(await store.pruneExpiredImages(), 0)
		const legacyAsset = await store.getImage(existingId)
		assert.ok(legacyAsset)
		assert.equal(legacyAsset.contentType, 'image/png')

		// New unattached upload still expires normally
		const freshId = await store.saveImage(
			new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			'image/png',
		)
		now += 2_000
		assert.equal(await store.pruneExpiredImages(), 1)
		assert.equal(await store.getImage(freshId), undefined)
	} finally {
		await boards.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
