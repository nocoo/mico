import { getConnectorAnchors } from '../shared/anchors.ts'
import {
	hasVisibleNoteLabel,
	NOTE_MIN_LABELED_HEIGHT,
	noteLabelHeightDelta,
} from '../shared/noteLayout.ts'
import type {
	ActionItem,
	Board,
	BrushStyle,
	CanvasDetail,
	CanvasSnapshot,
	CanvasSummary,
	Connector,
	Operation,
	Shape,
	ShapeType,
} from '../shared/types.ts'
import {
	ANCHOR_COUNTS,
	connectionCompatible,
	OBJECT_EDIT_FORBIDDEN_MESSAGE,
} from '../shared/types.ts'
import { type BlobStore, imageBlobKey } from './blob.ts'
import { canvasPreview } from './preview.ts'
import {
	createMutex,
	type Sql,
	type SqlDialect,
	type SqlTransaction,
	type SqlTransactionOptions,
	type SqlValue,
} from './sql.ts'

export class OperationError extends Error {
	readonly status: number
	readonly code: string

	constructor(status: number, code: string, message: string) {
		super(message)
		this.status = status
		this.code = code
	}
}

function invalid(message: string): never {
	throw new OperationError(400, 'INVALID_REQUEST', message)
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactKeys(
	value: Record<string, unknown>,
	required: readonly string[],
	optional: readonly string[] = [],
): boolean {
	const allowed = new Set([...required, ...optional])
	return (
		required.every((key) => Object.hasOwn(value, key)) &&
		Object.keys(value).every((key) => allowed.has(key))
	)
}

function validId(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0
}

function validColor(value: unknown): value is string {
	return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
}

function validFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value)
}

const SHAPE_TYPES = new Set<string>([
	'rectangle',
	'ellipse',
	'text',
	'line',
	'path',
	'frame',
	'note',
	'html',
	'image',
	'actions',
	'connector',
])
export const MAX_CANVAS_IMAGES = 5
export const DEFAULT_UNATTACHED_IMAGE_TTL_MS = 5 * 60 * 1000
export const DEFAULT_MAX_TENANT_IMAGES = 100
export const DEFAULT_MAX_TENANT_BYTES = 250 * 1024 * 1024
export const DEFAULT_MAX_OWNER_IMAGES = 20
export const DEFAULT_MAX_OWNER_BYTES = 50 * 1024 * 1024
const MAX_HTML_LENGTH = 200_000
const MAX_ACTION_ITEMS = 200
const MAX_ACTION_ITEM_TEXT = 6000

function validTitle(value: unknown, label: string): void {
	if (typeof value !== 'string' || value.trim().length === 0 || value.length > 120) {
		invalid(`${label} must be a non-empty string of at most 120 characters`)
	}
}

function validHtml(value: unknown): void {
	if (typeof value !== 'string' || value.length > MAX_HTML_LENGTH) {
		invalid(`html must be a string of at most ${MAX_HTML_LENGTH} characters`)
	}
}

function validLabel(value: unknown): void {
	if (typeof value !== 'string' || value.length > 120) {
		invalid('label must be a string of at most 120 characters')
	}
}

function validateActionItems(value: unknown): asserts value is ActionItem[] {
	if (!Array.isArray(value) || value.length > MAX_ACTION_ITEMS) {
		invalid(`action items must be an array of at most ${MAX_ACTION_ITEMS} entries`)
	}
	const ids = new Set<string>()
	for (const item of value) {
		if (!isObject(item) || !hasExactKeys(item, ['id', 'text', 'done']))
			invalid('invalid action item')
		if (!validId(item.id) || item.id.length > 64) {
			invalid('action item id must be a non-empty string of at most 64 characters')
		}
		if (ids.has(item.id)) invalid(`duplicate action item id: ${item.id}`)
		ids.add(item.id)
		if (
			typeof item.text !== 'string' ||
			item.text.trim().length === 0 ||
			item.text.length > MAX_ACTION_ITEM_TEXT
		) {
			invalid(`action item text must be non-empty and at most ${MAX_ACTION_ITEM_TEXT} characters`)
		}
		if (typeof item.done !== 'boolean') invalid('action item done must be a boolean')
	}
}

function validateGeometry(value: Record<string, unknown>): void {
	for (const key of ['x', 'y', 'w', 'h']) {
		if (!validFiniteNumber(value[key])) invalid(`${key} must be a finite number`)
	}
	if (value.type !== 'line' && ((value.w as number) < 0 || (value.h as number) < 0)) {
		invalid('shape width and height must be non-negative')
	}
}

function validateShapeShape(value: unknown): asserts value is Shape {
	if (!isObject(value)) invalid('shape must be an object')
	if (!validId(value.id)) invalid('shape id must be a non-empty string')
	if (typeof value.type !== 'string' || !SHAPE_TYPES.has(value.type)) invalid('invalid shape type')
	if (!validColor(value.color)) invalid('shape color must be a non-empty string')

	if (value.type === 'connector') {
		if (!hasExactKeys(value, ['id', 'type', 'from', 'to', 'color'], ['fromAnchor', 'toAnchor'])) {
			invalid('invalid connector shape')
		}
		if (!validId(value.from) || !validId(value.to)) {
			invalid('connector endpoints must be non-empty shape ids')
		}
		if (value.from === value.to) invalid('connector endpoints must be different')
		for (const key of ['fromAnchor', 'toAnchor']) {
			if (!Object.hasOwn(value, key)) continue
			const index = value[key]
			if (!Number.isInteger(index) || (index as number) < 0) {
				invalid(`connector ${key} must be a non-negative integer`)
			}
		}
		return
	}

	const base = ['id', 'type', 'x', 'y', 'w', 'h', 'color']
	if (value.type === 'frame') {
		if (!hasExactKeys(value, base, ['title', 'backgroundImageId', 'backgroundFit'])) {
			invalid('invalid frame shape')
		}
		validTitle(value.title, 'frame title')
		if (Object.hasOwn(value, 'backgroundImageId') && !validId(value.backgroundImageId)) {
			invalid('frame backgroundImageId must be a non-empty shape id')
		}
		if (
			Object.hasOwn(value, 'backgroundFit') &&
			value.backgroundFit !== 'cover' &&
			value.backgroundFit !== 'contain' &&
			value.backgroundFit !== 'stretch'
		) {
			invalid('frame backgroundFit must be cover, contain or stretch')
		}
	} else if (value.type === 'image') {
		if (!hasExactKeys(value, [...base, 'imageId'], ['frameId'])) {
			invalid('invalid image shape')
		}
		if (!validId(value.imageId)) invalid('imageId must be a non-empty asset id')
	} else if (value.type === 'html') {
		if (!hasExactKeys(value, [...base, 'title', 'html'], ['frameId'])) {
			invalid('invalid html shape')
		}
		validTitle(value.title, 'html title')
		validHtml(value.html)
	} else if (value.type === 'actions') {
		if (!hasExactKeys(value, [...base, 'title', 'items'], ['frameId'])) {
			invalid('invalid actions shape')
		}
		validTitle(value.title, 'action card title')
		validateActionItems(value.items)
	} else if (value.type === 'note') {
		if (!hasExactKeys(value, base, ['text', 'label', 'frameId'])) {
			invalid('invalid note shape')
		}
	} else if (value.type === 'text') {
		if (!hasExactKeys(value, base, ['text', 'frameId', 'font', 'fontSize', 'fontWeight'])) {
			invalid('invalid text shape')
		}
	} else if (value.type === 'path') {
		if (!hasExactKeys(value, [...base, 'points', 'brush', 'strokeWidth'], ['frameId'])) {
			invalid('invalid path shape')
		}
		validatePath(value)
	} else if (value.type === 'line') {
		if (!hasExactKeys(value, base, ['text', 'frameId'])) invalid('invalid canvas shape')
	} else if (!hasExactKeys(value, base, ['text', 'frameId'])) {
		invalid('invalid canvas shape')
	}

	validateGeometry(value)
	if (Object.hasOwn(value, 'text') && typeof value.text !== 'string') {
		invalid('shape text must be a string')
	}
	if (Object.hasOwn(value, 'label')) validLabel(value.label)
	if (Object.hasOwn(value, 'frameId') && !validId(value.frameId)) {
		invalid('frameId must be a non-empty shape id')
	}
	if (Object.hasOwn(value, 'font')) {
		const font = value.font
		if (font !== 'sans' && font !== 'serif' && font !== 'hand' && font !== 'mono') {
			invalid('text font must be sans, serif, hand or mono')
		}
	}
	if (Object.hasOwn(value, 'fontSize')) {
		if (!validFiniteNumber(value.fontSize) || value.fontSize < 8 || value.fontSize > 256) {
			invalid('text fontSize must be between 8 and 256')
		}
	}
	if (Object.hasOwn(value, 'fontWeight')) {
		if (!validFiniteNumber(value.fontWeight) || value.fontWeight < 100 || value.fontWeight > 900) {
			invalid('text fontWeight must be between 100 and 900')
		}
	}
}

function validBrush(value: unknown): value is BrushStyle {
	return value === 'pencil' || value === 'marker' || value === 'brush'
}

function validStrokeWidth(value: unknown): value is number {
	return validFiniteNumber(value) && value >= 1 && value <= 64
}

function validatePoints(value: unknown, w: number, h: number): void {
	if (!Array.isArray(value) || value.length < 2 || value.length > 4096) {
		invalid('path points must contain between 2 and 4096 points')
	}
	for (const point of value) {
		if (!isObject(point) || !hasExactKeys(point, ['x', 'y'])) invalid('invalid path point')
		if (!validFiniteNumber(point.x) || !validFiniteNumber(point.y)) {
			invalid('path point coordinates must be finite numbers')
		}
		if (point.x < 0 || point.x > w || point.y < 0 || point.y > h) {
			invalid('path points must stay inside the path bounds')
		}
	}
}

function validatePath(value: Record<string, unknown>): void {
	if (!validBrush(value.brush)) invalid('path brush must be pencil, marker or brush')
	if (!validStrokeWidth(value.strokeWidth)) {
		invalid('path strokeWidth must be between 1 and 64')
	}
	for (const key of ['x', 'y', 'w', 'h']) {
		if (!validFiniteNumber(value[key])) invalid(`${key} must be a finite number`)
	}
	if ((value.w as number) < 0 || (value.h as number) < 0) {
		invalid('path width and height must be non-negative')
	}
	validatePoints(value.points, value.w as number, value.h as number)
}

