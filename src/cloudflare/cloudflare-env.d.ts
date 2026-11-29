interface CfSqlStorageCursor<T = Record<string, unknown>> {
	toArray(): T[]
}

interface CfSqlStorage {
	exec<T = Record<string, unknown>>(
		query: string,
		...bindings: readonly (string | number | Uint8Array | null)[]
	): CfSqlStorageCursor<T>
}

interface CfDurableObjectStorage {
	readonly sql: CfSqlStorage
	transaction<T>(closure: () => Promise<T>): Promise<T>
	getAlarm(): Promise<number | null>
	setAlarm(scheduledTime: number | Date): Promise<void>
	deleteAlarm(): Promise<void>
}

interface CfWebSocket extends WebSocket {
	serializeAttachment(attachment: unknown): void
	deserializeAttachment(): unknown
}

interface CfWebSocketRequestResponsePair {
	readonly request: string
	readonly response: string
}

interface CfDurableObjectState {
	readonly storage: CfDurableObjectStorage
	blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>
	acceptWebSocket(ws: CfWebSocket, tags?: readonly string[]): void
	getWebSockets(tag?: string): CfWebSocket[]
	setWebSocketAutoResponse(pair: CfWebSocketRequestResponsePair): void
	waitUntil(promise: Promise<unknown>): void
}

interface CfR2ObjectBody {
	readonly httpMetadata?: { readonly contentType?: string }
	arrayBuffer(): Promise<ArrayBuffer>
}

interface CfR2Bucket {
	put(
		key: string,
		value: Uint8Array,
		options?: { httpMetadata?: { contentType?: string } },
	): Promise<unknown>
	get(key: string): Promise<CfR2ObjectBody | null>
	delete(keys: string | readonly string[]): Promise<void>
}

interface CfFetcher {
	fetch(input: Request | string, init?: RequestInit): Promise<Response>
}

interface CfDurableObjectId {
	toString(): string
}

interface CfDurableObjectStub {
	fetch(input: Request | string, init?: RequestInit): Promise<Response>
}

interface CfDurableObjectNamespace {
	idFromName(name: string): CfDurableObjectId
	get(id: CfDurableObjectId): CfDurableObjectStub
	getByName(name: string): CfDurableObjectStub
}

interface ResponseInit {
	webSocket?: CfWebSocket
}

declare var WebSocketPair: {
	new (): { 0: CfWebSocket; 1: CfWebSocket }
}

declare var WebSocketRequestResponsePair: {
	new (request: string, response: string): CfWebSocketRequestResponsePair
}

declare module 'cloudflare:workers' {
	export abstract class DurableObject<Env = Record<string, unknown>> {
		protected readonly ctx: CfDurableObjectState
		protected readonly env: Env
		constructor(ctx: CfDurableObjectState, env: Env)
	}
}
