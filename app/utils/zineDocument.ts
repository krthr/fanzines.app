import {
  FONT_OPTIONS,
  NO_PAINT,
  PAGE_IDS,
  PATTERN_KINDS,
  TEXT_COLOR_OPTIONS,
  type BaseElement,
  type CircleElement,
  type FontOption,
  type ImageElement,
  type LineElement,
  type PageId,
  type PatternElement,
  type PatternKind,
  type RectElement,
  type ShapeElement,
  type TextElement,
  type ZineElement,
  type ZineState
} from '~/types/zine'
import {
  DEFAULT_STROKE_WIDTH,
  MIN_PATTERN_SPACING,
  PATTERN_PRESETS,
  SHAPE_INK
} from '~/utils/zineShapes'

export const ZINE_DOCUMENT_VERSION = 1 as const

export type SerializedImageElement = Omit<ImageElement, 'src'>

export type SerializedZineElement =
  | SerializedImageElement
  | TextElement
  | ShapeElement
  | PatternElement

export type ZineDocumentV1 = {
  version: typeof ZINE_DOCUMENT_VERSION
  updatedAt: string
  selectedPageId: PageId
  previewGuides: boolean
  exportGuides: boolean
  exportSafeMargins: boolean
  pageElementIds: Record<PageId, string[]>
  elements: Record<string, SerializedZineElement>
}

export type ZineDocument = ZineDocumentV1

export type ZineDocumentMigration = (raw: Record<string, unknown>) => Record<string, unknown>

export type ZineDocumentParseErrorReason =
  | 'invalid-root'
  | 'invalid-version'
  | 'unsupported-version'
  | 'migration-failed'
  | 'invalid-elements'

export type ParseZineDocumentResult =
  | {
      ok: true
      document: ZineDocument
      warnings: string[]
      droppedElementCount: number
      droppedDanglingIdCount: number
    }
  | {
      ok: false
      reason: ZineDocumentParseErrorReason
      version?: number
    }

export type HydrateZineDocumentResult = {
  state: ZineState
  missingAssetIds: string[]
  restoredElementCount: number
}

export type SerializeZineOptions = {
  updatedAt?: string | Date
}

const PAGE_ID_SET = new Set<string>(PAGE_IDS)
const FONT_OPTION_SET = new Set<string>(FONT_OPTIONS)
const PATTERN_KIND_SET = new Set<string>(PATTERN_KINDS)
const TEXT_STYLE_SET = new Set<string>(['normal', 'bold', 'italic'])
const TEXT_ALIGN_SET = new Set<string>(['left', 'center', 'right'])
const LINE_DASH_SET = new Set<string>(['dashed', 'dotted'])
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

// Future schema migrations step one version at a time: DOCUMENT_MIGRATIONS[1] maps v1 -> v2, etc.
const DOCUMENT_MIGRATIONS: Record<number, ZineDocumentMigration> = {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isPageId(value: unknown): value is PageId {
  return typeof value === 'string' && PAGE_ID_SET.has(value)
}

function isFontOption(value: unknown): value is FontOption {
  return typeof value === 'string' && FONT_OPTION_SET.has(value)
}

function isPatternKind(value: unknown): value is PatternKind {
  return typeof value === 'string' && PATTERN_KIND_SET.has(value)
}

function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value.trim())
}

function isShapePaint(value: unknown): value is string {
  return value === NO_PAINT || isHexColor(value)
}

function clampOpacity(value: number): number {
  return Math.min(Math.max(value, 0), 1)
}

function parseTimestampToIso(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }

  if (typeof value === 'string') {
    if (value.trim().length === 0) return null
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
  }

  if (isFiniteNumber(value)) {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
  }

  return null
}

function resolveIsoTimestamp(value?: string | Date): string {
  return parseTimestampToIso(value) ?? new Date().toISOString()
}

export function createEmptyPageElementIds(): Record<PageId, string[]> {
  return PAGE_IDS.reduce((acc, pageId) => {
    acc[pageId] = []
    return acc
  }, {} as Record<PageId, string[]>)
}

