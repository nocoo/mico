export interface RealtimeSocket {
	readonly isOpen: boolean
	send(payload: string): void
	close(code?: number, reason?: string): void
	terminate(): void
	ping?(): void
}

export interface RoomScheduler {
	schedule(key: string, delayMs: number, callback: () => void): void
	cancel(key: string): void
	clear?(): void
}

export function createNodeTimerScheduler(): RoomScheduler {
	const timers = new Map<string, ReturnType<typeof setTimeout>>()
	return {
		schedule(key, delayMs, callback) {
			const existing = timers.get(key)
			if (existing) clearTimeout(existing)
			const timer = setTimeout(() => {
				timers.delete(key)
				callback()
			}, delayMs)
			if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
				;(timer as { unref?: () => void }).unref?.()
			}
			timers.set(key, timer)
		},
		cancel(key) {
			const existing = timers.get(key)
			if (!existing) return
			clearTimeout(existing)
			timers.delete(key)
		},
		clear() {
			for (const timer of timers.values()) clearTimeout(timer)
			timers.clear()
		},
	}
}
