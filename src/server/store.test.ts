import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { Sql, SqlTransaction, SqlTransactionOptions } from './sql.ts'
import { createSqliteSql } from './sql-sqlite.ts'
import { BoardStore, LOCAL_TENANT, OperationError } from './store.ts'

test('operations are atomic and delete cascades connectors', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const dbPath = join(directory, 'nested', 'board.sqlite')
	const board = new BoardStore(dbPath)
	const store = board.forTenant(LOCAL_TENANT)

	try {
		const created = await store.apply({
			operations: [
				{
					type: 'create',
					shape: { id: 'a', type: 'rectangle', x: 1, y: 2, w: 30, h: 40, color: '#123456' },
				},
				{
					type: 'create',
					shape: { id: 'b', type: 'ellipse', x: 100, y: 0, w: 10, h: 10, color: '#000000' },
				},
				{
					type: 'create',
					shape: { id: 'c', type: 'connector', from: 'a', to: 'b', color: '#654321' },
				},
			],
		})
		assert.equal(created.revision, 1)
		assert.equal(created.shapes.length, 3)

		await assert.rejects(
			async () =>
				await store.apply({
					operations: [
						{
							type: 'create',
							shape: { id: 'd', type: 'ellipse', x: 0, y: 0, w: 10, h: 10, color: '#000000' },
						},
						{ type: 'update', id: 'missing', patch: { x: 5 } },
					],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 404,
		)
		assert.deepEqual(
			(await store.getBoard()).shapes.map((shape) => shape.id),
			['a', 'b', 'c'],
		)

		await assert.rejects(
			async () => await store.apply({ operations: [], expectedRevision: 0 }),
			(error: unknown) => error instanceof OperationError && error.status === 409,
		)

		await assert.rejects(
			async () =>
				await store.apply({
					operations: [
						{
							type: 'create',
							shape: { id: 'self', type: 'connector', from: 'a', to: 'a', color: '#123456' },
						},
					],
				}),
		)
		const deleted = await store.apply({
			operations: [
				{ type: 'delete', id: 'a' },
				{ type: 'delete', id: 'c' },
				{ type: 'delete', id: 'b' },
			],
		})
		assert.equal(deleted.revision, 2)
		assert.deepEqual(deleted.shapes, [])
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('lines can point in any direction while other shapes require non-negative sizes and valid colors', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const board = new BoardStore(join(directory, 'board.sqlite'))
	const store = board.forTenant(LOCAL_TENANT)
	try {
		const line = { id: 'line', type: 'line', x: 10, y: 10, w: -20, h: -30, color: '#123456' }
		await store.apply({ operations: [{ type: 'create', shape: line }] })
		await store.apply({ operations: [{ type: 'update', id: 'line', patch: { w: -50 } }] })
		await assert.rejects(
			async () =>
				await store.apply({
					operations: [{ type: 'create', shape: { ...line, id: 'rect', type: 'rectangle' } }],
				}),
		)
		await assert.rejects(
			async () =>
				await store.apply({
					operations: [{ type: 'update', id: 'line', patch: { color: 'invalid' } }],
				}),
		)
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('multiple stores on one database do not overwrite each other', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const dbPath = join(directory, 'board.sqlite')
	const firstBoard = new BoardStore(dbPath)
	const first = firstBoard.forTenant(LOCAL_TENANT)
	const secondBoard = new BoardStore(dbPath)
	const second = secondBoard.forTenant(LOCAL_TENANT)
	try {
		const shape = { id: 'a', type: 'rectangle', x: 0, y: 0, w: 100, h: 40, color: '#123456' }
		await first.apply({ operations: [{ type: 'create', shape }] })
		await assert.rejects(
			async () =>
				await second.apply({
					expectedRevision: 0,
					operations: [{ type: 'create', shape: { ...shape, id: 'b' } }],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 409,
		)
		await second.apply({ operations: [{ type: 'create', shape: { ...shape, id: 'b' } }] })
		assert.deepEqual(
			(await first.getBoard()).shapes.map((item) => item.id),
			['a', 'b'],
		)
	} finally {
		await firstBoard.close()
		await secondBoard.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('board persists in sqlite', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const dbPath = join(directory, 'board.sqlite')
	let board = new BoardStore(dbPath)
	let store = board.forTenant(LOCAL_TENANT)

	try {
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: {
						id: 'text',
						type: 'text',
						x: 3,
						y: 4,
						w: 100,
						h: 20,
						color: '#ffffff',
						text: 'hello',
					},
				},
			],
		})
		await board.close()
		board = new BoardStore(dbPath)
		store = board.forTenant(LOCAL_TENANT)
		assert.deepEqual(await store.getBoard(), {
			revision: 1,
			shapes: [
				{ id: 'text', type: 'text', x: 3, y: 4, w: 100, h: 20, color: '#ffffff', text: 'hello' },
			],
		})
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('note labels persist and only apply to note shapes', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const dbPath = join(directory, 'board.sqlite')
	let board = new BoardStore(dbPath)
	let store = board.forTenant(LOCAL_TENANT)
	try {
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: {
						id: 'note',
						type: 'note',
						x: 10,
						y: 20,
						w: 200,
						h: 130,
						color: '#fff8d4',
						text: 'Follow up',
						label: 'Action',
					},
				},
			],
		})
		await store.apply({
			operations: [{ type: 'update', id: 'note', patch: { label: 'Resolved' } }],
		})
		await board.close()
		board = new BoardStore(dbPath)
		store = board.forTenant(LOCAL_TENANT)
		const persisted = (await store.getBoard()).shapes[0]
		assert.equal(persisted?.type === 'connector' ? undefined : persisted?.label, 'Resolved')
		await assert.rejects(
			async () =>
				await store.apply({
					operations: [
						{
							type: 'create',
							shape: {
								id: 'box',
								type: 'rectangle',
								x: 0,
								y: 0,
								w: 100,
								h: 80,
								color: '#00a2e1',
								label: 'Invalid',
							},
						},
					],
				}),
		)
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('action cards persist stable items and set_action_done is guarded and item-scoped', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const dbPath = join(directory, 'board.sqlite')
	let board = new BoardStore(dbPath)
	let store = board.forTenant(LOCAL_TENANT)
	try {
		const card = {
			id: 'actions',
			type: 'actions' as const,
			x: 20,
			y: 30,
			w: 360,
			h: 180,
			color: '#00a2e1',
			title: 'Next steps',
			items: [
				{ id: 'follow-up', text: 'Follow up', done: false },
				{ id: 'review', text: 'Review results', done: true },
			],
		}
		const created = await store.apply({ operations: [{ type: 'create', shape: card }] })
		await assert.rejects(
			async () =>
				await store.apply({
					operations: [{ type: 'set_action_done', id: 'actions', itemId: 'follow-up', done: true }],
				}),
			/expectedRevision/,
		)
		const changed = await store.apply({
			expectedRevision: created.revision,
			operations: [{ type: 'set_action_done', id: 'actions', itemId: 'follow-up', done: true }],
		})
		assert.deepEqual(changed.shapes[0].type === 'actions' ? changed.shapes[0].items : [], [
			{ id: 'follow-up', text: 'Follow up', done: true },
			{ id: 'review', text: 'Review results', done: true },
		])
		await assert.rejects(
			async () =>
				await store.apply({
					expectedRevision: created.revision,
					operations: [{ type: 'set_action_done', id: 'actions', itemId: 'review', done: false }],
				}),
			(error: unknown) => error instanceof OperationError && error.code === 'REVISION_CONFLICT',
		)
		await assert.rejects(
			async () =>
				await store.apply({
					expectedRevision: changed.revision,
					operations: [{ type: 'set_action_done', id: 'actions', itemId: 'missing', done: true }],
				}),
		)
		await board.close()
		board = new BoardStore(dbPath)
		store = board.forTenant(LOCAL_TENANT)
		assert.deepEqual(await store.getBoard(), changed)
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('action cards reject malformed and duplicate item ids atomically', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const board = new BoardStore(join(directory, 'board.sqlite'))
	const store = board.forTenant(LOCAL_TENANT)
	try {
		const shape = {
			id: 'actions',
			type: 'actions',
			x: 0,
			y: 0,
			w: 300,
			h: 160,
			color: '#00a2e1',
			title: 'Actions',
			items: [{ id: 'one', text: 'One', done: false }],
		}
		await store.apply({ operations: [{ type: 'create', shape }] })
		const before = await store.getBoard()
		for (const patch of [
			{ title: '' },
			{
				items: [
					{ id: 'duplicate', text: 'One', done: false },
					{ id: 'duplicate', text: 'Two', done: false },
				],
			},
			{ items: [{ id: '', text: 'One', done: false }] },
			{ items: [{ id: 'one', text: '', done: false }] },
			{ items: [{ id: 'one', text: 'One' }] },
			{ items: [{ id: 'one', text: 'One', done: false, owner: 'AI' }] },
		]) {
			await assert.rejects(
				async () => await store.apply({ operations: [{ type: 'update', id: 'actions', patch }] }),
			)
			assert.deepEqual(await store.getBoard(), before)
		}
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('connectors persist optional anchor pins within the referenced anchor range', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const dbPath = join(directory, 'board.sqlite')
	let board = new BoardStore(dbPath)
	let store = board.forTenant(LOCAL_TENANT)

	try {
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: { id: 'a', type: 'rectangle', x: 0, y: 0, w: 100, h: 80, color: '#123456' },
				},
				{
					type: 'create',
					shape: { id: 'b', type: 'line', x: 200, y: 0, w: -50, h: -20, color: '#123456' },
				},
				{
					type: 'create',
					shape: {
						id: 'c',
						type: 'connector',
						from: 'a',
						to: 'b',
						color: '#654321',
						fromAnchor: 3,
						toAnchor: 4,
					},
				},
			],
		})
		const connector = (await store.getBoard()).shapes.find((shape) => shape.id === 'c')
		assert.deepEqual(connector, {
			id: 'c',
			type: 'connector',
			from: 'a',
			to: 'b',
			color: '#654321',
			fromAnchor: 3,
			toAnchor: 4,
		})

		await board.close()
		board = new BoardStore(dbPath)
		store = board.forTenant(LOCAL_TENANT)
		const persisted = (await store.getBoard()).shapes.find((shape) => shape.id === 'c')
		assert.equal(persisted?.type, 'connector')
		assert.equal(persisted?.type === 'connector' ? persisted.fromAnchor : undefined, 3)
		assert.equal(persisted?.type === 'connector' ? persisted.toAnchor : undefined, 4)
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('anchor pins outside the referenced anchor range are rejected', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const board = new BoardStore(join(directory, 'board.sqlite'))
	const store = board.forTenant(LOCAL_TENANT)

	const connector = (extra: Record<string, unknown>) => ({
		id: 'c',
		type: 'connector',
		from: 'a',
		to: 'b',
		color: '#654321',
		...extra,
	})

	try {
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: { id: 'a', type: 'rectangle', x: 0, y: 0, w: 100, h: 80, color: '#123456' },
				},
				{
					type: 'create',
					shape: { id: 'b', type: 'line', x: 200, y: 0, w: -50, h: -20, color: '#123456' },
				},
			],
		})

		await assert.rejects(
			async () =>
				await store.apply({
					operations: [{ type: 'create', shape: connector({ fromAnchor: 12 }) }],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)
		await assert.rejects(
			async () =>
				await store.apply({
					operations: [{ type: 'create', shape: connector({ toAnchor: 5 }) }],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)
		await assert.rejects(
			async () =>
				await store.apply({
					operations: [{ type: 'create', shape: connector({ fromAnchor: -1 }) }],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)
		await assert.rejects(
			async () =>
				await store.apply({
					operations: [{ type: 'create', shape: connector({ fromAnchor: 1.5 }) }],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)
		await assert.rejects(
			async () =>
				await store.apply({
					operations: [{ type: 'create', shape: connector({ fromAnchor: null }) }],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)

		await store.apply({
			operations: [{ type: 'create', shape: connector({ fromAnchor: 11, toAnchor: 4 }) }],
		})
		assert.equal((await store.getBoard()).shapes.length, 3)
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('updating and rebinding a connector revalidates its anchor pins', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const board = new BoardStore(join(directory, 'board.sqlite'))
	const store = board.forTenant(LOCAL_TENANT)

	try {
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: { id: 'a', type: 'rectangle', x: 0, y: 0, w: 100, h: 80, color: '#123456' },
				},
				{
					type: 'create',
					shape: { id: 'b', type: 'rectangle', x: 300, y: 0, w: 100, h: 80, color: '#123456' },
				},
				{
					type: 'create',
					shape: { id: 'l', type: 'line', x: 0, y: 200, w: 100, h: 40, color: '#123456' },
				},
				{
					type: 'create',
					shape: {
						id: 'c',
						type: 'connector',
						from: 'a',
						to: 'b',
						color: '#654321',
						fromAnchor: 11,
					},
				},
			],
		})

		await assert.rejects(
			async () =>
				await store.apply({
					operations: [{ type: 'update', id: 'c', patch: { fromAnchor: 12 } }],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)
		await assert.rejects(
			async () =>
				await store.apply({
					operations: [{ type: 'update', id: 'c', patch: { fromAnchor: 2.5 } }],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)
		await assert.rejects(
			async () =>
				await store.apply({
					operations: [{ type: 'update', id: 'a', patch: { fromAnchor: 1 } }],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)

		await assert.rejects(
			async () =>
				await store.apply({
					operations: [{ type: 'update', id: 'c', patch: { from: 'l' } }],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)
		await store.apply({
			operations: [{ type: 'update', id: 'c', patch: { from: 'l', fromAnchor: 4 } }],
		})
		const rebound = (await store.getBoard()).shapes.find((shape) => shape.id === 'c')
		assert.equal(rebound?.type === 'connector' ? rebound.from : undefined, 'l')
		assert.equal(rebound?.type === 'connector' ? rebound.fromAnchor : undefined, 4)

		await store.apply({
			operations: [{ type: 'update', id: 'c', patch: { toAnchor: 7 } }],
		})
		const updated = (await store.getBoard()).shapes.find((shape) => shape.id === 'c')
		assert.equal(updated?.type === 'connector' ? updated.toAnchor : undefined, 7)
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('rejected anchor pins leave the board untouched', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const board = new BoardStore(join(directory, 'board.sqlite'))
	const store = board.forTenant(LOCAL_TENANT)

	try {
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: { id: 'a', type: 'rectangle', x: 0, y: 0, w: 100, h: 80, color: '#123456' },
				},
				{
					type: 'create',
					shape: { id: 'b', type: 'rectangle', x: 300, y: 0, w: 100, h: 80, color: '#123456' },
				},
			],
		})
		const before = await store.getBoard()

		await assert.rejects(
			async () =>
				await store.apply({
					operations: [
						{
							type: 'create',
							shape: {
								id: 'd',
								type: 'rectangle',
								x: 0,
								y: 300,
								w: 50,
								h: 50,
								color: '#123456',
							},
						},
						{
							type: 'create',
							shape: {
								id: 'c',
								type: 'connector',
								from: 'a',
								to: 'b',
								color: '#654321',
								fromAnchor: 12,
							},
						},
					],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)
		assert.deepEqual(await store.getBoard(), before)
		assert.equal((await store.getBoard()).revision, before.revision)
		assert.deepEqual(
			(await store.getBoard()).shapes.map((shape) => shape.id),
			['a', 'b'],
		)
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('boards with out of range anchor pins fail to load', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const dbPath = join(directory, 'board.sqlite')
	const board = new BoardStore(dbPath)
	const store = board.forTenant(LOCAL_TENANT)

	try {
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: { id: 'a', type: 'rectangle', x: 0, y: 0, w: 100, h: 80, color: '#123456' },
				},
				{
					type: 'create',
					shape: { id: 'b', type: 'rectangle', x: 300, y: 0, w: 100, h: 80, color: '#123456' },
				},
			],
		})
		await board.sql.run(
			"UPDATE canvases SET shapes = ? WHERE id = 'main' AND tenant_id = 'local'",
			[
				JSON.stringify([
					{ id: 'a', type: 'rectangle', x: 0, y: 0, w: 100, h: 80, color: '#123456' },
					{ id: 'b', type: 'rectangle', x: 300, y: 0, w: 100, h: 80, color: '#123456' },
					{
						id: 'c',
						type: 'connector',
						from: 'a',
						to: 'b',
						color: '#654321',
						fromAnchor: 12,
					},
				]),
			],
		)
		await board.close()
		await assert.rejects(() => new BoardStore(dbPath).forTenant(LOCAL_TENANT).getBoard())
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test('path shapes validate brush, stroke width and in-bounds points', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const board = new BoardStore(join(directory, 'board.sqlite'))
	const store = board.forTenant(LOCAL_TENANT)
	const path = {
		id: 'stroke',
		type: 'path' as const,
		x: 10,
		y: 20,
		w: 40,
		h: 30,
		color: '#5b5fc7',
		brush: 'brush' as const,
		strokeWidth: 6,
		points: [
			{ x: 0, y: 0 },
			{ x: 20, y: 15 },
			{ x: 40, y: 30 },
		],
	}
	try {
		await store.apply({ operations: [{ type: 'create', shape: path }] })
		assert.deepEqual((await store.getBoard()).shapes[0], path)

		for (const patch of [
			{ brush: 'spray' },
			{ strokeWidth: 0 },
			{ strokeWidth: 65 },
			{ points: [{ x: 0, y: 0 }] },
			{
				points: [
					{ x: 0, y: 0 },
					{ x: 41, y: 0 },
				],
			},
			{
				points: [
					{ x: 0, y: 0 },
					{ x: Number.NaN, y: 0 },
				],
			},
		]) {
			await assert.rejects(
				async () => await store.apply({ operations: [{ type: 'update', id: 'stroke', patch }] }),
				(error: unknown) => error instanceof OperationError && error.status === 400,
				JSON.stringify(patch),
			)
		}

		const widened = await store.apply({
			operations: [
				{
					type: 'update',
					id: 'stroke',
					patch: {
						w: 80,
						points: [
							{ x: 0, y: 0 },
							{ x: 60, y: 30 },
						],
					},
				},
			],
		})
		assert.equal(widened.shapes[0].type, 'path')
		assert.deepEqual((widened.shapes[0] as { points: unknown }).points, [
			{ x: 0, y: 0 },
			{ x: 60, y: 30 },
		])

		await assert.rejects(
			async () =>
				await store.apply({
					operations: [
						{ type: 'create', shape: { ...path, id: 'other' } },
						{ type: 'create', shape: { ...path, id: 'bad', brush: 'spray' } },
					],
				}),
			(error: unknown) => error instanceof OperationError,
		)
		assert.equal((await store.getBoard()).shapes.length, 1)
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('frames hold named members, reject nesting and ungroup on delete', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const board = new BoardStore(join(directory, 'board.sqlite'))
	const store = board.forTenant(LOCAL_TENANT)
	try {
		const frame = {
			id: 'frame-1',
			type: 'frame' as const,
			x: 100,
			y: 100,
			w: 400,
			h: 300,
			color: '#5b5fc7',
			title: 'Discovery',
		}
		const note = {
			id: 'note-1',
			type: 'note' as const,
			x: 140,
			y: 160,
			w: 160,
			h: 160,
			color: '#fde68a',
			text: 'Idea',
			frameId: 'frame-1',
		}
		const heading = {
			id: 'text-1',
			type: 'text' as const,
			x: 140,
			y: 340,
			w: 240,
			h: 48,
			color: '#242424',
			text: 'Heading',
			font: 'hand' as const,
			fontSize: 32,
			fontWeight: 600,
			frameId: 'frame-1',
		}
		const board = await store.apply({
			operations: [
				{ type: 'create', shape: frame },
				{ type: 'create', shape: note },
				{ type: 'create', shape: heading },
			],
		})
		assert.equal(board.shapes.length, 3)
		assert.deepEqual(
			board.shapes.filter((shape) => shape.type !== 'connector').map((shape) => shape.frameId),
			[undefined, 'frame-1', 'frame-1'],
		)

		for (const operations of [
			[{ type: 'create', shape: { ...frame, id: 'frame-2', frameId: 'frame-1' } }],
			[{ type: 'update', id: 'note-1', patch: { frameId: 'missing' } }],
			[{ type: 'update', id: 'frame-1', patch: { frameId: 'frame-1' } }],
			[{ type: 'update', id: 'note-1', patch: { font: 'hand' } }],
			[{ type: 'update', id: 'text-1', patch: { fontSize: 4 } }],
			[{ type: 'update', id: 'text-1', patch: { fontWeight: 950 } }],
			[{ type: 'update', id: 'frame-1', patch: { title: '' } }],
		] as const) {
			await assert.rejects(
				async () => await store.apply({ operations: [...operations] }),
				(error: unknown) => error instanceof OperationError && error.status === 400,
				JSON.stringify(operations),
			)
		}

		const ungrouped = await store.apply({ operations: [{ type: 'delete', id: 'frame-1' }] })
		assert.deepEqual(
			ungrouped.shapes.map((shape) => [
				shape.id,
				shape.type === 'connector' ? undefined : shape.frameId,
			]),
			[
				['note-1', undefined],
				['text-1', undefined],
			],
		)
		assert.equal(ungrouped.shapes.length, 2)
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('html cards embed generated markup and expose only title and html', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const board = new BoardStore(join(directory, 'board.sqlite'))
	const store = board.forTenant(LOCAL_TENANT)
	try {
		const frame = {
			id: 'html-frame',
			type: 'frame' as const,
			x: 0,
			y: 0,
			w: 640,
			h: 480,
			color: '#5b5fc7',
			title: 'Dashboard',
		}
		const card = {
			id: 'html-card',
			type: 'html' as const,
			x: 40,
			y: 60,
			w: 520,
			h: 360,
			color: '#5b5fc7',
			title: 'Revenue',
			html: '<p>Quarterly revenue</p>',
			frameId: 'html-frame',
		}
		await store.apply({
			operations: [
				{ type: 'create', shape: frame },
				{ type: 'create', shape: card },
			],
		})
		const updated = await store.apply({
			operations: [
				{
					type: 'update',
					id: 'html-card',
					patch: { title: 'Revenue 2026', html: '<strong>Updated</strong>' },
				},
			],
		})
		assert.deepEqual(
			updated.shapes.find((shape) => shape.id === 'html-card'),
			{ ...card, title: 'Revenue 2026', html: '<strong>Updated</strong>' },
		)

		for (const patch of [
			{ title: '' },
			{ html: 12 },
			{ html: 'x'.repeat(200_001) },
			{ widget: 'kanban' },
			{ text: 'legacy' },
		]) {
			await assert.rejects(
				async () => await store.apply({ operations: [{ type: 'update', id: 'html-card', patch }] }),
				(error: unknown) => error instanceof OperationError && error.status === 400,
				JSON.stringify(patch),
			)
		}

		await assert.rejects(
			async () =>
				await store.apply({
					operations: [
						{
							type: 'create',
							shape: {
								id: 'legacy-widget',
								type: 'widget',
								x: 0,
								y: 0,
								w: 100,
								h: 100,
								color: '#5b5fc7',
								widget: 'todo',
								widgetTitle: 'Legacy',
								items: [],
							},
						},
					],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)
		await assert.rejects(
			async () =>
				await store.apply({
					operations: [
						{
							type: 'create',
							shape: { ...card, id: 'missing-html', frameId: 'nope' },
						},
					],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)
		await assert.rejects(
			async () =>
				await store.apply({
					operations: [
						{
							type: 'create',
							shape: {
								id: 'html-note',
								type: 'note',
								x: 40,
								y: 60,
								w: 80,
								h: 80,
								color: '#fef3c7',
								text: 'Nope',
								frameId: 'html-card',
							},
						},
					],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('legacy lines may keep an ignored text field', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const dbPath = join(directory, 'board.sqlite')
	const board = new BoardStore(dbPath)
	const store = board.forTenant(LOCAL_TENANT)
	try {
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: {
						id: 'legacy-line',
						type: 'line',
						x: 0,
						y: 0,
						w: 100,
						h: 40,
						color: '#123456',
						text: '',
					},
				},
			],
		})
		await store.apply({
			operations: [{ type: 'update', id: 'legacy-line', patch: { text: 'ignored' } }],
		})
		await board.close()
		const reopenedBoard = new BoardStore(dbPath)
		const reopened = reopenedBoard.forTenant(LOCAL_TENANT)
		try {
			assert.deepEqual((await reopened.getBoard()).shapes[0], {
				id: 'legacy-line',
				type: 'line',
				x: 0,
				y: 0,
				w: 100,
				h: 40,
				color: '#123456',
				text: 'ignored',
			})
		} finally {
			await reopenedBoard.close()
		}
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test('frames connect only to frames', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const board = new BoardStore(join(directory, 'board.sqlite'))
	const store = board.forTenant(LOCAL_TENANT)
	try {
		const left = {
			id: 'left',
			type: 'frame' as const,
			x: 0,
			y: 0,
			w: 400,
			h: 300,
			color: '#5b5fc7',
			title: 'Left',
		}
		const right = { ...left, id: 'right', x: 600, title: 'Right' }
		const node = {
			id: 'node',
			type: 'note' as const,
			x: 100,
			y: 100,
			w: 120,
			h: 120,
			color: '#fde68a',
			text: 'Inside',
			frameId: 'left',
		}
		await store.apply({
			operations: [
				{ type: 'create', shape: left },
				{ type: 'create', shape: right },
				{ type: 'create', shape: node },
			],
		})
		const board = await store.apply({
			operations: [
				{
					type: 'create',
					shape: {
						id: 'frame-edge',
						type: 'connector',
						from: 'left',
						to: 'right',
						fromAnchor: 3,
						toAnchor: 5,
						color: '#5c6474',
					},
				},
			],
		})
		assert.ok(board.shapes.some((shape) => shape.id === 'frame-edge'))

		for (const operations of [
			[
				{
					type: 'create',
					shape: {
						id: 'mixed',
						type: 'connector',
						from: 'left',
						to: 'node',
						color: '#5c6474',
					},
				},
			],
			[{ type: 'update', id: 'frame-edge', patch: { to: 'node' } }],
			[{ type: 'update', id: 'frame-edge', patch: { from: 'node', to: 'right' } }],
		] as const) {
			await assert.rejects(
				async () => await store.apply({ operations: [...operations] }),
				(error: unknown) => error instanceof OperationError && error.status === 400,
				JSON.stringify(operations),
			)
		}
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('sticky note text updates persist', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const dbPath = join(directory, 'board.sqlite')
	const board = new BoardStore(dbPath)
	const store = board.forTenant(LOCAL_TENANT)
	try {
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: {
						id: 'note',
						type: 'note',
						x: 10,
						y: 10,
						w: 160,
						h: 160,
						color: '#fef3c7',
						text: 'Note',
					},
				},
			],
		})
		await store.apply({
			operations: [{ type: 'update', id: 'note', patch: { text: 'Remember this' } }],
		})
		await board.close()
		const reopenedBoard = new BoardStore(dbPath)
		const reopened = reopenedBoard.forTenant(LOCAL_TENANT)
		try {
			assert.deepEqual((await reopened.getBoard()).shapes, [
				{
					id: 'note',
					type: 'note',
					x: 10,
					y: 10,
					w: 160,
					h: 160,
					color: '#fef3c7',
					text: 'Remember this',
				},
			])
		} finally {
			await reopenedBoard.close()
		}
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test('legacy widget shapes and incompatible connectors are dropped on load', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const dbPath = join(directory, 'board.sqlite')
	const board = new BoardStore(dbPath)
	const store = board.forTenant(LOCAL_TENANT)
	const legacy = [
		{
			id: 'legacy-widget',
			type: 'widget',
			x: 0,
			y: 0,
			w: 100,
			h: 100,
			color: '#5b5fc7',
			widget: 'todo',
			widgetTitle: 'Legacy',
			items: [],
		},
		{
			id: 'kept',
			type: 'rectangle',
			x: 200,
			y: 0,
			w: 100,
			h: 100,
			color: '#5b5fc7',
		},
		{ id: 'legacy-edge', type: 'connector', from: 'kept', to: 'legacy-widget', color: '#5c6474' },
		{
			id: 'legacy-frame',
			type: 'frame',
			x: 500,
			y: 0,
			w: 300,
			h: 300,
			color: '#5b5fc7',
			title: 'Legacy frame',
		},
		{ id: 'mixed-edge', type: 'connector', from: 'legacy-frame', to: 'kept', color: '#5c6474' },
	]
	try {
		await store.getState()
		await board.sql.run(
			"UPDATE canvases SET revision = ?, shapes = ? WHERE id = 'main' AND tenant_id = 'local'",
			[7, JSON.stringify(legacy)],
		)
		// Reads normalize in memory without persisting: the returned board is
		// clean immediately, the stored row keeps the legacy JSON until the
		// next board write stores the normalized board.
		assert.deepEqual(
			(await store.getBoard()).shapes.map((shape) => shape.id),
			['kept', 'legacy-frame'],
		)
		assert.equal((await store.getBoard()).revision, 7)
		const beforeWrite = await board.sql.get<{ shapes: string }>(
			"SELECT shapes FROM canvases WHERE id = 'main' AND tenant_id = 'local'",
		)
		assert.ok(beforeWrite)
		assert.deepEqual(
			(JSON.parse(beforeWrite.shapes) as { id: string }[]).map((shape) => shape.id),
			['legacy-widget', 'kept', 'legacy-edge', 'legacy-frame', 'mixed-edge'],
		)
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: {
						id: 'after-legacy',
						type: 'rectangle',
						x: 800,
						y: 0,
						w: 60,
						h: 60,
						color: '#00a2e1',
					},
				},
			],
		})
		const afterWrite = await board.sql.get<{ shapes: string }>(
			"SELECT shapes FROM canvases WHERE id = 'main' AND tenant_id = 'local'",
		)
		assert.ok(afterWrite)
		assert.deepEqual(
			(JSON.parse(afterWrite.shapes) as { id: string }[]).map((shape) => shape.id),
			['kept', 'legacy-frame', 'after-legacy'],
		)
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('canvases are isolated, switchable and managed', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const board = new BoardStore(join(directory, 'board.sqlite'))
	const store = board.forTenant(LOCAL_TENANT)
	try {
		const initial = await store.getState()
		assert.equal(typeof initial.stateVersion, 'number')
		const initialVersion = initial.stateVersion
		assert.equal(initial.activeCanvasId, 'main')
		assert.equal(initial.canvases.length, 1)
		assert.equal(initial.canvases[0].name, 'My canvas')
		assert.match(initial.canvases[0].preview ?? '', /^data:image\/svg\+xml;base64,/)
		assert.ok(!Number.isNaN(Date.parse(initial.canvases[0].updatedAt)))

		await store.apply({
			operations: [
				{
					type: 'create',
					shape: {
						id: 'main-shape',
						type: 'rectangle',
						x: 0,
						y: 0,
						w: 80,
						h: 40,
						color: '#123456',
					},
				},
			],
		})
		const mainPreview = (await store.getCanvasSummary('main')).preview
		const created = await store.createCanvas('Second canvas', true)
		const emptyPreview = created.canvas.preview
		assert.ok(created.state.stateVersion > initialVersion)
		assert.equal(created.state.activeCanvasId, created.canvas.id)
		assert.equal(created.canvas.name, 'Second canvas')
		assert.deepEqual(created.state.board, { revision: 0, shapes: [] })
		assert.deepEqual(
			(await store.getBoard('main')).shapes.map((shape) => shape.id),
			['main-shape'],
		)

		const written = await store.applyRequest({
			canvasId: created.canvas.id,
			operations: [
				{
					type: 'create',
					shape: { id: 'second-shape', type: 'note', x: 0, y: 0, w: 80, h: 80, color: '#fff8d4' },
				},
			],
		})
		assert.equal(written.canvasId, created.canvas.id)
		assert.equal(written.board.revision, 1)
		assert.equal(await store.getActiveCanvasId(), created.canvas.id)
		assert.deepEqual(
			(await store.getBoard('main')).shapes.map((shape) => shape.id),
			['main-shape'],
		)
		assert.deepEqual(
			(await store.getBoard(created.canvas.id)).shapes.map((shape) => shape.id),
			['second-shape'],
		)
		assert.notEqual((await store.getCanvasSummary(created.canvas.id)).preview, emptyPreview)
		assert.equal((await store.getCanvasSummary('main')).preview, mainPreview)

		const renamed = await store.renameCanvas(created.canvas.id, 'Renamed canvas')
		assert.equal(
			renamed.canvases.find((canvas) => canvas.id === created.canvas.id)?.name,
			'Renamed canvas',
		)
		assert.equal(renamed.activeCanvasId, created.canvas.id)
		const detail = await store.getCanvas(created.canvas.id)
		assert.equal(detail.canvas.name, 'Renamed canvas')
		assert.equal(detail.board.revision, 1)

		const activated = await store.activateCanvas('main')
		assert.ok(activated.stateVersion > renamed.stateVersion)
		assert.equal(activated.activeCanvasId, 'main')
		assert.equal(activated.board.revision, 1)
		assert.deepEqual(
			activated.board.shapes.map((shape) => shape.id),
			['main-shape'],
		)

		const deleted = await store.deleteCanvas('main')
		assert.ok(deleted.stateVersion > activated.stateVersion)
		assert.equal(deleted.activeCanvasId, created.canvas.id)
		assert.deepEqual(
			deleted.canvases.map((canvas) => canvas.name),
			['Renamed canvas'],
		)
		await assert.rejects(
			async () => await store.deleteCanvas(created.canvas.id),
			(error: unknown) => error instanceof OperationError && error.code === 'LAST_CANVAS',
		)

		const fallback = await store.createCanvas()
		assert.equal(fallback.canvas.name, 'Untitled canvas')
		assert.equal(fallback.state.activeCanvasId, created.canvas.id)
		await assert.rejects(
			async () => await store.apply({ canvasId: 'missing', operations: [] }),
			(error: unknown) => error instanceof OperationError && error.status === 404,
		)
		await assert.rejects(
			async () => await store.createCanvas('   '),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)
		await assert.rejects(
			async () => await store.renameCanvas(created.canvas.id, 'x'.repeat(81)),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('a legacy single-board database migrates to a canvas', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const dbPath = join(directory, 'board.sqlite')
	const legacy = new DatabaseSync(dbPath)
	legacy.exec(
		'CREATE TABLE board (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, shapes TEXT NOT NULL)',
	)
	legacy
		.prepare('INSERT INTO board (id, revision, shapes) VALUES (1, ?, ?)')
		.run(
			3,
			JSON.stringify([
				{ id: 'legacy-shape', type: 'rectangle', x: 10, y: 20, w: 100, h: 50, color: '#123456' },
			]),
		)
	await legacy.close()

	const board = new BoardStore(dbPath)
	const store = board.forTenant(LOCAL_TENANT)
	try {
		const state = await store.getState()
		assert.equal(state.activeCanvasId, 'main')
		assert.equal(state.canvases.length, 1)
		assert.equal(state.canvases[0].name, 'My canvas')
		assert.equal(state.board.revision, 3)
		assert.deepEqual(
			state.board.shapes.map((shape) => shape.id),
			['legacy-shape'],
		)
		const old = await board.sql.get(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'board'",
		)
		assert.equal(old, undefined)
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('simultaneous legacy open completes one atomic migration', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-legacy-concurrent-'))
	const dbPath = join(directory, 'board.sqlite')
	const legacy = new DatabaseSync(dbPath)
	legacy.exec(
		'CREATE TABLE board (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, shapes TEXT NOT NULL)',
	)
	const shapes = JSON.stringify([
		{ id: 'legacy-shape', type: 'rectangle', x: 5, y: 6, w: 70, h: 80, color: '#123456' },
	])
	legacy.prepare('INSERT INTO board (id, revision, shapes) VALUES (1, ?, ?)').run(7, shapes)
	await legacy.close()

	const firstBoard = new BoardStore(dbPath)
	const secondBoard = new BoardStore(dbPath)
	try {
		await Promise.all([firstBoard.waitUntilReady(), secondBoard.waitUntilReady()])
		const first = firstBoard.forTenant(LOCAL_TENANT)
		const second = secondBoard.forTenant(LOCAL_TENANT)
		const [firstState, secondState] = await Promise.all([first.getState(), second.getState()])
		for (const state of [firstState, secondState]) {
			assert.equal(state.activeCanvasId, 'main')
			assert.equal(state.canvases.length, 1)
			assert.equal(state.board.revision, 7)
			assert.deepEqual(
				state.board.shapes.map((shape) => shape.id),
				['legacy-shape'],
			)
		}

		const tenants = await firstBoard.sql.all<{ id: string }>('SELECT id FROM tenants ORDER BY id')
		assert.deepEqual(
			tenants.map((tenant) => tenant.id),
			['local'],
		)
		const partialTables = await firstBoard.sql.all<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('board', 'legacy_canvases', 'legacy_image_assets', 'settings')",
		)
		assert.deepEqual(partialTables, [])
	} finally {
		await Promise.all([firstBoard.close(), secondBoard.close()])
		rmSync(directory, { recursive: true, force: true })
	}
})

test('image assets and frame references persist and delete atomically', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-image-'))
	const dbPath = join(directory, 'board.sqlite')
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
	let board = new BoardStore(dbPath)
	let store = board.forTenant(LOCAL_TENANT)
	try {
		const imageId = await store.saveImage(png, 'image/png')
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: {
						id: 'photo',
						type: 'image',
						x: 10,
						y: 20,
						w: 300,
						h: 200,
						color: '#123456',
						imageId,
					},
				},
				{
					type: 'create',
					shape: {
						id: 'hero',
						type: 'frame',
						x: 0,
						y: 0,
						w: 400,
						h: 300,
						color: '#123456',
						title: 'Hero',
						backgroundImageId: 'photo',
					},
				},
			],
		})
		const frame = (await store.getBoard()).shapes.find((shape) => shape.id === 'hero')
		assert.ok(frame?.type === 'frame')
		assert.equal(frame.backgroundFit, 'cover')

		await store.apply({
			operations: [{ type: 'update', id: 'hero', patch: { backgroundFit: 'contain' } }],
		})
		await board.close()
		board = new BoardStore(dbPath)
		store = board.forTenant(LOCAL_TENANT)
		const reopenedFrame = (await store.getBoard()).shapes.find((shape) => shape.id === 'hero')
		assert.ok(reopenedFrame?.type === 'frame')
		assert.equal(reopenedFrame.backgroundImageId, 'photo')
		assert.equal(reopenedFrame.backgroundFit, 'contain')
		assert.ok(
			(await store.getBoard()).shapes.some(
				(shape) => shape.type === 'image' && shape.id === 'photo',
			),
		)
		await store.apply({
			operations: [{ type: 'update', id: 'hero', patch: { backgroundImageId: null } }],
		})
		assert.equal(
			(await store.getBoard()).shapes.find((shape) => shape.id === 'hero')?.type === 'frame'
				? 'ok'
				: 'bad',
			'ok',
		)

		await assert.rejects(
			async () =>
				await store.apply({
					operations: [
						{
							type: 'create',
							shape: {
								id: 'missing',
								type: 'image',
								x: 0,
								y: 0,
								w: 10,
								h: 10,
								color: '#123456',
								imageId: 'missing-asset',
							},
						},
					],
				}),
			(error: unknown) => error instanceof OperationError && error.code === 'MISSING_IMAGE_ASSET',
		)
		await assert.rejects(
			async () =>
				await store.apply({
					operations: [
						{
							type: 'create',
							shape: {
								id: 'bad-frame',
								type: 'frame',
								x: 0,
								y: 0,
								w: 10,
								h: 10,
								color: '#123456',
								title: 'Bad',
								backgroundImageId: 'missing-photo',
							},
						},
					],
				}),
			(error: unknown) => error instanceof OperationError && error.status === 400,
		)

		await store.apply({
			operations: [{ type: 'update', id: 'hero', patch: { backgroundImageId: 'photo' } }],
		})
		await store.apply({
			operations: [
				{ type: 'delete', id: 'photo' },
				{ type: 'delete', id: 'hero' },
			],
		})
		assert.deepEqual((await store.getBoard()).shapes, [])
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: {
						id: 'photo-2',
						type: 'image',
						x: 0,
						y: 0,
						w: 10,
						h: 10,
						color: '#123456',
						imageId,
					},
				},
				{
					type: 'create',
					shape: {
						id: 'hero-2',
						type: 'frame',
						x: 0,
						y: 0,
						w: 20,
						h: 20,
						color: '#123456',
						title: 'Hero',
						backgroundImageId: 'photo-2',
					},
				},
			],
		})
		await store.apply({ operations: [{ type: 'delete', id: 'photo-2' }] })
		const heroWithoutImage = (await store.getBoard()).shapes.find((shape) => shape.id === 'hero-2')
		assert.ok(heroWithoutImage?.type === 'frame')
		assert.equal(heroWithoutImage.backgroundImageId, undefined)
		await board.close()
		board = new BoardStore(dbPath)
		store = board.forTenant(LOCAL_TENANT)
		const asset = await store.getImage(imageId)
		assert.ok(asset)
		assert.equal(asset.contentType, 'image/png')
		assert.deepEqual(Buffer.from(asset.bytes), Buffer.from(png))
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('delete and recreate image shape id does not preserve stale frame background', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-image-recreate-'))
	const dbPath = join(directory, 'board.sqlite')
	const board = new BoardStore(dbPath)
	const store = board.forTenant(LOCAL_TENANT)
	try {
		const imageId = await store.saveImage(
			new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			'image/png',
		)
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: {
						id: 'photo',
						type: 'image',
						x: 0,
						y: 0,
						w: 100,
						h: 100,
						color: '#123456',
						imageId,
					},
				},
				{
					type: 'create',
					shape: {
						id: 'hero',
						type: 'frame',
						x: 0,
						y: 0,
						w: 200,
						h: 200,
						color: '#123456',
						title: 'Hero',
						backgroundImageId: 'photo',
						backgroundFit: 'stretch',
					},
				},
			],
		})

		await store.apply({
			operations: [
				{ type: 'delete', id: 'photo' },
				{
					type: 'create',
					shape: {
						id: 'photo',
						type: 'image',
						x: 10,
						y: 10,
						w: 120,
						h: 80,
						color: '#123456',
						imageId,
					},
				},
			],
		})
		const frame = (await store.getBoard()).shapes.find((shape) => shape.id === 'hero')
		assert.ok(frame?.type === 'frame')
		assert.equal(frame.backgroundImageId, undefined)
		assert.equal(frame.backgroundFit, 'stretch')
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('delete then explicitly reassign recreated image shape id restores frame background', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-image-reassign-'))
	const dbPath = join(directory, 'board.sqlite')
	const board = new BoardStore(dbPath)
	const store = board.forTenant(LOCAL_TENANT)
	try {
		const imageId = await store.saveImage(
			new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			'image/png',
		)
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: {
						id: 'photo',
						type: 'image',
						x: 0,
						y: 0,
						w: 100,
						h: 100,
						color: '#123456',
						imageId,
					},
				},
				{
					type: 'create',
					shape: {
						id: 'hero',
						type: 'frame',
						x: 0,
						y: 0,
						w: 200,
						h: 200,
						color: '#123456',
						title: 'Hero',
						backgroundImageId: 'photo',
						backgroundFit: 'cover',
					},
				},
			],
		})

		await store.apply({
			operations: [
				{ type: 'delete', id: 'photo' },
				{
					type: 'create',
					shape: {
						id: 'photo',
						type: 'image',
						x: 10,
						y: 10,
						w: 120,
						h: 80,
						color: '#123456',
						imageId,
					},
				},
				{
					type: 'update',
					id: 'hero',
					patch: { backgroundImageId: 'photo', backgroundFit: 'contain' },
				},
			],
		})
		const frame = (await store.getBoard()).shapes.find((shape) => shape.id === 'hero')
		assert.ok(frame?.type === 'frame')
		assert.equal(frame.backgroundImageId, 'photo')
		assert.equal(frame.backgroundFit, 'contain')
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('active canvas and its content persist across reopen', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const dbPath = join(directory, 'board.sqlite')
	const board = new BoardStore(dbPath)
	const store = board.forTenant(LOCAL_TENANT)
	let canvasId: string
	try {
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: { id: 'main-note', type: 'note', x: 0, y: 0, w: 80, h: 80, color: '#fff8d4' },
				},
			],
		})
		const created = await store.createCanvas('Persisted canvas', true)
		canvasId = created.canvas.id
		await store.apply({
			operations: [
				{
					type: 'create',
					shape: { id: 'second-note', type: 'note', x: 10, y: 10, w: 80, h: 80, color: '#ffe9f0' },
				},
			],
		})
	} finally {
		await board.close()
	}
	const reopenedBoard = new BoardStore(dbPath)
	const reopened = reopenedBoard.forTenant(LOCAL_TENANT)
	try {
		const state = await reopened.getState()
		assert.equal(state.activeCanvasId, canvasId)
		assert.equal(state.board.shapes[0].id, 'second-note')
		assert.deepEqual(state.canvases.map((canvas) => canvas.name).sort(), [
			'My canvas',
			'Persisted canvas',
		])
		assert.deepEqual(
			(await reopened.getBoard('main')).shapes.map((shape) => shape.id),
			['main-note'],
		)
	} finally {
		await reopenedBoard.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('waitUntilReady is exposed and close is idempotent after failed initialization', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-failed-init-'))
	const dbPath = join(directory, 'board.sqlite')
	writeFileSync(dbPath, 'not a sqlite database')
	const board = new BoardStore(dbPath)
	try {
		await assert.rejects(() => board.waitUntilReady())
		await Promise.all([board.close(), board.close(), board.close()])
		await board.close()
		await assert.rejects(() => board.sql.run('SELECT 1'))
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test('close drains accepted writes and rejects new work', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-close-'))
	const dbPath = join(directory, 'board.sqlite')
	const board = new BoardStore(dbPath)
	const store = board.forTenant(LOCAL_TENANT)
	try {
		const write = store.apply({
			operations: [
				{
					type: 'create',
					shape: { id: 'accepted', type: 'rectangle', x: 0, y: 0, w: 10, h: 10, color: '#123456' },
				},
			],
		})
		const closing = board.close()
		await write
		await closing
		await assert.rejects(() =>
			store.apply({
				operations: [
					{
						type: 'create',
						shape: {
							id: 'rejected',
							type: 'rectangle',
							x: 0,
							y: 0,
							w: 10,
							h: 10,
							color: '#123456',
						},
					},
				],
			}),
		)
	} finally {
		await board.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('concurrent delete across handles cannot remove the last canvas', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-last-canvas-'))
	const dbPath = join(directory, 'board.sqlite')
	const firstBoard = new BoardStore(dbPath)
	const first = firstBoard.forTenant(LOCAL_TENANT)
	const secondBoard = new BoardStore(dbPath)
	const second = secondBoard.forTenant(LOCAL_TENANT)
	try {
		const created = await first.createCanvas('Second')
		const results = await Promise.allSettled([
			first.deleteCanvas('main'),
			second.deleteCanvas(created.canvas.id),
		])
		const failures = results.filter(
			(result): result is PromiseRejectedResult => result.status === 'rejected',
		)
		assert.equal(failures.length, 1)
		assert.ok(
			failures[0].reason instanceof OperationError && failures[0].reason.code === 'LAST_CANVAS',
		)
		const state = await first.getState()
		assert.equal(state.canvases.length, 1)
	} finally {
		await firstBoard.close()
		await secondBoard.close()
		rmSync(directory, { recursive: true, force: true })
	}
})

test('read projections issue no writes while normalizing legacy shapes', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-store-'))
	const dbPath = join(directory, 'board.sqlite')
	const setup = new BoardStore(dbPath)
	const legacy = [
		{ id: 'legacy-widget', type: 'widget', x: 0, y: 0, w: 100, h: 100, color: '#5b5fc7' },
		{ id: 'kept', type: 'rectangle', x: 240, y: 0, w: 100, h: 100, color: '#5b5fc7' },
	]
	const writes: string[] = []
	let guarded = false
	try {
		const setupStore = setup.forTenant(LOCAL_TENANT)
		await setupStore.getState()
		await setup.sql.run(
			"UPDATE canvases SET revision = ?, shapes = ? WHERE id = 'main' AND tenant_id = 'local'",
			[5, JSON.stringify(legacy)],
		)
	} finally {
		await setup.close()
	}

	const base = createSqliteSql(dbPath)
	const counting: Sql = {
		...base,
		transaction<T>(
			operation: (tx: SqlTransaction) => Promise<T>,
			options?: SqlTransactionOptions,
		): Promise<T> {
			return base.transaction((tx) => {
				const guardedTx: SqlTransaction = {
					exec: (sql) => tx.exec(sql),
					get: (sql, params) => tx.get(sql, params),
					all: (sql, params) => tx.all(sql, params),
					run: (sql, params) => {
						if (guarded) writes.push(sql)
						return tx.run(sql, params)
					},
					hasTable: (name) => tx.hasTable(name),
				}
				return operation(guardedTx)
			}, options)
		},
	}
	const boards = new BoardStore({ sql: counting })
	const reader = boards.forTenant(LOCAL_TENANT)
	try {
		guarded = true
		const state = await reader.getState()
		const board = await reader.getBoard()
		const detail = await reader.getCanvas('main')
		guarded = false

		assert.deepEqual(
			board.shapes.map((shape) => shape.id),
			['kept'],
		)
		assert.equal(board.revision, 5)
		assert.deepEqual(
			detail.board.shapes.map((shape) => shape.id),
			['kept'],
		)
		assert.ok(state.canvases.some((canvas) => canvas.id === 'main'))
		// The only tolerated write is the one-time tenant bootstrap insert.
		assert.deepEqual(writes, [
			'INSERT INTO tenants (id, active_canvas_id, state_version, created_at) VALUES (?, NULL, 0, ?) ON CONFLICT(id) DO NOTHING',
		])
	} finally {
		await boards.close()
		rmSync(directory, { recursive: true, force: true })
	}
})