function serializeElement(element: ZineElement): SerializedZineElement | null {
  if (element.type === 'text' && element.text.trim().length === 0) {
    return null
  }

  const base: BaseElement = {
    id: element.id,
    pageId: element.pageId,
    x: element.x,
    y: element.y,
    width: element.width,
    height: element.type === 'line' ? 0 : element.height,
    rotation: element.rotation,
    opacity: clampOpacity(element.opacity)
  }

  switch (element.type) {
    case 'image': {
      const serialized: SerializedImageElement = {
        ...base,
        type: 'image',
        assetId: element.assetId || element.id,
        naturalWidth: element.naturalWidth,
        naturalHeight: element.naturalHeight
      }

      if (typeof element.fileName === 'string' && element.fileName.length > 0) {
        serialized.fileName = element.fileName
      }

      return serialized
    }
    case 'text':
      return {
        ...base,
        type: 'text',
        text: element.text,
        fontFamily: element.fontFamily,
        fontSize: element.fontSize,
        fontStyle: element.fontStyle,
        fill: element.fill,
        align: element.align,
        lineHeight: element.lineHeight
      }
    case 'rect':
      return {
        ...base,
        type: 'rect',
        fill: element.fill,
        stroke: element.stroke,
        strokeWidth: element.strokeWidth
      }
    case 'circle':
      return {
        ...base,
        type: 'circle',
        fill: element.fill,
        stroke: element.stroke,
        strokeWidth: element.strokeWidth
      }
    case 'line': {
      const serialized: LineElement = {
        ...base,
        type: 'line',
        stroke: element.stroke,
        strokeWidth: element.strokeWidth
      }

      if (element.dash) {
        serialized.dash = element.dash
      }

      return serialized
    }
    case 'pattern':
      return {
        ...base,
        type: 'pattern',
        pattern: element.pattern,
        spacing: element.spacing,
        stroke: element.stroke,
        strokeWidth: element.strokeWidth
      }
  }
}

/**
 * Serializes live editor state into a portable v1 ZineDocument.
 * Strips transient editor state (`selectedElementId`, empty text elements, and `blob:` URLs).
 */
export function serializeZineState(state: ZineState, options: SerializeZineOptions = {}): ZineDocument {
  const elements: Record<string, SerializedZineElement> = {}
  const pageElementIds = createEmptyPageElementIds()
  const seenIds = new Set<string>()

  for (const pageId of PAGE_IDS) {
    const rawIds = state.pageElementIds[pageId] ?? []

    for (const id of rawIds) {
      if (seenIds.has(id)) continue

      const element = state.elements[id]
      if (!element || element.pageId !== pageId) continue

      const serialized = serializeElement(element)
      if (!serialized) continue

      seenIds.add(id)
      elements[id] = serialized
      pageElementIds[pageId].push(id)
    }
  }

  return {
    version: ZINE_DOCUMENT_VERSION,
    updatedAt: resolveIsoTimestamp(options.updatedAt),
    selectedPageId: isPageId(state.selectedPageId) ? state.selectedPageId : 'front-cover',
    previewGuides: Boolean(state.previewGuides),
    exportGuides: Boolean(state.exportGuides),
    exportSafeMargins: Boolean(state.exportSafeMargins),
    pageElementIds,
    elements
  }
}

/**
 * Deterministic fingerprint of a serialized document ignoring `updatedAt`.
 * Used to avoid redundant writes when only transient state changed.
 */
export function getDocumentFingerprint(doc: ZineDocument): string {
  const { updatedAt: _updatedAt, ...stable } = doc
  return JSON.stringify(stable)
}

export function getReferencedAssetIds(doc: ZineDocument): string[] {
  const assetIds = new Set<string>()

  for (const pageId of PAGE_IDS) {
    for (const id of doc.pageElementIds[pageId]) {
      const element = doc.elements[id]
      if (element?.type === 'image') {
        assetIds.add(element.assetId)
      }
    }
  }

  return Array.from(assetIds)
}

export function isDocumentEmpty(doc: ZineDocument): boolean {
  return Object.keys(doc.elements).length === 0
}