function validateBoardState(board: Board, assetIds?: Set<string>): void {
	if (!isObject(board) || !Number.isInteger(board.revision) || board.revision < 0) {
		invalid('invalid board revision')
	}
	if (!Array.isArray(board.shapes)) invalid('invalid board shapes')

	const ids = new Set<string>()
	const byId = new Map<string, Shape>()
	const frameIds = new Set<string>()
	for (const shape of board.shapes) {
		validateShapeShape(shape)
		if (ids.has(shape.id)) invalid(`duplicate shape id: ${shape.id}`)
		ids.add(shape.id)
		byId.set(shape.id, shape)
		if (shape.type === 'frame') frameIds.add(shape.id)
	}

	for (const shape of board.shapes) {
		if (shape.type === 'connector') {
			validateConnectorReferences(shape, board.shapes, byId)
		} else {
			if (shape.frameId && !frameIds.has(shape.frameId)) {
				invalid(`shape ${shape.id} references a missing frame ${shape.frameId}`)
			}
			if (shape.type === 'image') {
				if (!shape.imageId) invalid(`image ${shape.id} must reference an asset`)
				if (assetIds && !assetIds.has(shape.imageId)) {
					invalid(`image ${shape.id} references missing asset ${shape.imageId}`)
				}
			}
			if (shape.type === 'frame' && shape.backgroundImageId) {
				const image = byId.get(shape.backgroundImageId)
				if (image?.type !== 'image') {
					invalid(
						`frame ${shape.id} references an invalid background image ${shape.backgroundImageId}`,
					)
				}
				if (!shape.backgroundFit) shape.backgroundFit = 'cover'
			}
		}
	}
}

function validateConnectorReferences(
	connector: Connector,
	shapes: Shape[],
	byId?: ReadonlyMap<string, Shape>,
): void {
	const from = byId ? byId.get(connector.from) : shapes.find((shape) => shape.id === connector.from)
	const to = byId ? byId.get(connector.to) : shapes.find((shape) => shape.id === connector.to)
	if (!from || from.type === 'connector' || !to || to.type === 'connector') {
		invalid(`connector ${connector.id} has an invalid endpoint reference`)
	}
	if (!connectionCompatible(from.type, to.type)) {
		invalid(`connector ${connector.id} cannot join a frame to a non-frame shape`)
	}
	if (connector.fromAnchor !== undefined && connector.fromAnchor >= ANCHOR_COUNTS[from.type]) {
		invalid(`connector ${connector.id} fromAnchor is out of range for shape ${from.id}`)
	}
	if (connector.toAnchor !== undefined && connector.toAnchor >= ANCHOR_COUNTS[to.type]) {
		invalid(`connector ${connector.id} toAnchor is out of range for shape ${to.id}`)
	}
}

function migrateLegacyShapes(shapes: unknown): { shapes: unknown; changed: boolean } {
	if (!Array.isArray(shapes)) return { shapes, changed: false }
	const types = new Map<string, string>()
	const retired = new Set<string>()
	for (const shape of shapes) {
		if (!isObject(shape) || typeof shape.id !== 'string' || typeof shape.type !== 'string') continue
		types.set(shape.id, shape.type)
		if (shape.type === 'widget') retired.add(shape.id)
	}
	const kept = shapes.filter((shape) => {
		if (!isObject(shape)) return true
		if (shape.type === 'widget') return false
		return !(
			shape.type === 'connector' &&
			((typeof shape.from === 'string' && retired.has(shape.from)) ||
				(typeof shape.to === 'string' && retired.has(shape.to)))
		)
	})
	const compatible = kept.filter((shape) => {
		if (!isObject(shape) || shape.type !== 'connector') return true
		const from = typeof shape.from === 'string' ? types.get(shape.from) : undefined
		const to = typeof shape.to === 'string' ? types.get(shape.to) : undefined
		if (!from || !to || from === 'connector' || to === 'connector') return true
		return (from === 'frame') === (to === 'frame')
	})
	return { shapes: compatible, changed: compatible.length !== shapes.length }
}

function cloneBoard(board: Board): Board {
	return {
		revision: board.revision,
		...(board.objectOwners ? { objectOwners: { ...board.objectOwners } } : {}),
		shapes: board.shapes.map((shape) => ({
			...shape,
			...(shape.type === 'actions' ? { items: shape.items?.map((item) => ({ ...item })) } : {}),
		})) as Shape[],
	}
}

function findShape(board: Board, id: string, byId?: ReadonlyMap<string, Shape>): Shape | undefined {
	return byId ? byId.get(id) : board.shapes.find((shape) => shape.id === id)
}

const PATCH_KEYS: Record<ShapeType | 'connector', readonly string[]> = {
	rectangle: ['x', 'y', 'w', 'h', 'color', 'text', 'frameId'],
	ellipse: ['x', 'y', 'w', 'h', 'color', 'text', 'frameId'],
	note: ['x', 'y', 'w', 'h', 'color', 'text', 'label', 'frameId'],
	line: ['x', 'y', 'w', 'h', 'color', 'text', 'frameId'],
	text: ['x', 'y', 'w', 'h', 'color', 'text', 'frameId', 'font', 'fontSize', 'fontWeight'],
	path: ['x', 'y', 'w', 'h', 'color', 'frameId', 'points', 'brush', 'strokeWidth'],
	frame: ['x', 'y', 'w', 'h', 'color', 'title', 'backgroundImageId', 'backgroundFit'],
	image: ['x', 'y', 'w', 'h', 'color', 'imageId', 'frameId'],
	html: ['x', 'y', 'w', 'h', 'color', 'title', 'html', 'frameId'],
	actions: ['x', 'y', 'w', 'h', 'color', 'title', 'items', 'frameId'],
	connector: ['from', 'to', 'color', 'fromAnchor', 'toAnchor'],
}

function validatePatch(target: Shape, patch: Record<string, unknown>): void {
	const allowed = new Set(PATCH_KEYS[target.type])
	for (const key of Object.keys(patch)) {
		if (!allowed.has(key)) invalid(`patch key ${key} is not valid for this shape type`)
	}

	if (target.type === 'connector') {
		for (const key of ['from', 'to']) {
			if (Object.hasOwn(patch, key) && !validId(patch[key])) {
				invalid(`connector ${key} must be a non-empty shape id`)
			}
		}
		for (const key of ['fromAnchor', 'toAnchor']) {
			if (!Object.hasOwn(patch, key)) continue
			const index = patch[key]
			if (!Number.isInteger(index) || (index as number) < 0) {
				invalid(`connector ${key} must be a non-negative integer`)
			}
		}
		return
	}

	for (const key of ['x', 'y', 'w', 'h']) {
		if (Object.hasOwn(patch, key) && !validFiniteNumber(patch[key])) {
			invalid(`${key} must be a finite number`)
		}
	}
	if (target.type !== 'line' && Object.hasOwn(patch, 'w') && (patch.w as number) < 0)
		invalid('shape width must be non-negative')
	if (target.type !== 'line' && Object.hasOwn(patch, 'h') && (patch.h as number) < 0)
		invalid('shape height must be non-negative')
	if (Object.hasOwn(patch, 'frameId')) {
		if (patch.frameId !== null && !validId(patch.frameId)) {
			invalid('frameId must be a non-empty shape id or null')
		}
	}
	if (Object.hasOwn(patch, 'title')) validTitle(patch.title, 'title')
	if (Object.hasOwn(patch, 'backgroundImageId')) {
		if (patch.backgroundImageId !== null && !validId(patch.backgroundImageId)) {
			invalid('backgroundImageId must be a non-empty shape id or null')
		}
	}
	if (
		Object.hasOwn(patch, 'backgroundFit') &&
		patch.backgroundFit !== 'cover' &&
		patch.backgroundFit !== 'contain' &&
		patch.backgroundFit !== 'stretch'
	) {
		invalid('backgroundFit must be cover, contain or stretch')
	}
	if (target.type === 'path' && ['points', 'w', 'h'].some((key) => Object.hasOwn(patch, key))) {
		validatePoints(
			Object.hasOwn(patch, 'points') ? patch.points : target.points,
			(patch.w as number | undefined) ?? target.w,
			(patch.h as number | undefined) ?? target.h,
		)
	}
}

interface CanvasMeta {
	id: string
	name: string
	revision: number
	created_at: string
	updated_at: string
}

interface CanvasRow extends CanvasMeta {
	shapes: string
}

const DEFAULT_CANVAS_ID = 'main'
const DEFAULT_CANVAS_NAME = 'My canvas'
const MAX_CANVAS_NAME = 80
const MAX_CANVAS_ID = 120

function validCanvasName(value: unknown): string {
	if (typeof value !== 'string') invalid('canvas name must be a string')
	const name = value.trim()
	if (name.length === 0 || name.length > MAX_CANVAS_NAME) {
		invalid(`canvas name must be between 1 and ${MAX_CANVAS_NAME} characters`)
	}
	for (const character of name) {
		const code = character.codePointAt(0) ?? 0
		if (code < 0x20 || code === 0x7f) invalid('canvas name must not contain control characters')
	}
	return name
}

function validCanvasId(value: unknown): string {
	if (typeof value !== 'string' || value.length === 0 || value.length > MAX_CANVAS_ID) {
		invalid(`canvas id must be a non-empty string of at most ${MAX_CANVAS_ID} characters`)
	}
	return value
}

export interface GeneratedImagePlacement {
	canvasId: string
	shapeId: string
	frameId?: string
	x: number
	y: number
	w: number
	h: number
	bytes: Uint8Array
}

interface PlacementBounds {
	left: number
	top: number
	right: number
	bottom: number
}

function shapePlacementBounds(shape: Shape): PlacementBounds | undefined {
	if (shape.type === 'connector') return undefined
	const left = shape.type === 'line' ? Math.min(shape.x, shape.x + shape.w) : shape.x
	const top = shape.type === 'line' ? Math.min(shape.y, shape.y + shape.h) : shape.y
	const right = shape.type === 'line' ? Math.max(shape.x, shape.x + shape.w) : shape.x + shape.w
	const bottom = shape.type === 'line' ? Math.max(shape.y, shape.y + shape.h) : shape.y + shape.h
	return {
		left,
		top: shape.type === 'frame' ? top - 40 : top,
		right,
		bottom,
	}
}

export function connectorPlacementBounds(
	shapes: Shape[],
	connector: Connector,
	byId?: ReadonlyMap<string, Shape>,
): PlacementBounds | undefined {
	const from = byId ? byId.get(connector.from) : shapes.find((shape) => shape.id === connector.from)
	const to = byId ? byId.get(connector.to) : shapes.find((shape) => shape.id === connector.to)
	if (!from || !to || from.type === 'connector' || to.type === 'connector') return undefined
	try {
		const anchors = getConnectorAnchors(from, to, {
			fromAnchor: connector.fromAnchor,
			toAnchor: connector.toAnchor,
		})
		const padding = 8
		return {
			left: Math.min(anchors.start.x, anchors.end.x) - padding,
			top: Math.min(anchors.start.y, anchors.end.y) - padding,
			right: Math.max(anchors.start.x, anchors.end.x) + padding,
			bottom: Math.max(anchors.start.y, anchors.end.y) + padding,
		}
	} catch {
		return undefined
	}
}

