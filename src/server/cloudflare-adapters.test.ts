import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { imageBlobKey } from './blob.ts'
import { createR2BlobStore, type R2BucketLike } from './blob-r2.ts'
import type { SqlValue } from './sql.ts'
import { createDoSqliteSql, type DoStorageLike } from './sql-do.ts'
import { CoreBoardStore, DEMO_TENANT, OperationError } from './store-core.ts'

function createFakeDoStorage(): { storage: DoStorageLike; db: DatabaseSync } {
	const db = new DatabaseSync(':memory:')
	return {
		db,
		storage: {
			sql: {
				exec<T = Record<string, unknown>>(query: string, ...bindings: readonly SqlValue[]) {
					const stmt = db.prepare(query)
					const rows = stmt.all(...bindings) as T[]
					return {
						toArray: () => rows,
					}
				},
			},
			async transaction<T>(closure: () => Promise<T>): Promise<T> {
				db.exec('BEGIN IMMEDIATE')
				try {
					const result = await closure()
					db.exec('COMMIT')
					return result
				} catch (error) {
					db.exec('ROLLBACK')
					throw error
				}
			},
		},
	}
}

function createFakeR2Bucket(): {
	bucket: R2BucketLike
	objects: Map<string, { bytes: Uint8Array; contentType?: string }>
} {
	const objects = new Map<string, { bytes: Uint8Array; contentType?: string }>()
	return {
		objects,
		bucket: {
			async put(key, value, options) {
				objects.set(key, {
					bytes: new Uint8Array(value),
					contentType: options?.httpMetadata?.contentType,
				})
			},
			async get(key) {
				const entry = objects.get(key)
				if (!entry) return null
				return {
					httpMetadata: entry.contentType ? { contentType: entry.contentType } : undefined,
					async arrayBuffer() {
						return new Uint8Array(entry.bytes).buffer
					},
				}
			},
			async delete(key) {
				objects.delete(key)
			},
		},
	}
}

test('createDoSqliteSql preserves interactive rollback, CAS changes count, and R2 blobs with CoreBoardStore', async () => {
	const { storage, db } = createFakeDoStorage()
	const { bucket, objects } = createFakeR2Bucket()
	const boards = new CoreBoardStore({
		sql: createDoSqliteSql(storage),
		blobs: createR2BlobStore(bucket),
		ownsSql: false,
	})
	const store = boards.forTenant(DEMO_TENANT)

	try {
		const initial = await store.getBoard()
		assert.equal(initial.revision, 0)

		const created = await store.apply({
			expectedRevision: 0,
			operations: [
				{
					type: 'create',
					shape: { id: 'r1', type: 'rectangle', x: 10, y: 20, w: 50, h: 30, color: '#2b3038' },
				},
			],
		})
		assert.equal(created.revision, 1)

		// Invalid second operation in a batch must roll back the first operation cleanly.
		await assert.rejects(
			() =>
				store.apply({
					expectedRevision: 1,
					operations: [
						{
							type: 'create',
							shape: { id: 'r2', type: 'rectangle', x: 80, y: 20, w: 40, h: 40, color: '#2b3038' },
						},
						{ type: 'delete', id: 'missing-id' },
					],
				}),
			(error: unknown) => error instanceof OperationError && error.code === 'NOT_FOUND',
		)
		const afterRollback = await store.getBoard()
		assert.equal(afterRollback.revision, 1)
		assert.equal(afterRollback.shapes.length, 1)

		// Stale expectedRevision returns 409 conflict without losing shapes.
		await assert.rejects(
			() =>
				store.apply({
					expectedRevision: 0,
					operations: [
						{
							type: 'create',
							shape: { id: 'r3', type: 'rectangle', x: 0, y: 0, w: 10, h: 10, color: '#2b3038' },
						},
					],
				}),
			(error: unknown) => error instanceof OperationError && error.code === 'REVISION_CONFLICT',
		)

		// Images round-trip through R2Bucket and SQL stores only metadata (bytes NULL).
		const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7])
		const imageId = await store.saveImage(png, 'image/png')
		const r2Key = imageBlobKey(DEMO_TENANT.tenantId, imageId)
		assert.ok(objects.has(r2Key))
		const loaded = await store.getImage(imageId)
		assert.deepEqual(loaded, { bytes: png, contentType: 'image/png' })
		const sqlRow = db
			.prepare('SELECT bytes FROM image_assets WHERE tenant_id = ? AND id = ?')
			.get(DEMO_TENANT.tenantId, imageId) as { bytes: Uint8Array | null }
		assert.equal(sqlRow.bytes, null)
	} finally {
		await boards.close()
		db.close()
	}
})

test('createDoSqliteSql and createR2BlobStore direct methods handle edge cases cleanly', async () => {
	const { storage, db } = createFakeDoStorage()
	const { bucket, objects } = createFakeR2Bucket()
	const sql = createDoSqliteSql(storage)
	const blobs = createR2BlobStore(bucket)

	try {
		assert.equal(await sql.hasTable('items'), false)
		await sql.exec('CREATE TABLE items (id TEXT PRIMARY KEY, count INTEGER);')
		assert.equal(await sql.hasTable('items'), true)
		assert.equal(await sql.run('INSERT INTO items (id, count) VALUES (?, ?)', ['a', 1]), 1)
		const row = await sql.get<{ id: string; count: number }>('SELECT * FROM items WHERE id = ?', [
			'a',
		])
		assert.deepEqual(row ? { ...row } : undefined, { id: 'a', count: 1 })
		assert.equal(await sql.get('SELECT * FROM items WHERE id = ?', ['missing']), undefined)
		const rows = await sql.all<{ id: string }>('SELECT id FROM items')
		assert.deepEqual(
			rows.map((item) => ({ ...item })),
			[{ id: 'a' }],
		)
		await sql.close()

		assert.equal(await blobs.get('missing/key'), undefined)
		await bucket.put('raw/no-meta', new Uint8Array([1, 2]))
		const fallback = await blobs.get('raw/no-meta')
		assert.deepEqual(fallback, {
			bytes: new Uint8Array([1, 2]),
			contentType: 'application/octet-stream',
		})
		await blobs.delete('raw/no-meta')
		assert.equal(objects.has('raw/no-meta'), false)
	} finally {
		db.close()
	}
})