/**
 * Runs sequential version migrations from `raw.version` up to `targetVersion`.
 * Returns `null` if a required migration step is missing or returns invalid data.
 */
export function migrateRawZineDocument(
  raw: Record<string, unknown>,
  targetVersion: number = ZINE_DOCUMENT_VERSION,
  migrations: Record<number, ZineDocumentMigration> = DOCUMENT_MIGRATIONS
): Record<string, unknown> | null {
  let current = raw
  const initialVersion = current.version

  if (typeof initialVersion !== 'number' || !Number.isInteger(initialVersion) || initialVersion < 1) {
    return null
  }

  let version = initialVersion

  while (version < targetVersion) {
    const migrate = migrations[version]
    if (!migrate) return null

    const next = migrate(current)
    if (!isRecord(next)) return null

    const nextVersion = next.version
    if (typeof nextVersion !== 'number' || !Number.isInteger(nextVersion) || nextVersion <= version) {
      return null
    }

    current = next
    version = nextVersion
  }

  return current
}

function validateElement(key: string, raw: unknown, warnings: string[]): SerializedZineElement | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id !== key) return null
  if (!isPageId(raw.pageId)) return null
  if (typeof raw.type !== 'string') return null

  const { x, y, width, height, rotation } = raw
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(rotation)) return null

  const isLine = raw.type === 'line'
  if (!isFiniteNumber(width) || (isLine ? width < 0 : width <= 0)) return null
  if (isLine) {
    if (height !== undefined && !isFiniteNumber(height)) return null
  } else if (!isFiniteNumber(height) || height <= 0) {
    return null
  }

  let opacity = 1
  if (isFiniteNumber(raw.opacity)) {
    opacity = clampOpacity(raw.opacity)
  } else if (raw.opacity !== undefined) {
    warnings.push(`Element "${key}" had an invalid opacity; defaulted to 1.`)
  }

  const base: BaseElement = {
    id: raw.id,
    pageId: raw.pageId,
    x,
    y,
    width,
    height: isLine ? 0 : (height as number),
    rotation,
    opacity
  }

  switch (raw.type) {
    case 'image': {
      if (typeof raw.assetId !== 'string' || raw.assetId.trim().length === 0) return null
      if (!isFiniteNumber(raw.naturalWidth) || raw.naturalWidth <= 0) return null
      if (!isFiniteNumber(raw.naturalHeight) || raw.naturalHeight <= 0) return null

      const element: SerializedImageElement = {
        ...base,
        type: 'image',
        assetId: raw.assetId,
        naturalWidth: raw.naturalWidth,
        naturalHeight: raw.naturalHeight
      }

      if (typeof raw.fileName === 'string' && raw.fileName.length > 0) {
        element.fileName = raw.fileName
      }

      return element
    }

    case 'text': {
      if (typeof raw.text !== 'string' || raw.text.trim().length === 0) return null
      if (!isFiniteNumber(raw.fontSize) || raw.fontSize <= 0) return null

      const fontFamily: FontOption = isFontOption(raw.fontFamily) ? raw.fontFamily : FONT_OPTIONS[0]
      if (fontFamily !== raw.fontFamily) {
        warnings.push(`Text element "${key}" had an unknown fontFamily; defaulted to "${fontFamily}".`)
      }

      const fontStyle = typeof raw.fontStyle === 'string' && TEXT_STYLE_SET.has(raw.fontStyle)
        ? (raw.fontStyle as TextElement['fontStyle'])
        : 'normal'

      const align = typeof raw.align === 'string' && TEXT_ALIGN_SET.has(raw.align)
        ? (raw.align as TextElement['align'])
        : 'left'

      const fill = isHexColor(raw.fill) ? raw.fill.trim() : TEXT_COLOR_OPTIONS[0]
      const lineHeight = isFiniteNumber(raw.lineHeight) && raw.lineHeight > 0 ? raw.lineHeight : 1.2

      return {
        ...base,
        type: 'text',
        text: raw.text,
        fontFamily,
        fontSize: raw.fontSize,
        fontStyle,
        fill,
        align,
        lineHeight
      }
    }

    case 'rect':
    case 'circle': {
      let fill = isShapePaint(raw.fill) ? raw.fill.trim() : NO_PAINT
      let stroke = isShapePaint(raw.stroke) ? raw.stroke.trim() : SHAPE_INK

      // A rectangle or circle cannot drop both fill and stroke.
      if (fill === NO_PAINT && stroke === NO_PAINT) {
        stroke = SHAPE_INK
        warnings.push(`Shape element "${key}" had neither fill nor stroke; restored default stroke.`)
      }

      const strokeWidth = isFiniteNumber(raw.strokeWidth) && raw.strokeWidth >= 0
        ? raw.strokeWidth
        : DEFAULT_STROKE_WIDTH

      if (raw.type === 'rect') {
        const rect: RectElement = { ...base, type: 'rect', fill, stroke, strokeWidth }
        return rect
      }

      const circle: CircleElement = { ...base, type: 'circle', fill, stroke, strokeWidth }
      return circle
    }

    case 'line': {
      const stroke = isHexColor(raw.stroke) ? raw.stroke.trim() : SHAPE_INK
      const strokeWidth = isFiniteNumber(raw.strokeWidth) && raw.strokeWidth > 0
        ? raw.strokeWidth
        : DEFAULT_STROKE_WIDTH

      const line: LineElement = {
        ...base,
        type: 'line',
        stroke,
        strokeWidth
      }

      if (typeof raw.dash === 'string' && LINE_DASH_SET.has(raw.dash)) {
        line.dash = raw.dash as LineElement['dash']
      }

      return line
    }

    case 'pattern': {
      if (!isPatternKind(raw.pattern)) return null

      const preset = PATTERN_PRESETS[raw.pattern]
      const spacing = isFiniteNumber(raw.spacing) && raw.spacing > 0
        ? Math.max(raw.spacing, MIN_PATTERN_SPACING)
        : preset.spacing
      const stroke = isHexColor(raw.stroke) ? raw.stroke.trim() : preset.stroke
      const strokeWidth = isFiniteNumber(raw.strokeWidth) && raw.strokeWidth > 0
        ? raw.strokeWidth
        : preset.strokeWidth

      const pattern: PatternElement = {
        ...base,
        type: 'pattern',
        pattern: raw.pattern,
        spacing,
        stroke,
        strokeWidth
      }

      return pattern
    }

    default:
      return null
  }
}

