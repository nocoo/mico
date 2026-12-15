import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	createHtmlCardNonce,
	createHtmlCardSizeReceiver,
	HTML_CARD_BORDER_ALLOWANCE,
	HTML_CARD_MAX_HEIGHT,
	HTML_CARD_MAX_MESSAGES_PER_WINDOW,
	HTML_CARD_MIN_HEIGHT,
	HTML_CARD_RATE_WINDOW_MS,
	HTML_CARD_SANDBOX,
	htmlCardDocument,
} from './htmlCard.ts'

const bootstrapCss = '.bootstrap-probe { color: blue }'
const bootstrapJs = 'window.bootstrapProbe = true'

test('HTML cards embed Bootstrap, scripts and a restrictive CSP', () => {
	assert.equal(HTML_CARD_SANDBOX, 'allow-scripts')

	const withHead = htmlCardDocument(
		'<!doctype html><html><head><title>x</title><style>.user { color: red }</style></head><body></body></html>',
		bootstrapCss,
		bootstrapJs,
	)
	assert.match(withHead, /<head><meta http-equiv="Content-Security-Policy"/)
	assert.match(withHead, /default-src 'none'/)
	assert.match(withHead, /script-src 'unsafe-inline'/)
	assert.match(withHead, /style-src 'unsafe-inline'/)
	assert.match(withHead, /img-src data:/)
	assert.match(withHead, /font-src data:/)
	assert.match(withHead, /<style>\.bootstrap-probe/)
	assert.match(withHead, /\.mico-report/)
	assert.match(withHead, /\.mico-panel/)
	assert.match(withHead, /\.mico-sky/)
	assert.match(withHead, /\.mico-mint/)
	assert.match(withHead, /\.mico-lemon/)
	assert.match(withHead, /\.mico-peach/)
	assert.match(withHead, /\.mico-pink/)
	assert.match(withHead, /\.mico-grape/)
	assert.match(withHead, /\.mico-stack/)
	assert.match(withHead, /\.mico-badge/)
	assert.match(withHead, /mico-card-size/)
	assert.match(withHead, /<script>window\.bootstrapProbe = true<\/script>/)
	assert.ok(withHead.indexOf('.bootstrap-probe') < withHead.indexOf('.user'))
	assert.ok(withHead.indexOf('.mico-report') < withHead.indexOf('.user'))
	assert.ok(withHead.indexOf('.mico-mint') < withHead.indexOf('.user'))

	const withoutHead = htmlCardDocument(
		'<html><body><h1>Hi</h1></body></html>',
		bootstrapCss,
		bootstrapJs,
	)
	assert.match(withoutHead, /<html><head><meta http-equiv="Content-Security-Policy"/)
	assert.match(withoutHead, /<\/head><body>/)

	const headOnly = htmlCardDocument(
		'<!doctype html><head><title>x</title></head><body><p>Hi</p></body>',
		bootstrapCss,
		bootstrapJs,
	)
	assert.match(headOnly, /^<!doctype html><html><head>/)
	assert.match(headOnly, /<\/head><body><p>Hi<\/p><\/body><\/html>$/)

	const fragment = htmlCardDocument(
		'<p>fragment</p><script>ran = true</script>',
		bootstrapCss,
		bootstrapJs,
	)
	assert.match(fragment, /^<!doctype html><html><head><meta http-equiv="Content-Security-Policy"/)
	assert.match(fragment, /<body><p>fragment<\/p><script>ran = true<\/script><\/body><\/html>$/)

	const darkFragment = htmlCardDocument('<p>fragment</p>', bootstrapCss, bootstrapJs, 'dark')
	assert.match(darkFragment, /^<!doctype html><html data-bs-theme="dark"><head>/)
	assert.match(darkFragment, /color-scheme: dark/)

	const headWithoutHtml = htmlCardDocument(
		'<head><title>t</title></head><body>hi</body>',
		bootstrapCss,
		bootstrapJs,
	)
	assert.match(headWithoutHtml, /^<!doctype html><html><head>/)

	const doctypeBodyOnly = htmlCardDocument(
		'<!doctype html><body><p>Body</p></body>',
		bootstrapCss,
		bootstrapJs,
	)
	assert.match(
		doctypeBodyOnly,
		/^<!doctype html><html><head>[\s\S]*<\/head><body><p>Body<\/p><\/body><\/html>$/,
	)

	const doctypeFragment = htmlCardDocument('<!doctype html><p>Text</p>', bootstrapCss, bootstrapJs)
	assert.match(
		doctypeFragment,
		/^<!doctype html><html><head>[\s\S]*<\/head><body><p>Text<\/p><\/body><\/html>$/,
	)

	const bodyOnly = htmlCardDocument('<body><p>Only body</p></body>', bootstrapCss, bootstrapJs)
	assert.match(
		bodyOnly,
		/^<!doctype html><html><head>[\s\S]*<\/head><body><p>Only body<\/p><\/body><\/html>$/,
	)
})

