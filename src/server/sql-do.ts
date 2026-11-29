import {
	createMutex,
	type Sql,
	type SqlTransaction,
	type SqlValue,
	splitSqlStatements,
} from './sql.ts'

export interface DoSqlCursor<T = Record<string, unknown>> {
	toArray(): T[]
}

export interface DoSqlStorage {
	exec<T = Record<string, unknown>>(query: string, ...bindings: readonly SqlValue[]): DoSqlCursor<T>
}

export interface DoStorageLike {
	readonly sql: DoSqlStorage
	transaction<T>(closure: () => Promise<T>): Promise<T>
}

/**
 * Adapt a Cloudflare SQLite-backed Durable Object storage handle (`ctx.storage`)
 * into Mico's interactive `Sql` interface, preserving atomic rollback across
 * multi-step reads and writes inside `storage.transaction()`.
 */
export function createDoSqliteSql(storage: DoStorageLike): Sql {
	const serialize = createMutex()

	const directExec = (sql: string): Promise<void> => {
		for (const statement of splitSqlStatements(sql)) {
			storage.sql.exec(statement).toArray()
		}
		return Promise.resolve()
	}

	const directGet = <T>(sql: string, params: readonly SqlValue[] = []): Promise<T | undefined> => {
		const rows = storage.sql.exec<T>(sql, ...params).toArray()
		return Promise.resolve(rows[0])
	}

	const directAll = <T>(sql: string, params: readonly SqlValue[] = []): Promise<T[]> => {
		return Promise.resolve(storage.sql.exec<T>(sql, ...params).toArray())
	}

	const directRun = (sql: string, params: readonly SqlValue[] = []): Promise<number> => {
		storage.sql.exec(sql, ...params).toArray()
		const row = storage.sql.exec<{ changes: number }>('SELECT changes() AS changes').toArray()[0]
		return Promise.resolve(Number(row?.changes ?? 0))
	}

	const directHasTable = (name: string): Promise<boolean> => {
		const row = storage.sql
			.exec<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
				name,
			)
			.toArray()[0]
		return Promise.resolve(row !== undefined)
	}

	const transactionSql: SqlTransaction = {
		exec: directExec,
		get: directGet,
		all: directAll,
		run: directRun,
		hasTable: directHasTable,
	}

	return {
		dialect: 'sqlite',
		concurrent: false,
		exec: (sql) => serialize(() => directExec(sql)),
		get: <T>(sql: string, params: readonly SqlValue[] = []) =>
			serialize(() => directGet<T>(sql, params)),
		all: <T>(sql: string, params: readonly SqlValue[] = []) =>
			serialize(() => directAll<T>(sql, params)),
		run: (sql, params) => serialize(() => directRun(sql, params)),
		transaction: <T>(operation: (tx: SqlTransaction) => Promise<T>) =>
			serialize(() => storage.transaction(() => operation(transactionSql))),
		hasTable: (name) => serialize(() => directHasTable(name)),
		close: () => Promise.resolve(),
	}
}