/**
 * Strictly validates (and migrates when needed) an untrusted persisted ZineDocument.
 * Corrupted elements and dangling pageElementIds are dropped safely without throwing.
 */
export function parseZineDocument(raw: unknown): ParseZineDocumentResult {
  if (!isRecord(raw)) {
    return { ok: false, reason: 'invalid-root' }
  }

  const rawVersion = raw.version
  if (typeof rawVersion !== 'number' || !Number.isInteger(rawVersion) || rawVersion < 1) {
    return { ok: false, reason: 'invalid-version' }
  }

  if (rawVersion > ZINE_DOCUMENT_VERSION) {
    return { ok: false, reason: 'unsupported-version', version: rawVersion }
  }

  const migrated = rawVersion < ZINE_DOCUMENT_VERSION
    ? migrateRawZineDocument(raw, ZINE_DOCUMENT_VERSION)
    : raw

  if (!migrated) {
    return { ok: false, reason: 'migration-failed', version: rawVersion }
  }

  if (!isRecord(migrated.elements)) {
    return { ok: false, reason: 'invalid-elements' }
  }

  const warnings: string[] = []
  let droppedElementCount = 0
  let droppedDanglingIdCount = 0

  const validatedElements: Record<string, SerializedZineElement> = {}
  for (const [key, rawElement] of Object.entries(migrated.elements)) {
    if (FORBIDDEN_KEYS.has(key)) {
      droppedElementCount += 1
      continue
    }
    const validated = validateElement(key, rawElement, warnings)
    if (validated) {
      validatedElements[key] = validated
    } else {
      droppedElementCount += 1
    }
  }

  const pageElementIds = createEmptyPageElementIds()
  const placedIds = new Set<string>()
  const rawPageMap = isRecord(migrated.pageElementIds) ? migrated.pageElementIds : null

  if (rawPageMap) {
    for (const pageId of PAGE_IDS) {
      const rawIds = rawPageMap[pageId]
      if (!Array.isArray(rawIds)) continue

      for (const id of rawIds) {
        if (typeof id !== 'string' || FORBIDDEN_KEYS.has(id) || placedIds.has(id)) {
          droppedDanglingIdCount += 1
          continue
        }

        const element = Object.hasOwn(validatedElements, id) ? validatedElements[id] : undefined
        if (!element || element.pageId !== pageId) {
          droppedDanglingIdCount += 1
          continue
        }

        placedIds.add(id)
        pageElementIds[pageId].push(id)
      }
    }
  } else if (migrated.pageElementIds !== undefined) {
    warnings.push('Invalid pageElementIds map; reconstructed from elements.')
  }

  // Reconcile any valid elements missing from pageElementIds so both maps stay in sync.
  for (const [id, element] of Object.entries(validatedElements)) {
    if (!placedIds.has(id)) {
      placedIds.add(id)
      pageElementIds[element.pageId].push(id)
    }
  }

  let selectedPageId: PageId = 'front-cover'
  if (isPageId(migrated.selectedPageId)) {
    selectedPageId = migrated.selectedPageId
  } else if (migrated.selectedPageId !== undefined) {
    warnings.push('Invalid selectedPageId; defaulted to "front-cover".')
  }

  const parsedUpdatedAt = parseTimestampToIso(migrated.updatedAt)
  let updatedAt: string
  if (parsedUpdatedAt) {
    updatedAt = parsedUpdatedAt
  } else {
    updatedAt = new Date(0).toISOString()
    warnings.push('Missing or invalid updatedAt timestamp.')
  }

  const previewGuides = typeof migrated.previewGuides === 'boolean' ? migrated.previewGuides : true
  const exportGuides = typeof migrated.exportGuides === 'boolean' ? migrated.exportGuides : true
  const exportSafeMargins = typeof migrated.exportSafeMargins === 'boolean' ? migrated.exportSafeMargins : true

  return {
    ok: true,
    document: {
      version: ZINE_DOCUMENT_VERSION,
      updatedAt,
      selectedPageId,
      previewGuides,
      exportGuides,
      exportSafeMargins,
      pageElementIds,
      elements: validatedElements
    },
    warnings,
    droppedElementCount,
    droppedDanglingIdCount
  }
}

