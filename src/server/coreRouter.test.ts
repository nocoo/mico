import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadRuntimeConfig } from '../shared/runtime.ts'
import type { CanvasSnapshot } from '../shared/types.ts'
import type { WhiteboardSession } from '../shared/whiteboards.ts'
import { createMemoryBlobStore } from './blob.ts'
import { handleCoreBoardRequest, isCoreBoardPath, knownApiPath } from './coreRouter.ts'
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

		// Upload and read PNG image
		const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
		const uploadRes = await dispatchOrFail(
			new Request('https://mico.hexly.ai/api/images', {
				method: 'POST',
				headers: { 'Content-Type': 'image/png' },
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
				headers: { 'Content-Type': 'image/jpeg' },
				body: png,
			}),
		)
		assert.equal(badUpload.status, 415)

		assert.ok(broadcasts.length >= 2)
	} finally {
		whiteboards.close()
		await boards.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
