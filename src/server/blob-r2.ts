import type { BlobStore } from './blob.ts'

export interface R2ObjectBodyLike {
	readonly httpMetadata?: { readonly contentType?: string }
	arrayBuffer(): Promise<ArrayBuffer>
}

export interface R2BucketLike {
	put(
		key: string,
		value: Uint8Array,
		options?: { httpMetadata?: { contentType?: string } },
	): Promise<unknown>
	get(key: string): Promise<R2ObjectBodyLike | null>
	delete(key: string): Promise<void>
}

export function createR2BlobStore(bucket: R2BucketLike): BlobStore {
	return {
		async put(key, bytes, contentType) {
			await bucket.put(key, bytes, { httpMetadata: { contentType } })
		},
		async get(key) {
			const object = await bucket.get(key)
			if (!object) return undefined
			const bytes = new Uint8Array(await object.arrayBuffer())
			const contentType = object.httpMetadata?.contentType || 'application/octet-stream'
			return { bytes, contentType }
		},
		async delete(key) {
			await bucket.delete(key)
		},
	}
}
