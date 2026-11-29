import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { createNodeTimerScheduler, type RealtimeSocket, type RoomScheduler } from './realtime.ts'
import { extractWhiteboardToken, Whiteboards } from './whiteboards.ts'

interface FakeSocket extends RealtimeSocket {
	readonly sent: string[]
	closedCode?: number
	closedReason?: string
}

function createFakeSocket(): FakeSocket {
	const sent: string[] = []
	let open = true
	return {
		sent,
		get isOpen() {
			return open
		},
		send(payload) {
			if (open) sent.push(payload)
		},
		close(code, reason) {
			open = false
			this.closedCode = code
			this.closedReason = reason
		},
		terminate() {
			open = false
		},
	}
}

function createFakeScheduler(): {
	scheduler: RoomScheduler
	pending: Map<string, () => void>
	fire(key: string): void
} {
	const pending = new Map<string, () => void>()
	return {
		pending,
		scheduler: {
			schedule(key, _delayMs, callback) {
				pending.set(key, callback)
			},
			cancel(key) {
				pending.delete(key)
			},
			clear() {
				pending.clear()
			},
		},
		fire(key) {
			const cb = pending.get(key)
			pending.delete(key)
			cb?.()
		},
	}
}

test('extractWhiteboardToken prioritizes header and matches query case-insensitively', () => {
	const url = new URL('https://mico.hexly.ai/api/events?whiteboardSession=from-query')
	assert.equal(extractWhiteboardToken(undefined, url), 'from-query')
	assert.equal(extractWhiteboardToken('from-header', url), 'from-header')
	assert.equal(extractWhiteboardToken(null, new URL('https://mico.hexly.ai/api/events')), undefined)
})

test('Whiteboards manages presenter requests, transfer, invite, and disconnect without Node timers', async () => {
	const fakeScheduler = createFakeScheduler()
	let changeCount = 0
	const boards = new Whiteboards({
		scheduler: fakeScheduler.scheduler,
		heartbeatIntervalMs: 0,
		onStateChange: () => {
			changeCount += 1
		},
	})

	try {
		const aliceSession = await boards.join(
			{ whiteboardid: 'demo', username: 'Alice', sharer: true, clientId: randomUUID() },
			'demo',
		)
		const bobSession = await boards.join(
			{ whiteboardid: 'demo', username: 'Bob', sharer: false, clientId: randomUUID() },
			'demo',
		)
		await assert.rejects(() =>
			boards.join(
				{ whiteboardid: 'demo', username: 'Carol', sharer: true, clientId: randomUUID() },
				'demo',
			),
		)

		const aliceSocket = createFakeSocket()
		const bobSocket = createFakeSocket()
		const aliceMember = boards.resolve(aliceSession.token, 'demo')
		const bobMember = boards.resolve(bobSession.token, 'demo')
		assert.ok(aliceMember && bobMember)
		assert.equal(boards.attach(aliceMember, aliceSocket), true)
		assert.equal(boards.attach(bobMember, bobSocket), true)

		boards.requirePresenter(aliceMember)
		assert.equal(boards.demoActor(bobMember).presenter, false)

		boards.handleMessage(
			bobMember,
			JSON.stringify({ type: 'request-presenter', requested: true }),
			bobSocket,
		)
		assert.equal(fakeScheduler.pending.size, 1)
		fakeScheduler.fire('demo:demo')

		boards.requirePresenter(bobMember)
		assert.throws(() => boards.requirePresenter(aliceMember))

		boards.handleMessage(
			bobMember,
			JSON.stringify({ type: 'invite-presenter', targetMemberId: aliceMember.member.id }),
			bobSocket,
		)
		boards.handleMessage(
			aliceMember,
			JSON.stringify({ type: 'respond-presenter-invite', accept: true }),
			aliceSocket,
		)
		boards.requirePresenter(aliceMember)

		boards.handleClose(aliceMember, aliceSocket)
		boards.requirePresenter(bobMember)
		assert.ok(changeCount >= 5)
	} finally {
		boards.close()
	}
})

test('Whiteboards snapshotState and restoreState preserve active presenter across hibernation', async () => {
	const schedulerA = createFakeScheduler()
	const first = new Whiteboards({
		scheduler: schedulerA.scheduler,
		heartbeatIntervalMs: 0,
	})
	const alice = await first.join(
		{ whiteboardid: 'demo', username: 'Alice', sharer: true, clientId: randomUUID() },
		'demo',
	)
	const bob = await first.join(
		{ whiteboardid: 'demo', username: 'Bob', sharer: false, clientId: randomUUID() },
		'demo',
	)
	const aliceMember = first.resolve(alice.token, 'demo')
	const bobMember = first.resolve(bob.token, 'demo')
	assert.ok(aliceMember && bobMember)
	first.attach(aliceMember, createFakeSocket())
	first.attach(bobMember, createFakeSocket())
	first.handleMessage(bobMember, JSON.stringify({ type: 'request-presenter', requested: true }))
	const snapshot = first.snapshotState()
	first.close()

	const schedulerB = createFakeScheduler()
	const restored = new Whiteboards({
		scheduler: schedulerB.scheduler,
		heartbeatIntervalMs: 0,
	})
	const rewrappedAlice = createFakeSocket()
	const rewrappedBob = createFakeSocket()
	restored.restoreState(
		snapshot,
		new Map([
			[alice.token, rewrappedAlice],
			[bob.token, rewrappedBob],
		]),
	)
	const restoredAlice = restored.resolve(alice.token, 'demo')
	const restoredBob = restored.resolve(bob.token, 'demo')
	assert.ok(restoredAlice && restoredBob)
	restored.requirePresenter(restoredAlice)
	assert.equal(restored.demoActor(restoredBob).presenter, false)

	restored.handleAutoApproveTimeout('demo:demo')
	restored.requirePresenter(restoredBob)
	const latestPresence = JSON.parse(rewrappedBob.sent.at(-1) ?? '{}') as { presenterId?: string }
	assert.equal(latestPresence.presenterId, bob.member.id)
	restored.close()
})

test('createNodeTimerScheduler schedules, reschedules, cancels, and clears timeouts', async () => {
	const scheduler = createNodeTimerScheduler()
	let calls = 0
	scheduler.schedule('room-a', 15, () => {
		calls += 1
	})
	scheduler.schedule('room-a', 15, () => {
		calls += 10
	})
	scheduler.schedule('room-b', 15, () => {
		calls += 100
	})
	scheduler.cancel('room-b')
	scheduler.cancel('missing')
	await new Promise((resolve) => setTimeout(resolve, 45))
	assert.equal(calls, 10)

	scheduler.schedule('room-c', 50, () => {
		calls += 1000
	})
	scheduler.clear?.()
	await new Promise((resolve) => setTimeout(resolve, 65))
	assert.equal(calls, 10)
})