/**
 * Hydrates a validated ZineDocument into live ZineState by resolving image `assetId`s to `src` URLs.
 * Drops image elements whose asset cannot be resolved and keeps `pageElementIds` in sync.
 */
export function hydrateZineDocument(
  doc: ZineDocument,
  resolveAssetSrc: (assetId: string) => string | null | undefined
): HydrateZineDocumentResult {
  const elements: Record<string, ZineElement> = {}
  const pageElementIds = createEmptyPageElementIds()
  const missingAssetIdSet = new Set<string>()

  for (const pageId of PAGE_IDS) {
    for (const id of doc.pageElementIds[pageId]) {
      const serialized = doc.elements[id]
      if (!serialized || serialized.pageId !== pageId) continue

      if (serialized.type === 'image') {
        const src = resolveAssetSrc(serialized.assetId)
        if (!src) {
          missingAssetIdSet.add(serialized.assetId)
          continue
        }

        elements[id] = {
          ...serialized,
          src
        }
        pageElementIds[pageId].push(id)
        continue
      }

      elements[id] = { ...serialized }
      pageElementIds[pageId].push(id)
    }
  }

  return {
    state: {
      selectedPageId: isPageId(doc.selectedPageId) ? doc.selectedPageId : 'front-cover',
      selectedElementId: null,
      elements,
      pageElementIds,
      previewGuides: Boolean(doc.previewGuides),
      exportGuides: Boolean(doc.exportGuides),
      exportSafeMargins: Boolean(doc.exportSafeMargins)
    },
    missingAssetIds: Array.from(missingAssetIdSet),
    restoredElementCount: Object.keys(elements).length
  }
}