function overlaps(a: PlacementBounds, b: PlacementBounds): boolean {
	return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

export function addedPlacement(before: PlacementBounds, after: PlacementBounds): PlacementBounds[] {
	const additions: PlacementBounds[] = []
	if (after.top < before.top) {
		additions.push({ left: after.left, top: after.top, right: after.right, bottom: before.top })
	}
	if (after.bottom > before.bottom) {
		additions.push({
			left: after.left,
			top: before.bottom,
			right: after.right,
			bottom: after.bottom,
		})
	}
	const verticalTop = Math.max(after.top, before.top)
	const verticalBottom = Math.min(after.bottom, before.bottom)
	if (after.left < before.left && verticalBottom > verticalTop) {
		additions.push({
			left: after.left,
			top: verticalTop,
			right: before.left,
			bottom: verticalBottom,
		})
	}
	if (after.right > before.right && verticalBottom > verticalTop) {
		additions.push({
			left: before.right,
			top: verticalTop,
			right: after.right,
			bottom: verticalBottom,
		})
	}
	return additions
}

function placementOf(
	shapes: Shape[],
	shape: Shape,
	byId?: ReadonlyMap<string, Shape>,
): PlacementBounds | undefined {
	return shape.type === 'connector'
		? connectorPlacementBounds(shapes, shape, byId)
		: shapePlacementBounds(shape)
}

function validateAutomaticNoteGeometry(next: Board, adjustments: Map<string, number>): void {
	const byId = new Map(next.shapes.map((shape) => [shape.id, shape]))
	for (const [noteId, adjustment] of adjustments) {
		if (adjustment <= 0) continue
		const note = findShape(next, noteId, byId)
		if (note?.type !== 'note') continue
		const after = shapePlacementBounds(note)
		if (!after) continue
		const before = { ...after, bottom: after.bottom - adjustment }
		for (const shape of next.shapes) {
			if (
				shape.id === noteId ||
				(note.type === 'note' && shape.id === note.frameId) ||
				(shape.type === 'connector' && (shape.from === noteId || shape.to === noteId))
			)
				continue
			const bounds = placementOf(next.shapes, shape, byId)
			if (bounds && addedPlacement(before, after).some((region) => overlaps(region, bounds))) {
				throw new OperationError(
					409,
					'NOTE_LABEL_COLLISION',
					`Label growth for note ${noteId} would cover shape ${shape.id}`,
				)
			}
		}
	}

	const frameUpdates = new Map<string, { x: number; y: number; w: number; h: number }>()
	for (const [noteId, adjustment] of adjustments) {
		if (adjustment <= 0) continue
		const note = findShape(next, noteId, byId)
		if (note?.type !== 'note' || !note.frameId) continue
		const frame = findShape(next, note.frameId, byId)
		if (frame?.type !== 'frame') continue
		const body = shapePlacementBounds(note)
		if (!body) continue
		const previous = frameUpdates.get(frame.id) ?? {
			x: frame.x,
			y: frame.y,
			w: frame.w,
			h: frame.h,
		}
		const left = body.left < previous.x ? Math.min(previous.x, body.left - 40) : previous.x
		const top = body.top < previous.y ? Math.min(previous.y, body.top - 40) : previous.y
		const right =
			body.right > previous.x + previous.w
				? Math.max(previous.x + previous.w, body.right + 40)
				: previous.x + previous.w
		const bottom =
			body.bottom > previous.y + previous.h
				? Math.max(previous.y + previous.h, body.bottom + 40)
				: previous.y + previous.h
		if (
			left === frame.x &&
			top === frame.y &&
			right === frame.x + frame.w &&
			bottom === frame.y + frame.h
		) {
			continue
		}
		frameUpdates.set(frame.id, { x: left, y: top, w: right - left, h: bottom - top })
	}

	for (const [frameId, patch] of frameUpdates) {
		const frame = findShape(next, frameId, byId)
		if (frame?.type !== 'frame') continue
		const before = shapePlacementBounds(frame)
		const after = shapePlacementBounds({ ...frame, ...patch } as Shape)
		if (!before || !after) continue
		for (const shape of next.shapes) {
			if (shape.id === frameId) continue
			if (shape.type !== 'connector' && shape.frameId === frameId) continue
			if (shape.type === 'connector') {
				const from = findShape(next, shape.from, byId)
				const to = findShape(next, shape.to, byId)
				if (
					from &&
					from.type !== 'connector' &&
					from.frameId === frameId &&
					to &&
					to.type !== 'connector' &&
					to.frameId === frameId
				)
					continue
			}
			const bounds = placementOf(next.shapes, shape, byId)
			if (bounds && addedPlacement(before, after).some((region) => overlaps(region, bounds))) {
				throw new OperationError(
					409,
					'FRAME_COLLISION',
					`Frame ${frameId} would touch unrelated shape ${shape.id} while making room for a note label`,
				)
			}
		}
		Object.assign(frame, patch)
	}
}

function occupiedPlacement(shapes: Shape[], x: number, y: number, w: number, h: number): boolean {
	const byId = new Map(shapes.map((shape) => [shape.id, shape]))
	const left = x
	const top = y
	const right = x + w
	const bottom = y + h
	for (const shape of shapes) {
		const bounds =
			shape.type === 'connector'
				? connectorPlacementBounds(shapes, shape, byId)
				: shapePlacementBounds(shape)
		if (
			bounds &&
			left < bounds.right &&
			right > bounds.left &&
			top < bounds.bottom &&
			bottom > bounds.top
		) {
			return true
		}
	}
	return false
}

function rightmostClearPosition(
	shapes: Shape[],
	preferred: { x: number; y: number; w: number; h: number },
): { x: number; y: number; w: number; h: number } {
	const byId = new Map(shapes.map((shape) => [shape.id, shape]))
	let rightmost = preferred.x + preferred.w
	let top = preferred.y
	for (const shape of shapes) {
		const bounds =
			shape.type === 'connector'
				? connectorPlacementBounds(shapes, shape, byId)
				: shapePlacementBounds(shape)
		if (!bounds) continue
		if (bounds.right > rightmost) rightmost = bounds.right
		if (bounds.top < top) top = bounds.top
	}
	return { x: rightmost + 64, y: top, w: preferred.w, h: preferred.h }
}
const TABLE_TENANTS = `CREATE TABLE IF NOT EXISTS tenants (
		id TEXT PRIMARY KEY,
		active_canvas_id TEXT,
		state_version INTEGER NOT NULL,
		created_at TEXT NOT NULL
	)`

const TABLE_CANVASES = `CREATE TABLE IF NOT EXISTS canvases (
		tenant_id TEXT NOT NULL,
		id TEXT NOT NULL,
		name TEXT NOT NULL,
		revision INTEGER NOT NULL,
		shapes TEXT NOT NULL,
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		PRIMARY KEY (tenant_id, id)
	)`

function imageAssetsTable(dialect: SqlDialect): string {
	const binaryType = dialect === 'postgres' ? 'BYTEA' : 'BLOB'
	return `CREATE TABLE IF NOT EXISTS image_assets (
		tenant_id TEXT NOT NULL,
		id TEXT NOT NULL,
		content_type TEXT NOT NULL,
		bytes ${binaryType},
		size INTEGER NOT NULL,
		owner_id TEXT NOT NULL DEFAULT '',
		attached INTEGER NOT NULL DEFAULT 0,
		expires_at TEXT,
		created_at TEXT NOT NULL,
		PRIMARY KEY (tenant_id, id)
	)`
}

const IMAGE_ASSET_INDEXES = `
	CREATE INDEX IF NOT EXISTS idx_image_assets_unattached_expiry
		ON image_assets (tenant_id, attached, expires_at);
	CREATE INDEX IF NOT EXISTS idx_image_assets_tenant_owner
		ON image_assets (tenant_id, owner_id);
`

const TABLE_IMAGE_ASSETS = imageAssetsTable('sqlite')

function schemaFor(dialect: SqlDialect): string {
	return `${TABLE_TENANTS}; ${TABLE_CANVASES}; ${imageAssetsTable(dialect)};
	CREATE TABLE IF NOT EXISTS demo_object_owners (
		tenant_id TEXT NOT NULL, canvas_id TEXT NOT NULL, object_id TEXT NOT NULL,
		participant_id TEXT NOT NULL, PRIMARY KEY (tenant_id, canvas_id, object_id)
	);
	CREATE TABLE IF NOT EXISTS demo_canvas_editors (
		tenant_id TEXT NOT NULL, canvas_id TEXT NOT NULL, participant_id TEXT NOT NULL,
		PRIMARY KEY (tenant_id, canvas_id, participant_id)
	);`
}

const STATEMENTS = {
	findCanvas: 'SELECT * FROM canvases WHERE id = ? AND tenant_id = ?',
	listCanvases:
		'SELECT * FROM canvases WHERE tenant_id = ? ORDER BY updated_at DESC, created_at DESC, id ASC',
	listCanvasMeta:
		'SELECT id, name, revision, created_at, updated_at FROM canvases WHERE tenant_id = ? ORDER BY updated_at DESC, created_at DESC, id ASC',
	firstCanvas:
		'SELECT id FROM canvases WHERE tenant_id = ? ORDER BY updated_at DESC, created_at DESC, id ASC LIMIT 1',
	countCanvases: 'SELECT COUNT(*) AS count FROM canvases WHERE tenant_id = ?',
	insertCanvas:
		'INSERT INTO canvases (id, name, revision, shapes, created_at, updated_at, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
	updateBoard:
		'UPDATE canvases SET revision = ?, shapes = ?, updated_at = ? WHERE id = ? AND revision = ? AND tenant_id = ?',
	renameCanvas: 'UPDATE canvases SET name = ? WHERE id = ? AND tenant_id = ?',
	deleteCanvas: 'DELETE FROM canvases WHERE id = ? AND tenant_id = ?',
	findTenant: 'SELECT active_canvas_id, state_version FROM tenants WHERE id = ?',
	createTenant:
		'INSERT INTO tenants (id, active_canvas_id, state_version, created_at) VALUES (?, NULL, 0, ?) ON CONFLICT(id) DO NOTHING',
	saveActiveCanvas: 'UPDATE tenants SET active_canvas_id = ? WHERE id = ?',
	bumpStateVersion: 'UPDATE tenants SET state_version = state_version + 1 WHERE id = ?',
	listActiveImages:
		'SELECT id, owner_id, attached FROM image_assets WHERE (attached = 1 OR expires_at IS NULL OR expires_at > ?) AND tenant_id = ?',
	insertImage:
		'INSERT INTO image_assets (id, content_type, bytes, size, owner_id, attached, expires_at, created_at, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
	findImage:
		'SELECT content_type, bytes, attached, expires_at FROM image_assets WHERE id = ? AND tenant_id = ?',
	deleteImage: 'DELETE FROM image_assets WHERE id = ? AND tenant_id = ?',
	attachImage:
		'UPDATE image_assets SET attached = 1, expires_at = NULL WHERE id = ? AND tenant_id = ?',
	tenantImageUsage:
		'SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM image_assets WHERE tenant_id = ?',
	ownerImageUsage:
		'SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM image_assets WHERE owner_id = ? AND tenant_id = ?',
	listExpiredImages:
		'SELECT id FROM image_assets WHERE attached = 0 AND expires_at IS NOT NULL AND expires_at <= ? AND tenant_id = ?',
	deleteExpiredImages:
		'DELETE FROM image_assets WHERE attached = 0 AND expires_at IS NOT NULL AND expires_at <= ? AND tenant_id = ?',
	nextImageExpiry:
		'SELECT MIN(expires_at) AS expires_at FROM image_assets WHERE attached = 0 AND expires_at IS NOT NULL AND tenant_id = ?',
	listAllExpiredImages:
		'SELECT tenant_id, id FROM image_assets WHERE attached = 0 AND expires_at IS NOT NULL AND expires_at <= ?',
	deleteAllExpiredImages:
		'DELETE FROM image_assets WHERE attached = 0 AND expires_at IS NOT NULL AND expires_at <= ?',
	legacyBoard: 'SELECT revision, shapes FROM board WHERE id = 1',
	dropLegacyBoard: 'DROP TABLE board',
	objectOwners:
		'SELECT object_id, participant_id FROM demo_object_owners WHERE canvas_id = ? AND tenant_id = ?',
	insertObjectOwner:
		'INSERT INTO demo_object_owners (canvas_id, object_id, participant_id, tenant_id) VALUES (?, ?, ?, ?)',
	canvasEditors:
		'SELECT participant_id FROM demo_canvas_editors WHERE canvas_id = ? AND tenant_id = ? ORDER BY participant_id',
	grantCanvasEditor:
		'INSERT INTO demo_canvas_editors (canvas_id, participant_id, tenant_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
	revokeCanvasEditor:
		'DELETE FROM demo_canvas_editors WHERE canvas_id = ? AND participant_id = ? AND tenant_id = ?',
	deleteObjectOwners: 'DELETE FROM demo_object_owners WHERE canvas_id = ? AND tenant_id = ?',
	deleteCanvasEditors: 'DELETE FROM demo_canvas_editors WHERE canvas_id = ? AND tenant_id = ?',
} as const

export interface TenantScope {
	readonly tenantId: string
}

export const LOCAL_TENANT: TenantScope = { tenantId: 'local' }
export const DEMO_TENANT: TenantScope = { tenantId: 'demo' }

export interface DemoActor {
	participantId: string
	presenter: boolean
}

function validTenantId(value: unknown): string {
	if (typeof value !== 'string' || value.trim().length === 0 || value.length > 120) {
		throw new OperationError(400, 'INVALID_TENANT', 'tenant id must be a non-empty string')
	}
	return value
}

export interface ImagePolicyOptions {
	readonly unattachedTtlMs?: number
	readonly maxTenantImages?: number
	readonly maxTenantBytes?: number
	readonly maxOwnerImages?: number
	readonly maxOwnerBytes?: number
	readonly now?: () => number
}

interface ResolvedImagePolicy {
	readonly unattachedTtlMs: number
	readonly maxTenantImages: number
	readonly maxTenantBytes: number
	readonly maxOwnerImages: number
	readonly maxOwnerBytes: number
	readonly now: () => number
}

function resolveImagePolicy(options?: ImagePolicyOptions): ResolvedImagePolicy {
	return {
		unattachedTtlMs: options?.unattachedTtlMs ?? DEFAULT_UNATTACHED_IMAGE_TTL_MS,
		maxTenantImages: options?.maxTenantImages ?? DEFAULT_MAX_TENANT_IMAGES,
		maxTenantBytes: options?.maxTenantBytes ?? DEFAULT_MAX_TENANT_BYTES,
		maxOwnerImages: options?.maxOwnerImages ?? DEFAULT_MAX_OWNER_IMAGES,
		maxOwnerBytes: options?.maxOwnerBytes ?? DEFAULT_MAX_OWNER_BYTES,
		now: options?.now ?? (() => Date.now()),
	}
}

export interface BoardStoreOptions {
	readonly sql: Sql
	readonly blobs?: BlobStore
	readonly ownsSql?: boolean
	readonly imagePolicy?: ImagePolicyOptions
}

export class CoreBoardStore {
	private readonly driver: Sql
	private readonly blobs: BlobStore | undefined
	private readonly ownsSql: boolean
	private readonly imagePolicy: ResolvedImagePolicy
	private readonly ready: Promise<void>
	private readonly serialize: <T>(operation: () => Promise<T>) => Promise<T>
	private readonly exclusive: <T>(operation: () => Promise<T>) => Promise<T>
	private readonly tenants = new Map<string, TenantStore>()
	private readonly inFlight = new Set<Promise<unknown>>()
	private closing = false
	private closePromise: Promise<void> | undefined

	constructor(options: BoardStoreOptions) {
		this.driver = options.sql
		this.blobs = options.blobs
		this.ownsSql = options.ownsSql ?? true
		this.imagePolicy = resolveImagePolicy(options.imagePolicy)
		this.serialize = createMutex()
		this.ready = this.initialize()
		void this.ready.catch(() => undefined)
		this.exclusive = <T>(operation: () => Promise<T>) => {
			if (this.closing) {
				return Promise.reject(new Error('BoardStore is closing'))
			}
			if (this.driver.concurrent) {
				// Concurrent drivers bypass the mutex, so admitted operations must
				// be tracked for close() to drain them before the pool ends.
				const admitted = (async () => {
					await this.ready
					return operation()
				})()
				this.track(admitted)
				return admitted
			}
			return this.serialize(async () => {
				await this.ready
				const admitted = operation()
				this.track(admitted)
				return admitted
			})
		}
	}

	private track(admitted: Promise<unknown>): void {
		this.inFlight.add(admitted)
		void admitted.then(
			() => this.inFlight.delete(admitted),
			() => this.inFlight.delete(admitted),
		)
	}

	forTenant(scope: TenantScope): TenantStore {
		const tenantId = validTenantId(scope.tenantId)
		const existing = this.tenants.get(tenantId)
		if (existing) return existing
		const created = new TenantStore(
			this.exclusive,
			this.driver,
			tenantId,
			this.blobs,
			undefined,
			this.imagePolicy,
		)
		this.tenants.set(tenantId, created)
		return created
	}

	async pruneExpiredImages(): Promise<number> {
		const nowIso = new Date(this.imagePolicy.now()).toISOString()
		const expired = await this.exclusive(() =>
			this.driver.transaction(async (tx) => {
				const rows = await tx.all<{ tenant_id: string; id: string }>(
					STATEMENTS.listAllExpiredImages,
					[nowIso],
				)
				if (rows.length > 0) {
					await tx.run(STATEMENTS.deleteAllExpiredImages, [nowIso])
				}
				return rows
			}),
		)
		if (this.blobs && expired.length > 0) {
			await Promise.allSettled(
				expired.map((row) => this.blobs?.delete(imageBlobKey(row.tenant_id, row.id))),
			)
		}
		return expired.length
	}

	get sql(): Sql {
		return {
			dialect: this.driver.dialect,
			concurrent: this.driver.concurrent,
			exec: (sql) => this.exclusive(() => this.driver.exec(sql)),
			get: <T>(sql: string, params?: readonly SqlValue[]) =>
				this.exclusive(() => this.driver.get<T>(sql, params)),
			all: <T>(sql: string, params?: readonly SqlValue[]) =>
				this.exclusive(() => this.driver.all<T>(sql, params)),
			run: (sql, params) => this.exclusive(() => this.driver.run(sql, params)),
			transaction: <T>(
				operation: (tx: SqlTransaction) => Promise<T>,
				options?: SqlTransactionOptions,
			) => this.exclusive(() => this.driver.transaction(operation, options)),
			hasTable: (name) => this.exclusive(() => this.driver.hasTable(name)),
			close: () => this.close(),
		}
	}

	waitUntilReady(): Promise<void> {
		return this.ready
	}

	close(): Promise<void> {
		if (this.closePromise) return this.closePromise
		this.closing = true
		const admitted = [...this.inFlight]
		this.closePromise = this.serialize(async () => {
			await this.ready.catch(() => undefined)
			if (admitted.length > 0) await Promise.allSettled(admitted)
			await this.blobs?.close?.()
			if (this.ownsSql) {
				await this.driver.close()
			}
		})
		return this.closePromise
	}

	private async initialize(): Promise<void> {
		const ddl = schemaFor(this.driver.dialect)
		await this.driver.transaction(async (tx) => {
			await tx.exec(ddl)
			if (this.driver.dialect === 'sqlite') {
				await this.migrateLocalTenant(tx)
				await this.migrateLegacyBoard(tx)
			}
			await this.ensureImageAssetColumns(tx)
			await tx.exec(IMAGE_ASSET_INDEXES)
		})
	}

	private async ensureImageAssetColumns(tx: SqlTransaction): Promise<void> {
		if (this.driver.dialect === 'sqlite') {
			const columns = new Set(
				(await tx.all<{ name: string }>('PRAGMA table_info(image_assets)')).map((col) => col.name),
			)
			if (!columns.has('owner_id')) {
				await tx.exec("ALTER TABLE image_assets ADD COLUMN owner_id TEXT NOT NULL DEFAULT ''")
			}
			if (!columns.has('attached')) {
				await tx.exec('ALTER TABLE image_assets ADD COLUMN attached INTEGER NOT NULL DEFAULT 1')
			}
			if (!columns.has('expires_at')) {
				await tx.exec('ALTER TABLE image_assets ADD COLUMN expires_at TEXT')
			}
			return
		}
		await tx.exec(
			[
				"ALTER TABLE image_assets ADD COLUMN IF NOT EXISTS owner_id TEXT NOT NULL DEFAULT ''",
				'ALTER TABLE image_assets ADD COLUMN IF NOT EXISTS attached INTEGER NOT NULL DEFAULT 1',
				'ALTER TABLE image_assets ADD COLUMN IF NOT EXISTS expires_at TEXT',
			].join(';\n'),
		)
	}

	private async migrateLocalTenant(tx: SqlTransaction): Promise<void> {
		if (!(await tx.hasTable('settings'))) return
		const hasImages = await tx.hasTable('image_assets')
		const statements = [
			'ALTER TABLE canvases RENAME TO legacy_canvases',
			hasImages ? 'ALTER TABLE image_assets RENAME TO legacy_image_assets' : '',
			TABLE_CANVASES,
			TABLE_IMAGE_ASSETS,
			"INSERT INTO canvases (tenant_id, id, name, revision, shapes, created_at, updated_at) SELECT 'local', id, name, revision, shapes, created_at, updated_at FROM legacy_canvases",
			hasImages
				? "INSERT INTO image_assets (tenant_id, id, content_type, bytes, size, owner_id, attached, expires_at, created_at) SELECT 'local', id, content_type, bytes, size, '', 1, NULL, created_at FROM legacy_image_assets"
				: '',
			`INSERT INTO tenants (id, active_canvas_id, state_version, created_at) SELECT 'local', (SELECT value FROM settings WHERE key = 'activeCanvasId'), COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'stateVersion'), 0), '${new Date().toISOString()}'`,
			'DROP TABLE legacy_canvases',
			hasImages ? 'DROP TABLE legacy_image_assets' : '',
			'DROP TABLE settings',
		]
		await tx.exec(statements.filter(Boolean).join(';\n'))
	}

	private async migrateLegacyBoard(tx: SqlTransaction): Promise<void> {
		if (!(await tx.hasTable('board'))) return
		const row = await tx.get<{ revision: number; shapes: string }>(STATEMENTS.legacyBoard)
		const existing = await tx.get<{ count: number }>(STATEMENTS.countCanvases, ['local'])
		if (existing?.count === 0 && row) {
			const now = new Date().toISOString()
			await tx.run(STATEMENTS.insertCanvas, [
				DEFAULT_CANVAS_ID,
				DEFAULT_CANVAS_NAME,
				row.revision,
				row.shapes,
				now,
				now,
				'local',
			])
			await tx.run(STATEMENTS.createTenant, ['local', now])
			await tx.run(STATEMENTS.saveActiveCanvas, [DEFAULT_CANVAS_ID, 'local'])
		}
		await tx.run(STATEMENTS.dropLegacyBoard)
	}
}

export class TenantStore {
	readonly tenantId: string
	private readonly sql: Sql
	private readonly exclusive: <T>(operation: () => Promise<T>) => Promise<T>
	private readonly blobs: BlobStore | undefined
	private readonly imagePolicy: ResolvedImagePolicy
	private bootstrap: Promise<void> | undefined
	private readonly demoActor?: () => DemoActor

	constructor(
		exclusive: <T>(operation: () => Promise<T>) => Promise<T>,
		sql: Sql,
		tenantId: string,
		blobs?: BlobStore,
		demoActor?: () => DemoActor,
		imagePolicy?: ResolvedImagePolicy,
	) {
		this.exclusive = exclusive
		this.sql = sql
		this.tenantId = tenantId
		this.demoActor = demoActor
		this.blobs = blobs
		this.imagePolicy = imagePolicy ?? resolveImagePolicy()
	}

	forDemoParticipant(actor: () => DemoActor): TenantStore {
		const scoped = new TenantStore(
			this.exclusive,
			this.sql,
			this.tenantId,
			this.blobs,
			actor,
			this.imagePolicy,
		)
		scoped.bootstrap = this.bootstrap
		return scoped
	}

	private ensure(): Promise<void> {
		if (!this.bootstrap) {
			this.bootstrap = this.createTenant().catch((error: unknown) => {
				this.bootstrap = undefined
				throw error
			})
		}
		return this.bootstrap
	}

	// Read projections are pure - no UPDATE/INSERT/DELETE - so asking the
	// driver for one stable snapshot (repeatable read where supported) cannot
	// hit a write serialization failure. Mutations keep the default isolation
	// and rely on their revision/CAS guards; the driver never replays them.
	private static readonly SNAPSHOT: SqlTransactionOptions = { repeatableRead: true }

	private run<T>(
		body: (tx: SqlTransaction) => Promise<T>,
		options?: SqlTransactionOptions,
	): Promise<T> {
		return this.exclusive(async () => {
			await this.ensure()
			return this.sql.transaction(
				(tx) =>
					body({
						exec: (sql) => tx.exec(sql),
						get: <U>(sql: string, params: readonly SqlValue[] = []) =>
							tx.get<U>(sql, [...params, this.tenantId]),
						all: <U>(sql: string, params: readonly SqlValue[] = []) =>
							tx.all<U>(sql, [...params, this.tenantId]),
						run: (sql, params: readonly SqlValue[] = []) => tx.run(sql, [...params, this.tenantId]),
						hasTable: (name) => tx.hasTable(name),
					}),
				options,
			)
		})
	}

	private async createTenant(): Promise<void> {
		const now = new Date().toISOString()
		await this.sql.transaction(async (tx) => {
			await tx.run(STATEMENTS.createTenant, [this.tenantId, now])
			const existing = await tx.get<{ count: number | string }>(STATEMENTS.countCanvases, [
				this.tenantId,
			])
			if (Number(existing?.count ?? 0) === 0) {
				await tx.run(STATEMENTS.insertCanvas, [
					this.tenantId === LOCAL_TENANT.tenantId
						? DEFAULT_CANVAS_ID
						: globalThis.crypto.randomUUID(),
					DEFAULT_CANVAS_NAME,
					0,
					'[]',
					now,
					now,
					this.tenantId,
				])
			}
			const tenant = await tx.get<{ active_canvas_id: string | null }>(STATEMENTS.findTenant, [
				this.tenantId,
			])
			if (tenant?.active_canvas_id) {
				const row = await tx.get<{ id: string }>(STATEMENTS.findCanvas, [
					tenant.active_canvas_id,
					this.tenantId,
				])
				if (row) return
			}
			const first = await tx.get<{ id: string }>(STATEMENTS.firstCanvas, [this.tenantId])
			if (first) {
				await tx.run(STATEMENTS.saveActiveCanvas, [first.id, this.tenantId])
			}
		})
	}

	getActiveCanvasId(): Promise<string> {
		return this.run(async (tx) => this.activeCanvasId(tx), TenantStore.SNAPSHOT)
	}

	private findRow(tx: SqlTransaction, id: string): Promise<CanvasRow | undefined> {
		return tx.get<CanvasRow>(STATEMENTS.findCanvas, [id])
	}

	private async requireRow(tx: SqlTransaction, id: string): Promise<CanvasRow> {
		const row = await this.findRow(tx, id)
		if (!row) throw new OperationError(404, 'NOT_FOUND', `canvas not found: ${id}`)
		return row
	}

	// Read-only resolution: the persisted active id wins when its row exists,
	// otherwise fall back to the first canvas without repairing it here. The
	// create/activate/delete paths and the tenant bootstrap own that repair.
	private async activeCanvasId(tx: SqlTransaction): Promise<string> {
		const tenant = await tx.get<{ active_canvas_id: string | null }>(STATEMENTS.findTenant)
		const active = tenant?.active_canvas_id ?? undefined
		if (active && (await this.findRow(tx, active))) return active
		const first = await tx.get<{ id: string }>(STATEMENTS.firstCanvas)
		if (!first) throw new Error('Tenant has no canvas')
		return first.id
	}

	private async listActiveImages(
		tx: SqlTransaction,
		nowIso = new Date(this.imagePolicy.now()).toISOString(),
	): Promise<Map<string, { ownerId: string; attached: boolean }>> {
		const rows = await tx.all<{ id: string; owner_id: string; attached: number }>(
			STATEMENTS.listActiveImages,
			[nowIso],
		)
		return new Map(
			rows.map((row) => [row.id, { ownerId: row.owner_id, attached: Number(row.attached) === 1 }]),
		)
	}

	private async listImageAssetIds(
		tx: SqlTransaction,
		nowIso = new Date(this.imagePolicy.now()).toISOString(),
	): Promise<Set<string>> {
		return new Set((await this.listActiveImages(tx, nowIso)).keys())
	}

	private async pruneExpiredImagesTx(tx: SqlTransaction, nowIso: string): Promise<string[]> {
		const rows = await tx.all<{ id: string }>(STATEMENTS.listExpiredImages, [nowIso])
		if (rows.length > 0) {
			await tx.run(STATEMENTS.deleteExpiredImages, [nowIso])
		}
		return rows.map((row) => row.id)
	}

	private async deleteImageBlobs(ids: readonly string[]): Promise<void> {
		if (!this.blobs || ids.length === 0) return
		await Promise.allSettled(ids.map((id) => this.blobs?.delete(imageBlobKey(this.tenantId, id))))
	}

	private async enforceImageQuotas(
		tx: SqlTransaction,
		ownerId: string,
		incomingBytes: number,
	): Promise<void> {
		const tenantUsage = await tx.get<{ count: number | string; bytes: number | string }>(
			STATEMENTS.tenantImageUsage,
		)
		const tenantCount = Number(tenantUsage?.count ?? 0)
		const tenantBytes = Number(tenantUsage?.bytes ?? 0)
		if (
			tenantCount + 1 > this.imagePolicy.maxTenantImages ||
			tenantBytes + incomingBytes > this.imagePolicy.maxTenantBytes
		) {
			throw new OperationError(429, 'IMAGE_QUOTA_EXCEEDED', 'Tenant image storage quota exceeded')
		}
		if (ownerId !== '') {
			const ownerUsage = await tx.get<{ count: number | string; bytes: number | string }>(
				STATEMENTS.ownerImageUsage,
				[ownerId],
			)
			const ownerCount = Number(ownerUsage?.count ?? 0)
			const ownerBytes = Number(ownerUsage?.bytes ?? 0)
			if (
				ownerCount + 1 > this.imagePolicy.maxOwnerImages ||
				ownerBytes + incomingBytes > this.imagePolicy.maxOwnerBytes
			) {
				throw new OperationError(
					429,
					'IMAGE_QUOTA_EXCEEDED',
					'Participant image storage quota exceeded',
				)
			}
		}
	}

	async pruneExpiredImages(): Promise<number> {
		const nowIso = new Date(this.imagePolicy.now()).toISOString()
		const expiredIds = await this.run((tx) => this.pruneExpiredImagesTx(tx, nowIso))
		await this.deleteImageBlobs(expiredIds)
		return expiredIds.length
	}

	async nextUnattachedImageExpiry(): Promise<number | undefined> {
		const row = await this.run(
			(tx) => tx.get<{ expires_at: string | null }>(STATEMENTS.nextImageExpiry),
			TenantStore.SNAPSHOT,
		)
		if (!row?.expires_at) return undefined
		const parsed = Date.parse(row.expires_at)
		return Number.isFinite(parsed) ? parsed : undefined
	}

	// Reads never persist their normalization; the next board write stores the
	// normalized board, which is also what keeps repeatable-read snapshots free
	// of write serialization failures.
	private async parseRow(tx: SqlTransaction, row: CanvasRow): Promise<Board> {
		let parsed: unknown
		try {
			parsed = JSON.parse(row.shapes)
		} catch {
			throw new Error('Invalid canvas JSON in SQLite')
		}
		const migrated = migrateLegacyShapes(parsed)
		const board = { revision: row.revision, shapes: migrated.shapes } as Board
		const hasImages =
			Array.isArray(migrated.shapes) &&
			migrated.shapes.some((shape) => isObject(shape) && shape.type === 'image')
		validateBoardState(board, hasImages ? await this.listImageAssetIds(tx) : undefined)
		await this.includeObjectOwners(tx, row.id, board)
		return board
	}

	private async includeObjectOwners(
		tx: SqlTransaction,
		canvasId: string,
		board: Board,
	): Promise<void> {
		if (!this.demoActor && this.tenantId !== DEMO_TENANT.tenantId) return
		const ids = new Set(board.shapes.map((shape) => shape.id))
		const owners = await tx.all<{ object_id: string; participant_id: string }>(
			STATEMENTS.objectOwners,
			[canvasId],
		)
		board.objectOwners = Object.fromEntries(
			owners
				.filter((owner) => ids.has(owner.object_id))
				.map((owner) => [owner.object_id, owner.participant_id]),
		)
	}

	private async summaryOf(
		tx: SqlTransaction,
		row: CanvasRow,
		includePreview = true,
	): Promise<CanvasSummary> {
		const summary: CanvasSummary = {
			id: row.id,
			name: row.name,
			revision: row.revision,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		}
		if (includePreview) summary.preview = canvasPreview((await this.parseRow(tx, row)).shapes)
		return summary
	}

	private async readState(tx: SqlTransaction, includePreviews: boolean): Promise<CanvasSnapshot> {
		const tenant = await tx.get<{ state_version: number }>(STATEMENTS.findTenant)
		const stateVersion = tenant?.state_version ?? 0
		const active = await this.activeCanvasId(tx)
		const permissions =
			this.demoActor || this.tenantId === DEMO_TENANT.tenantId
				? { canvasEditorIds: await this.canvasEditors(tx, active) }
				: {}
		if (includePreviews) {
			const rows = await tx.all<CanvasRow>(STATEMENTS.listCanvases)
			const current = rows.find((row) => row.id === active) ?? rows[0]
			if (!current) throw new Error('No canvas exists')
			const canvases: CanvasSummary[] = []
			for (const row of rows) canvases.push(await this.summaryOf(tx, row))
			const board = await this.parseRow(tx, current)
			return { stateVersion, activeCanvasId: current.id, canvases, board, ...permissions }
		}
		const rows = await tx.all<CanvasMeta>(STATEMENTS.listCanvasMeta)
		if (!rows.some((row) => row.id === active)) throw new Error('No canvas exists')
		const canvases = rows.map((row) => ({
			id: row.id,
			name: row.name,
			revision: row.revision,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		}))
		const board = await this.parseRow(tx, await this.requireRow(tx, active))
		return { stateVersion, activeCanvasId: active, canvases, board, ...permissions }
	}

	private async canvasEditors(tx: SqlTransaction, canvasId: string): Promise<string[]> {
		const rows = await tx.all<{ participant_id: string }>(STATEMENTS.canvasEditors, [canvasId])
		return rows.map((row) => row.participant_id)
	}

	setCanvasEditor(
		canvasId: string,
		participantId: string,
		allowed: boolean,
	): Promise<CanvasSnapshot> {
		return this.run(async (tx) => {
			if (!this.demoActor?.().presenter)
				throw new OperationError(
					403,
					'WHITEBOARD_READ_ONLY',
					'Only the presenter can grant canvas access.',
				)
			const id = validCanvasId(canvasId)
			await this.requireRow(tx, id)
			if (!/^[0-9a-f]{64}$/.test(participantId) || typeof allowed !== 'boolean')
				invalid('Expected a participant id and boolean allowed')
			await tx.run(allowed ? STATEMENTS.grantCanvasEditor : STATEMENTS.revokeCanvasEditor, [
				id,
				participantId,
			])
			await tx.run(STATEMENTS.bumpStateVersion)
			return this.readState(tx, true)
		})
	}

	private async authorizeObjectChanges(
		tx: SqlTransaction,
		canvasId: string,
		before: Board,
		next: Board,
		targets: Set<string>,
		created: Set<string>,
	): Promise<void> {
		if (!this.demoActor) return
		const actor = this.demoActor()
		const rows = await tx.all<{ object_id: string; participant_id: string }>(
			STATEMENTS.objectOwners,
			[canvasId],
		)
		const owners = new Map(rows.map((row) => [row.object_id, row.participant_id]))
		const canEditAll =
			actor.presenter || (await this.canvasEditors(tx, canvasId)).includes(actor.participantId)
		const previous = new Map(before.shapes.map((shape) => [shape.id, shape]))
		const following = new Map(next.shapes.map((shape) => [shape.id, shape]))
		for (const shape of before.shapes) {
			if (JSON.stringify(shape) !== JSON.stringify(following.get(shape.id))) targets.add(shape.id)
		}
		for (const id of new Set([...targets, ...created])) {
			const newObject = created.has(id) && !owners.has(id) && !previous.has(id)
			if (!canEditAll && !newObject && owners.get(id) !== actor.participantId) {
				throw new OperationError(403, 'OBJECT_EDIT_FORBIDDEN', OBJECT_EDIT_FORBIDDEN_MESSAGE)
			}
		}
		// Keep tombstones (empty owner for legacy objects) across deletion, restore, and ID reuse.
		for (const id of targets) {
			if (previous.has(id) && !owners.has(id))
				await tx.run(STATEMENTS.insertObjectOwner, [canvasId, id, ''])
		}
		for (const id of created) {
			if (!owners.has(id) && !previous.has(id))
				await tx.run(STATEMENTS.insertObjectOwner, [canvasId, id, actor.participantId])
		}
	}

	private async boardOf(tx: SqlTransaction, id: string): Promise<Board> {
		return cloneBoard(await this.parseRow(tx, await this.requireRow(tx, id)))
	}

	listCanvases(includePreviews = true): Promise<CanvasSummary[]> {
		return this.run(
			async (tx) => (await this.readState(tx, includePreviews)).canvases,
			TenantStore.SNAPSHOT,
		)
	}

	getCanvasList(includePreviews = true): Promise<{
		stateVersion: number
		activeCanvasId: string
		canvases: CanvasSummary[]
	}> {
		return this.run(async (tx) => {
			const { stateVersion, activeCanvasId, canvases } = await this.readState(tx, includePreviews)
			return { stateVersion, activeCanvasId, canvases }
		}, TenantStore.SNAPSHOT)
	}

	getCanvasSummary(id: string): Promise<CanvasSummary> {
		return this.run(
			async (tx) => this.summaryOf(tx, await this.requireRow(tx, validCanvasId(id))),
			TenantStore.SNAPSHOT,
		)
	}

	getState(includePreviews = true): Promise<CanvasSnapshot> {
		return this.run((tx) => this.readState(tx, includePreviews), TenantStore.SNAPSHOT)
	}

	getBoard(canvasId?: string): Promise<Board> {
		return this.run(
			async (tx) =>
				this.boardOf(
					tx,
					canvasId === undefined ? await this.activeCanvasId(tx) : validCanvasId(canvasId),
				),
			TenantStore.SNAPSHOT,
		)
	}

	countImageShapes(canvasId: string): Promise<number> {
		return this.run(async (tx) => {
			const board = await this.boardOf(tx, validCanvasId(canvasId))
			return board.shapes.filter((shape) => shape.type === 'image').length
		}, TenantStore.SNAPSHOT)
	}

	isPlacementClear(canvasId: string, x: number, y: number, w: number, h: number): Promise<boolean> {
		return this.run(async (tx) => {
			const board = await this.boardOf(tx, validCanvasId(canvasId))
			return !occupiedPlacement(board.shapes, x, y, w, h)
		}, TenantStore.SNAPSHOT)
	}

	async placeGeneratedImage(request: GeneratedImagePlacement): Promise<{
		canvasId: string
		canvas: CanvasSummary
		board: Board
		imageId: string
		position: { x: number; y: number; w: number; h: number }
		backgroundApplied: boolean
	}> {
		const { result, expiredIds } = await this.run(async (tx) => {
			const canvasId = validCanvasId(request.canvasId)
			const w = request.w
			const h = request.h
			if (!validFiniteNumber(request.x) || !validFiniteNumber(request.y)) {
				throw new OperationError(400, 'INVALID_REQUEST', 'x and y must be finite numbers')
			}
			if (!validFiniteNumber(w) || w < 1 || !validFiniteNumber(h) || h < 1) {
				throw new OperationError(
					400,
					'INVALID_REQUEST',
					'Generated image dimensions must be positive finite numbers',
				)
			}
			if (
				typeof request.bytes !== 'object' ||
				!(request.bytes instanceof Uint8Array) ||
				request.bytes.byteLength === 0
			) {
				throw new OperationError(400, 'INVALID_REQUEST', 'Generated image bytes must be non-empty')
			}

			const now = new Date(this.imagePolicy.now()).toISOString()
			const expired = await this.pruneExpiredImagesTx(tx, now)
			const row = await this.requireRow(tx, canvasId)
			const board = await this.parseRow(tx, row)
			if (board.shapes.filter((shape) => shape.type === 'image').length >= MAX_CANVAS_IMAGES) {
				throw new OperationError(
					409,
					'IMAGE_CAP_REACHED',
					`This canvas already has ${MAX_CANVAS_IMAGES} image shapes. Reuse or remove an existing image shape instead of generating another.`,
				)
			}

			if (findShape(board, request.shapeId)) {
				throw new OperationError(400, 'DUPLICATE_ID', `shape id already exists: ${request.shapeId}`)
			}
			let position = { x: request.x, y: request.y, w, h }
			if (occupiedPlacement(board.shapes, position.x, position.y, position.w, position.h)) {
				position = rightmostClearPosition(board.shapes, position)
			}

			const imageId = globalThis.crypto.randomUUID()
			const next = cloneBoard(board)
			const shape: Shape = {
				id: request.shapeId,
				type: 'image',
				x: position.x,
				y: position.y,
				w: position.w,
				h: position.h,
				color: '#2b3038',
				imageId,
			}
			if (findShape(next, shape.id)) {
				throw new OperationError(400, 'DUPLICATE_ID', `shape id already exists: ${shape.id}`)
			}
			next.shapes.push(shape)

			let backgroundApplied = false
			if (request.frameId) {
				const frame = findShape(next, request.frameId)
				if (frame?.type === 'frame' && !frame.backgroundImageId) {
					frame.backgroundImageId = shape.id
					frame.backgroundFit = 'cover'
					backgroundApplied = true
				}
			}

			const assetIds = await this.listImageAssetIds(tx, now)
			assetIds.add(imageId)
			validateBoardState(next, assetIds)
			if (next.shapes.filter((item) => item.type === 'image').length > MAX_CANVAS_IMAGES) {
				throw new OperationError(
					409,
					'IMAGE_CAP_REACHED',
					`A canvas cannot contain more than ${MAX_CANVAS_IMAGES} image shapes`,
				)
			}
			await this.authorizeObjectChanges(tx, canvasId, board, next, new Set(), new Set([shape.id]))
			const ownerId = this.demoActor ? this.demoActor().participantId : ''
			await this.enforceImageQuotas(tx, ownerId, request.bytes.byteLength)
			await this.includeObjectOwners(tx, canvasId, next)
			next.revision += 1
			// Generated bytes take the same asset path as uploads: with a BlobStore
			// configured, bytes live in the blob backend and SQL keeps metadata only,
			// otherwise getImage (blob-only when configured) cannot return them.
			const blobKey = this.blobs ? imageBlobKey(this.tenantId, imageId) : undefined
			if (this.blobs && blobKey) {
				await this.blobs.put(blobKey, request.bytes, 'image/png')
			}
			try {
				await tx.run(STATEMENTS.insertImage, [
					imageId,
					'image/png',
					blobKey ? null : request.bytes,
					request.bytes.byteLength,
					ownerId,
					1,
					null,
					now,
				])
				const changes = await tx.run(STATEMENTS.updateBoard, [
					next.revision,
					JSON.stringify(next.shapes),
					now,
					canvasId,
					board.revision,
				])
				if (changes !== 1) {
					throw new OperationError(
						409,
						'REVISION_CONFLICT',
						'Canvas revision changed during image insertion',
					)
				}
				const updatedRow = await this.requireRow(tx, canvasId)
				return {
					expiredIds: expired,
					result: {
						canvasId,
						canvas: await this.summaryOf(tx, updatedRow),
						board: cloneBoard(next),
						imageId,
						position,
						backgroundApplied,
					},
				}
			} catch (error) {
				if (this.blobs && blobKey) {
					await this.blobs.delete(blobKey).catch(() => undefined)
				}
				throw error
			}
		})
		await this.deleteImageBlobs(expiredIds)
		return result
	}

	getCanvas(canvasId: string): Promise<CanvasDetail> {
		return this.run(async (tx) => {
			const row = await this.requireRow(tx, validCanvasId(canvasId))
			return { canvas: await this.summaryOf(tx, row), board: await this.parseRow(tx, row) }
		}, TenantStore.SNAPSHOT)
	}

	private validImageId(value: unknown): string {
		if (
			typeof value !== 'string' ||
			!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
		) {
			throw new OperationError(400, 'INVALID_IMAGE_ID', 'Invalid image id')
		}
		return value
	}

	async saveImage(
		bytes: Uint8Array,
		contentType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif',
	): Promise<string> {
		const actor = this.demoActor?.()
		const ownerId = actor?.participantId ?? ''
		const id = globalThis.crypto.randomUUID()
		const nowMs = this.imagePolicy.now()
		const nowIso = new Date(nowMs).toISOString()
		const expiresAt = new Date(nowMs + this.imagePolicy.unattachedTtlMs).toISOString()

		if (!this.blobs) {
			return this.run(async (tx) => {
				await this.pruneExpiredImagesTx(tx, nowIso)
				await this.enforceImageQuotas(tx, ownerId, bytes.byteLength)
				await tx.run(STATEMENTS.insertImage, [
					id,
					contentType,
					bytes,
					bytes.byteLength,
					ownerId,
					0,
					expiresAt,
					nowIso,
				])
				return id
			})
		}

		// Reclaim expired unattached objects and enforce quotas before writing to remote blob storage.
		const expiredIds = await this.run(async (tx) => {
			const expired = await this.pruneExpiredImagesTx(tx, nowIso)
			await this.enforceImageQuotas(tx, ownerId, bytes.byteLength)
			return expired
		})
		await this.deleteImageBlobs(expiredIds)

		const key = imageBlobKey(this.tenantId, id)
		await this.blobs.put(key, bytes, contentType)
		try {
			return await this.run(async (tx) => {
				await this.enforceImageQuotas(tx, ownerId, bytes.byteLength)
				await tx.run(STATEMENTS.insertImage, [
					id,
					contentType,
					null,
					bytes.byteLength,
					ownerId,
					0,
					expiresAt,
					nowIso,
				])
				return id
			})
		} catch (error) {
			await this.blobs.delete(key).catch(() => undefined)
			throw error
		}
	}

	async getImage(id: unknown): Promise<{ bytes: Uint8Array; contentType: string } | undefined> {
		const assetId = this.validImageId(id)
		const nowIso = new Date(this.imagePolicy.now()).toISOString()
		const row = await this.run(async (tx) => {
			const found = await tx.get<{
				content_type: string
				bytes: Uint8Array | null
				attached: number
				expires_at: string | null
			}>(STATEMENTS.findImage, [assetId])
			if (!found) return undefined
			if (Number(found.attached) === 0 && found.expires_at !== null && found.expires_at <= nowIso) {
				await tx.run(STATEMENTS.deleteImage, [assetId])
				return { expired: true as const }
			}
			return { expired: false as const, contentType: found.content_type, bytes: found.bytes }
		})
		if (!row) return undefined
		if (row.expired) {
			await this.deleteImageBlobs([assetId])
			return undefined
		}
		if (!this.blobs) {
			if (!row.bytes) return undefined
			return { bytes: new Uint8Array(row.bytes), contentType: row.contentType }
		}
		const object = await this.blobs.get(imageBlobKey(this.tenantId, assetId))
		if (!object) return undefined
		return { bytes: object.bytes, contentType: row.contentType || object.contentType }
	}

	private async runApplyOperations(request: unknown): Promise<{
		canvasId: string
		canvas: CanvasSummary
		board: Board
	}> {
		const { result, expiredIds } = await this.run((tx) => this.applyOperations(tx, request))
		await this.deleteImageBlobs(expiredIds)
		return result
	}

	async apply(request: unknown): Promise<Board> {
		return (await this.runApplyOperations(request)).board
	}

	applyRequest(request: unknown): Promise<{
		canvasId: string
		canvas: CanvasSummary
		board: Board
	}> {
		return this.runApplyOperations(request)
	}

	private async applyOperations(
		tx: SqlTransaction,
		request: unknown,
	): Promise<{
		expiredIds: string[]
		result: {
			canvasId: string
			canvas: CanvasSummary
			board: Board
		}
	}> {
		if (!isObject(request)) invalid('request must be an object')
		if (!hasExactKeys(request, ['operations'], ['expectedRevision', 'canvasId'])) {
			invalid('invalid operation request')
		}
		if (!Array.isArray(request.operations)) invalid('operations must be an array')
		const canvasId = Object.hasOwn(request, 'canvasId')
			? validCanvasId(request.canvasId)
			: await this.activeCanvasId(tx)
		const nowIso = new Date(this.imagePolicy.now()).toISOString()
		const expiredIds = await this.pruneExpiredImagesTx(tx, nowIso)
		const row = await this.requireRow(tx, canvasId)
		const board = await this.parseRow(tx, row)
		if (Object.hasOwn(request, 'expectedRevision')) {
			if (!Number.isInteger(request.expectedRevision) || (request.expectedRevision as number) < 0) {
				throw new OperationError(
					400,
					'INVALID_REQUEST',
					'expectedRevision must be a non-negative integer',
				)
			}
			if (request.expectedRevision !== board.revision) {
				throw new OperationError(
					409,
					'REVISION_CONFLICT',
					'Canvas revision does not match expectedRevision',
				)
			}
		}

		const next = cloneBoard(board)
		const ownershipTargets = new Set<string>()
		const createdObjects = new Set<string>()
		const labelHeightAdjustments = new Map<string, number>()
		const cascaded = new Set<string>()
		const attachingImageIds = new Set<string>()
		const activeImages = await this.listActiveImages(tx, nowIso)
		const assetIds = new Set(activeImages.keys())
		let createsImage = false
		for (const operation of request.operations as Operation[]) {
			if (!isObject(operation)) invalid('operation must be an object')

			if (operation.type === 'create') {
				if (!hasExactKeys(operation, ['type', 'shape'])) invalid('invalid create operation')
				validateShapeShape(operation.shape)
				if (
					operation.shape.type === 'note' &&
					hasVisibleNoteLabel(operation.shape.label) &&
					operation.shape.h < NOTE_MIN_LABELED_HEIGHT
				) {
					invalid(`labeled note height must be at least ${NOTE_MIN_LABELED_HEIGHT}`)
				}
				if (operation.shape.type === 'image') {
					createsImage = true
					if (!assetIds.has(operation.shape.imageId ?? '')) {
						throw new OperationError(
							400,
							'MISSING_IMAGE_ASSET',
							`image references missing asset ${operation.shape.imageId}`,
						)
					}
					if (operation.shape.imageId) attachingImageIds.add(operation.shape.imageId)
				}
				if (
					operation.shape.type === 'frame' &&
					operation.shape.backgroundImageId &&
					!operation.shape.backgroundFit
				) {
					operation.shape.backgroundFit = 'cover'
				}
				if (findShape(next, operation.shape.id)) {
					throw new OperationError(
						400,
						'DUPLICATE_ID',
						`shape id already exists: ${operation.shape.id}`,
					)
				}
				if (operation.shape.type === 'connector') {
					validateConnectorReferences(operation.shape, next.shapes)
				}
				next.shapes.push(operation.shape)
				createdObjects.add(operation.shape.id)
				continue
			}

			if (operation.type === 'restore') {
				if (!hasExactKeys(operation, ['type', 'shape', 'index']))
					invalid('invalid restore operation')
				if (!Object.hasOwn(request, 'expectedRevision'))
					invalid('restore requires expectedRevision')
				if (!Number.isInteger(operation.index) || operation.index < 0)
					invalid('invalid restore index')
				validateShapeShape(operation.shape)
				ownershipTargets.add(operation.shape.id)
				if (operation.shape.type === 'image') {
					createsImage = true
					if (operation.shape.imageId) attachingImageIds.add(operation.shape.imageId)
				}
				labelHeightAdjustments.delete(operation.shape.id)
				next.shapes = next.shapes.filter((shape) => shape.id !== operation.shape.id)
				next.shapes.splice(Math.min(operation.index, next.shapes.length), 0, operation.shape)
				continue
			}

			if (operation.type === 'update') {
				if (!hasExactKeys(operation, ['type', 'id', 'patch'])) invalid('invalid update operation')
				if (!validId(operation.id)) invalid('update id must be a non-empty string')
				ownershipTargets.add(operation.id)
				if (!isObject(operation.patch)) invalid('update patch must be an object')
				const target = findShape(next, operation.id)
				if (!target) {
					throw new OperationError(404, 'NOT_FOUND', `shape not found: ${operation.id}`)
				}
				validatePatch(target, operation.patch)
				const updated = { ...target, ...operation.patch } as Shape
				if (target.type === 'note' && updated.type === 'note') {
					if (Object.hasOwn(operation.patch, 'h')) {
						labelHeightAdjustments.delete(target.id)
						if (hasVisibleNoteLabel(updated.label) && updated.h < NOTE_MIN_LABELED_HEIGHT) {
							invalid(`labeled note height must be at least ${NOTE_MIN_LABELED_HEIGHT}`)
						}
					} else {
						const adjustment = noteLabelHeightDelta(target.label, updated.label)
						if (adjustment !== 0) updated.h += adjustment
						if (hasVisibleNoteLabel(updated.label) && updated.h < NOTE_MIN_LABELED_HEIGHT) {
							invalid(`labeled note height must be at least ${NOTE_MIN_LABELED_HEIGHT}`)
						}
						if (adjustment !== 0) {
							labelHeightAdjustments.set(
								target.id,
								(labelHeightAdjustments.get(target.id) ?? 0) + adjustment,
							)
						}
					}
				}
				if (updated.type !== 'connector' && updated.frameId === null) {
					delete updated.frameId
				}
				if (updated.type === 'frame' && updated.backgroundImageId === null) {
					delete updated.backgroundImageId
				}
				if (updated.type === 'image' && Object.hasOwn(operation.patch, 'imageId')) {
					if (!assetIds.has(updated.imageId ?? '')) {
						throw new OperationError(
							400,
							'MISSING_IMAGE_ASSET',
							`image references missing asset ${updated.imageId}`,
						)
					}
					if (updated.imageId) attachingImageIds.add(updated.imageId)
				}
				validateShapeShape(updated)
				if (updated.type === 'connector') {
					validateConnectorReferences(updated, next.shapes)
				}
				const index = next.shapes.findIndex((shape) => shape.id === operation.id)
				next.shapes[index] = updated
				continue
			}

			if (operation.type === 'set_action_done') {
				if (!hasExactKeys(operation, ['type', 'id', 'itemId', 'done'])) {
					invalid('invalid set_action_done operation')
				}
				if (!Object.hasOwn(request, 'expectedRevision')) {
					invalid('set_action_done requires expectedRevision')
				}
				if (!validId(operation.id) || !validId(operation.itemId) || operation.itemId.length > 64) {
					invalid(
						'set_action_done id and itemId must be non-empty strings, with itemId at most 64 characters',
					)
				}
				if (typeof operation.done !== 'boolean') invalid('set_action_done done must be a boolean')
				ownershipTargets.add(operation.id)
				const target = findShape(next, operation.id)
				if (!target) {
					throw new OperationError(404, 'NOT_FOUND', `shape not found: ${operation.id}`)
				}
				if (target.type !== 'actions') {
					invalid('set_action_done target must be an actions shape')
				}
				const itemIndex = target.items?.findIndex((item) => item.id === operation.itemId) ?? -1
				if (itemIndex < 0) {
					throw new OperationError(
						404,
						'NOT_FOUND',
						`action item not found: ${operation.id}/${operation.itemId}`,
					)
				}
				const items = target.items?.map((item, index) =>
					index === itemIndex ? { ...item, done: operation.done } : { ...item },
				)
				const updated: Shape = { ...target, items }
				validateShapeShape(updated)
				next.shapes[next.shapes.findIndex((shape) => shape.id === operation.id)] = updated
				continue
			}

			if (operation.type === 'delete') {
				if (!hasExactKeys(operation, ['type', 'id'])) invalid('invalid delete operation')
				if (!validId(operation.id)) invalid('delete id must be a non-empty string')
				ownershipTargets.add(operation.id)
				if (!findShape(next, operation.id)) {
					if (cascaded.has(operation.id)) continue
					throw new OperationError(404, 'NOT_FOUND', `shape not found: ${operation.id}`)
				}
				const removed = findShape(next, operation.id)
				labelHeightAdjustments.delete(operation.id)
				next.shapes = next.shapes.filter((shape) => {
					if (shape.id === operation.id) return false
					if (
						shape.type === 'connector' &&
						(shape.from === operation.id || shape.to === operation.id)
					) {
						cascaded.add(shape.id)
						return false
					}
					return true
				})
				if (removed?.type === 'image') {
					next.shapes = next.shapes.map((shape) => {
						if (shape.type !== 'frame' || shape.backgroundImageId !== operation.id) return shape
						const { backgroundImageId: _backgroundImageId, ...rest } = shape
						return rest as Shape
					})
				}
				if (removed?.type === 'frame') {
					next.shapes = next.shapes.map((shape) => {
						if (shape.type === 'connector' || shape.frameId !== operation.id) return shape
						const { frameId: _frameId, ...rest } = shape
						return rest as Shape
					})
				}
				continue
			}

			invalid('invalid operation type')
		}

		validateAutomaticNoteGeometry(next, labelHeightAdjustments)
		validateBoardState(next, assetIds)
		if (
			createsImage &&
			next.shapes.filter((shape) => shape.type === 'image').length > MAX_CANVAS_IMAGES
		) {
			throw new OperationError(
				409,
				'IMAGE_CAP_REACHED',
				`A canvas cannot contain more than ${MAX_CANVAS_IMAGES} image shapes`,
			)
		}
		await this.authorizeObjectChanges(tx, canvasId, board, next, ownershipTargets, createdObjects)
		if (attachingImageIds.size > 0) {
			const actor = this.demoActor?.()
			for (const imageId of attachingImageIds) {
				const asset = activeImages.get(imageId)
				if (!asset) {
					throw new OperationError(
						400,
						'MISSING_IMAGE_ASSET',
						`image references missing asset ${imageId}`,
					)
				}
				if (
					actor &&
					!asset.attached &&
					asset.ownerId !== '' &&
					asset.ownerId !== actor.participantId
				) {
					throw new OperationError(
						403,
						'IMAGE_OWNER_MISMATCH',
						'Cannot attach an image uploaded by another participant',
					)
				}
				if (!asset.attached) {
					await tx.run(STATEMENTS.attachImage, [imageId])
				}
			}
		}
		await this.includeObjectOwners(tx, canvasId, next)
		if (request.operations.length > 0) next.revision += 1
		const updatedAt = new Date(this.imagePolicy.now()).toISOString()
		const changes = await tx.run(STATEMENTS.updateBoard, [
			next.revision,
			JSON.stringify(next.shapes),
			updatedAt,
			canvasId,
			board.revision,
		])
		if (changes !== 1) {
			throw new OperationError(
				409,
				'REVISION_CONFLICT',
				'Canvas revision changed during the operation',
			)
		}
		const updatedRow = await this.requireRow(tx, canvasId)
		return {
			expiredIds,
			result: {
				canvasId,
				canvas: await this.summaryOf(tx, updatedRow),
				board: cloneBoard(next),
			},
		}
	}

	createCanvas(
		name?: unknown,
		activate = false,
	): Promise<{ state: CanvasSnapshot; canvas: CanvasSummary }> {
		return this.run(async (tx) => {
			const canvasName = name === undefined ? 'Untitled canvas' : validCanvasName(name)
			const id = globalThis.crypto.randomUUID()
			const now = new Date().toISOString()
			await tx.run(STATEMENTS.insertCanvas, [id, canvasName, 0, '[]', now, now])
			if (activate) await tx.run(STATEMENTS.saveActiveCanvas, [id])
			await tx.run(STATEMENTS.bumpStateVersion)
			const state = await this.readState(tx, true)
			const canvas = state.canvases.find((candidate) => candidate.id === id)
			if (!canvas) throw new Error('Created canvas is missing from the state')
			return { state, canvas }
		})
	}

	renameCanvas(canvasId: string, name: unknown): Promise<CanvasSnapshot> {
		return this.run(async (tx) => {
			const id = validCanvasId(canvasId)
			const canvasName = validCanvasName(name)
			await this.requireRow(tx, id)
			await tx.run(STATEMENTS.renameCanvas, [canvasName, id])
			await tx.run(STATEMENTS.bumpStateVersion)
			return this.readState(tx, true)
		})
	}

	deleteCanvas(canvasId: string): Promise<CanvasSnapshot> {
		return this.run(async (tx) => {
			const id = validCanvasId(canvasId)
			await this.requireRow(tx, id)
			const count = await tx.get<{ count: number | string }>(STATEMENTS.countCanvases)
			if (Number(count?.count ?? 0) <= 1) {
				throw new OperationError(400, 'LAST_CANVAS', 'A board must keep at least one canvas')
			}
			await tx.run(STATEMENTS.deleteCanvas, [id])
			await tx.run(STATEMENTS.deleteObjectOwners, [id])
			await tx.run(STATEMENTS.deleteCanvasEditors, [id])
			const tenant = await tx.get<{ active_canvas_id: string | null }>(STATEMENTS.findTenant)
			if (tenant?.active_canvas_id === id) {
				const next = await tx.get<{ id: string }>(STATEMENTS.firstCanvas)
				if (next) await tx.run(STATEMENTS.saveActiveCanvas, [next.id])
			}
			await tx.run(STATEMENTS.bumpStateVersion)
			return this.readState(tx, true)
		})
	}

	activateCanvas(canvasId: string): Promise<CanvasSnapshot> {
		return this.run(async (tx) => {
			const id = validCanvasId(canvasId)
			await this.requireRow(tx, id)
			await tx.run(STATEMENTS.saveActiveCanvas, [id])
			await tx.run(STATEMENTS.bumpStateVersion)
			return this.readState(tx, true)
		})
	}
}
