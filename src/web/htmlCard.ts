import { HTML_CARD_CSS } from '../shared/htmlCardDesign.ts'

const CARD_CSP =
	"<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; object-src 'none'; frame-src 'none'\">"

export const HTML_CARD_SANDBOX = 'allow-scripts'
export const HTML_CARD_MIN_HEIGHT = 120
export const HTML_CARD_MAX_HEIGHT = 4096
export const HTML_CARD_BORDER_ALLOWANCE = 2
export const HTML_CARD_RATE_WINDOW_MS = 1000
export const HTML_CARD_MAX_MESSAGES_PER_WINDOW = 5

const SAFE_NONCE_PATTERN = /^[A-Za-z0-9_-]{8,128}$/

let cachedCss: string | undefined
let cachedJs: string | undefined
let cachedStaticHead = ''

export function createHtmlCardNonce(): string {
	const bytes = new Uint8Array(16)
	globalThis.crypto.getRandomValues(bytes)
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function validCardNonce(nonce: string): string {
	if (!SAFE_NONCE_PATTERN.test(nonce)) {
		throw new Error('HTML card nonce must be 8-128 URL-safe characters')
	}
	return nonce
}

function cardSizeScript(nonce: string): string {
	const safeNonce = validCardNonce(nonce)
	return `(() => {
  const nonce = ${JSON.stringify(safeNonce)}
  const postMessage = window.parent.postMessage.bind(window.parent)
  document.currentScript?.remove()
  let lastHeight = 0
  const post = () => {
    const report = document.querySelector('.mico-report')
    if (!report) return
    const rect = report.getBoundingClientRect()
    const raw = Math.ceil(Math.max(report.scrollHeight, rect.height))
    if (!Number.isFinite(raw) || raw <= 0) return
    const height = Math.min(${HTML_CARD_MAX_HEIGHT}, Math.max(${HTML_CARD_MIN_HEIGHT}, raw))
    if (height === lastHeight) return
    lastHeight = height
    postMessage({ type: 'mico-card-size', nonce, height }, '*')
  }
  const watch = () => {
    const report = document.querySelector('.mico-report')
    if (!report) return
    post()
    if (typeof ResizeObserver === 'function') new ResizeObserver(post).observe(report)
    document.fonts?.ready?.then(post)
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch, { once: true })
  else watch()
})()`
}

export interface HtmlCardSizeMessageEvent {
	readonly source: unknown
	readonly origin: string
	readonly data: unknown
}

export interface HtmlCardSizeReceiverOptions {
	readonly nonce: string
	readonly expectedSource: () => unknown
	readonly minHeight?: number
	readonly maxHeight?: number
	readonly borderAllowance?: number
	readonly windowMs?: number
	readonly maxMessagesPerWindow?: number
	readonly now?: () => number
}

export function createHtmlCardSizeReceiver(
	options: HtmlCardSizeReceiverOptions,
): (event: HtmlCardSizeMessageEvent) => number | null {
	const expectedNonce = validCardNonce(options.nonce)
	const minHeight = options.minHeight ?? HTML_CARD_MIN_HEIGHT
	const maxHeight = options.maxHeight ?? HTML_CARD_MAX_HEIGHT
	const borderAllowance = options.borderAllowance ?? HTML_CARD_BORDER_ALLOWANCE
	const windowMs = options.windowMs ?? HTML_CARD_RATE_WINDOW_MS
	const maxMessagesPerWindow = options.maxMessagesPerWindow ?? HTML_CARD_MAX_MESSAGES_PER_WINDOW
	const now = options.now ?? (() => Date.now())
	const acceptedAt: number[] = []

	return (event: HtmlCardSizeMessageEvent): number | null => {
		const frameWindow = options.expectedSource()
		// Sandboxed srcDoc iframes without allow-same-origin always emit opaque origin 'null'.
		if (!frameWindow || event.source !== frameWindow || event.origin !== 'null') {
			return null
		}
		const payload = event.data
		if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
			return null
		}
		const record = payload as Record<string, unknown>
		if (
			record.type !== 'mico-card-size' ||
			typeof record.nonce !== 'string' ||
			record.nonce !== expectedNonce ||
			typeof record.height !== 'number' ||
			!Number.isFinite(record.height) ||
			record.height <= 0 ||
			record.height > maxHeight
		) {
			return null
		}
		const currentTime = now()
		while (acceptedAt.length > 0 && currentTime - acceptedAt[0] >= windowMs) {
			acceptedAt.shift()
		}
		if (acceptedAt.length >= maxMessagesPerWindow) {
			return null
		}
		acceptedAt.push(currentTime)
		return Math.min(maxHeight, Math.max(minHeight, Math.ceil(record.height) + borderAllowance))
	}
}

function frameworkHead(bootstrapCss: string, bootstrapJs: string, nonce: string): string {
	if (cachedCss !== bootstrapCss || cachedJs !== bootstrapJs) {
		cachedCss = bootstrapCss
		cachedJs = bootstrapJs
		cachedStaticHead = `${CARD_CSP}<style>${bootstrapCss}\n${HTML_CARD_CSS}</style><script>${bootstrapJs}</script>`
	}
	return `${cachedStaticHead}<script>${cardSizeScript(nonce)}</script>`
}

function withCardTheme(document: string, theme: 'light' | 'dark'): string {
	if (theme !== 'dark') return document
	return document.replace(/<html(\b[^>]*)?>/i, (match, attrs = '') =>
		/\bdata-bs-theme\s*=/i.test(attrs) ? match : `<html${attrs} data-bs-theme="dark">`,
	)
}

export function htmlCardDocument(
	html: string,
	bootstrapCss: string,
	bootstrapJs: string,
	theme: 'light' | 'dark' = 'light',
	nonce: string = createHtmlCardNonce(),
): string {
	const framework = frameworkHead(bootstrapCss, bootstrapJs, nonce)

	if (/<head[^>]*>/i.test(html)) {
		const withFramework = html.replace(/<head[^>]*>/i, (head) => `${head}${framework}`)
		if (/<!doctype\s+html/i.test(html)) {
			const withoutDoctype = withFramework.replace(/<!doctype\s+html[^>]*>/i, '')
			if (!/<html[^>]*>/i.test(html)) {
				return withCardTheme(`<!doctype html><html>${withoutDoctype}</html>`, theme)
			}
			return withCardTheme(withFramework, theme)
		}
		if (!/<html[^>]*>/i.test(html)) {
			return withCardTheme(`<!doctype html><html>${withFramework}</html>`, theme)
		}
		return withCardTheme(withFramework, theme)
	}
	if (/<html[^>]*>/i.test(html)) {
		return withCardTheme(
			html.replace(/<html[^>]*>/i, (root) => `${root}<head>${framework}</head>`),
			theme,
		)
	}
	if (/<!doctype\s+html/i.test(html)) {
		const body = html.replace(/<!doctype\s+html[^>]*>/i, '').trim()
		return withCardTheme(
			/<body[^>]*>/i.test(body)
				? `<!doctype html><html><head>${framework}</head>${body}</html>`
				: `<!doctype html><html><head>${framework}</head><body>${body}</body></html>`,
			theme,
		)
	}
	if (/<body[^>]*>/i.test(html)) {
		return withCardTheme(`<!doctype html><html><head>${framework}</head>${html}</html>`, theme)
	}
	return withCardTheme(
		`<!doctype html><html><head>${framework}</head><body>${html}</body></html>`,
		theme,
	)
}
