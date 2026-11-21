import { createSqliteSql } from './sql-sqlite.ts'
import { type BoardStoreOptions, CoreBoardStore } from './store-core.ts'

export * from './store-core.ts'

/**
 * Node-backed `BoardStore` that accepts either a SQLite file path or
 * pre-constructed `BoardStoreOptions`.
 */
export class BoardStore extends CoreBoardStore {
	constructor(source: string | BoardStoreOptions) {
		super(typeof source === 'string' ? { sql: createSqliteSql(source), ownsSql: true } : source)
	}
}
