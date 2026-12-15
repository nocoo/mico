import bootstrapCss from 'bootstrap/dist/css/bootstrap.min.css?raw'
import bootstrapJs from 'bootstrap/dist/js/bootstrap.bundle.min.js?raw'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { CanvasShape } from '../../shared/types'
import {
	createHtmlCardNonce,
	createHtmlCardSizeReceiver,
	HTML_CARD_SANDBOX,
	htmlCardDocument,
} from '../htmlCard'
import { useTheme } from '../theme'
import './html-card.css'

export const HtmlCardSurface = memo(function HtmlCardSurface({
	shape,
	active,
	onMeasuredHeight,
}: {
	shape: CanvasShape
	active: boolean
	onMeasuredHeight?: (height: number | null) => void
}) {
	const { resolvedTheme } = useTheme()
	const iframeRef = useRef<HTMLIFrameElement>(null)
	const [measuredHeight, setMeasuredHeight] = useState<number | null>(null)
	const cardHtml = shape.type === 'html' ? shape.html : undefined
	const hasReportLayout = Boolean(cardHtml?.includes('mico-report'))
	const card = useMemo(() => {
		if (!cardHtml) return null
		const nonce = createHtmlCardNonce()
		return {
			nonce,
			document: htmlCardDocument(cardHtml, bootstrapCss, bootstrapJs, resolvedTheme, nonce),
		}
	}, [cardHtml, resolvedTheme])

	useEffect(() => {
		if (!card || !hasReportLayout) {
			setMeasuredHeight(null)
			onMeasuredHeight?.(null)
			return
		}
		const receiveSize = createHtmlCardSizeReceiver({
			nonce: card.nonce,
			expectedSource: () => iframeRef.current?.contentWindow,
		})
		const handleMessage = (event: MessageEvent) => {
			const next = receiveSize(event)
			if (next === null) return
			setMeasuredHeight((previous) => (previous === next ? previous : next))
			onMeasuredHeight?.(next)
		}
		window.addEventListener('message', handleMessage)
		return () => window.removeEventListener('message', handleMessage)
	}, [card, hasReportLayout, onMeasuredHeight])

	const effectiveHeight = hasReportLayout && measuredHeight !== null ? measuredHeight : shape.h

	if (shape.type !== 'html') return null

	return (
		<>
			<rect
				x={shape.x}
				y={shape.y}
				width={shape.w}
				height={effectiveHeight}
				fill="transparent"
				pointerEvents="all"
			/>
			<foreignObject
				x={shape.x}
				y={shape.y}
				width={shape.w}
				height={effectiveHeight}
				overflow="visible"
				pointerEvents={active ? 'auto' : 'none'}
			>
				<div className="html-card html-card-reference-surface">
					{card ? (
						<iframe
							ref={iframeRef}
							className="html-card-frame"
							title={shape.title ?? 'HTML card'}
							sandbox={HTML_CARD_SANDBOX}
							referrerPolicy="no-referrer"
							srcDoc={card.document}
						/>
					) : null}
				</div>
			</foreignObject>
		</>
	)
})