test('HTML card embeds per-instance random nonce and strips its script tag before user scripts run', () => {
	const nonceA = createHtmlCardNonce()
	const nonceB = createHtmlCardNonce()
	assert.match(nonceA, /^[0-9a-f]{32}$/)
	assert.match(nonceB, /^[0-9a-f]{32}$/)
	assert.notEqual(nonceA, nonceB)

	const docA = htmlCardDocument(
		'<main class="mico-report">A</main>',
		bootstrapCss,
		bootstrapJs,
		'light',
		nonceA,
	)
	const docB = htmlCardDocument(
		'<main class="mico-report">B</main>',
		bootstrapCss,
		bootstrapJs,
		'light',
		nonceB,
	)
	assert.ok(docA.includes(`const nonce = ${JSON.stringify(nonceA)}`))
	assert.ok(!docA.includes(nonceB))
	assert.ok(docB.includes(`const nonce = ${JSON.stringify(nonceB)}`))
	assert.ok(docA.includes('document.currentScript?.remove()'))
	assert.ok(docA.includes(`Math.min(${HTML_CARD_MAX_HEIGHT}`))

	assert.throws(() =>
		htmlCardDocument('<p>x</p>', bootstrapCss, bootstrapJs, 'light', 'bad<script>'),
	)
	assert.throws(() => htmlCardDocument('<p>x</p>', bootstrapCss, bootstrapJs, 'light', 'short'))
})

test('createHtmlCardSizeReceiver enforces source, origin, nonce, height bounds, and rate limit', () => {
	const frameWindow = { id: 'card-frame-1' }
	const otherWindow = { id: 'card-frame-2' }
	const nonce = createHtmlCardNonce()
	const otherNonce = createHtmlCardNonce()
	let now = 10_000

	const receive = createHtmlCardSizeReceiver({
		nonce,
		expectedSource: () => frameWindow,
		now: () => now,
	})

	// Missing, empty, non-string, or wrong nonce are blocked
	assert.equal(
		receive({ source: frameWindow, origin: 'null', data: { type: 'mico-card-size', height: 300 } }),
		null,
	)
	assert.equal(
		receive({
			source: frameWindow,
			origin: 'null',
			data: { type: 'mico-card-size', nonce: '', height: 300 },
		}),
		null,
	)
	assert.equal(
		receive({
			source: frameWindow,
			origin: 'null',
			data: { type: 'mico-card-size', nonce: 12345, height: 300 },
		}),
		null,
	)
	assert.equal(
		receive({
			source: frameWindow,
			origin: 'null',
			data: { type: 'mico-card-size', nonce: otherNonce, height: 300 },
		}),
		null,
	)

	// Wrong source or non-sandboxed origin are blocked
	assert.equal(
		receive({
			source: otherWindow,
			origin: 'null',
			data: { type: 'mico-card-size', nonce, height: 300 },
		}),
		null,
	)
	assert.equal(
		receive({
			source: frameWindow,
			origin: 'https://mico.hexly.ai',
			data: { type: 'mico-card-size', nonce, height: 300 },
		}),
		null,
	)

	// Malformed payloads and invalid / out-of-bounds heights are blocked
	for (const data of [
		null,
		'string',
		['array'],
		{ type: 'other', nonce, height: 300 },
		{ type: 'mico-card-size', nonce, height: '300' },
		{ type: 'mico-card-size', nonce, height: Number.NaN },
		{ type: 'mico-card-size', nonce, height: Number.POSITIVE_INFINITY },
		{ type: 'mico-card-size', nonce, height: Number.NEGATIVE_INFINITY },
		{ type: 'mico-card-size', nonce, height: 0 },
		{ type: 'mico-card-size', nonce, height: -50 },
		{ type: 'mico-card-size', nonce, height: HTML_CARD_MAX_HEIGHT + 1 },
		{ type: 'mico-card-size', nonce, height: 1_000_000 },
	]) {
		assert.equal(receive({ source: frameWindow, origin: 'null', data }), null)
	}

	// Normal valid messages pass with min floor and max cap applied
	assert.equal(
		receive({
			source: frameWindow,
			origin: 'null',
			data: { type: 'mico-card-size', nonce, height: 40 },
		}),
		HTML_CARD_MIN_HEIGHT,
	)
	assert.equal(
		receive({
			source: frameWindow,
			origin: 'null',
			data: { type: 'mico-card-size', nonce, height: 320.2 },
		}),
		321 + HTML_CARD_BORDER_ALLOWANCE,
	)
	assert.equal(
		receive({
			source: frameWindow,
			origin: 'null',
			data: { type: 'mico-card-size', nonce, height: HTML_CARD_MAX_HEIGHT },
		}),
		HTML_CARD_MAX_HEIGHT,
	)

	// Fill remaining rate-limit window budget, then verify high-frequency flood is blocked
	for (let i = 3; i < HTML_CARD_MAX_MESSAGES_PER_WINDOW; i++) {
		assert.equal(
			receive({
				source: frameWindow,
				origin: 'null',
				data: { type: 'mico-card-size', nonce, height: 200 + i },
			}),
			200 + i + HTML_CARD_BORDER_ALLOWANCE,
		)
	}
	for (let burst = 0; burst < 20; burst++) {
		assert.equal(
			receive({
				source: frameWindow,
				origin: 'null',
				data: { type: 'mico-card-size', nonce, height: 250 + burst },
			}),
			null,
		)
	}

	// After the rate-limit window slides, legitimate resize messages work again
	now += HTML_CARD_RATE_WINDOW_MS
	assert.equal(
		receive({
			source: frameWindow,
			origin: 'null',
			data: { type: 'mico-card-size', nonce, height: 500 },
		}),
		500 + HTML_CARD_BORDER_ALLOWANCE,
	)
})
