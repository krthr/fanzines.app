import { describe, expect, it } from 'vitest'
import {
  FONT_OPTIONS,
  NO_PAINT,
  PAGE_IDS,
  TEXT_COLOR_OPTIONS,
  type CircleElement,
  type ImageElement,
  type LineElement,
  type PatternElement,
  type RectElement,
  type TextElement,
  type ZineState
} from '~/types/zine'
import {
  ZINE_DOCUMENT_VERSION,
  createEmptyPageElementIds,
  getDocumentFingerprint,
  getReferencedAssetIds,
  hydrateZineDocument,
  isDocumentEmpty,
  migrateRawZineDocument,
  parseZineDocument,
  serializeZineState
} from '~/utils/zineDocument'
import {
  DEFAULT_STROKE_WIDTH,
  MIN_PATTERN_SPACING,
  PATTERN_PRESETS,
  SHAPE_INK
} from '~/utils/zineShapes'

function createSampleState(): ZineState {
  const pageElementIds = createEmptyPageElementIds()

  const image: ImageElement = {
    id: 'img-1',
    assetId: 'asset-photo-1',
    type: 'image',
    pageId: 'front-cover',
    src: 'blob:https://fanzines.app/ephemeral-1',
    fileName: 'cover.png',
    naturalWidth: 1200,
    naturalHeight: 800,
    x: 50,
    y: 100,
    width: 900,
    height: 600,
    rotation: 5,
    opacity: 0.9
  }

  const text: TextElement = {
    id: 'txt-1',
    type: 'text',
    pageId: 'front-cover',
    text: 'Zine Title',
    x: 100,
    y: 150,
    width: 700,
    height: 180,
    rotation: 0,
    opacity: 1,
    fontFamily: 'Courier New',
    fontSize: 64,
    fontStyle: 'bold',
    fill: '#d25a36',
    align: 'center',
    lineHeight: 1.25
  }

  const rect: RectElement = {
    id: 'rect-1',
    type: 'rect',
    pageId: 'p1',
    x: 20,
    y: 40,
    width: 300,
    height: 200,
    rotation: 12,
    opacity: 0.75,
    fill: '#e9ff5c',
    stroke: '#0b0a09',
    strokeWidth: DEFAULT_STROKE_WIDTH
  }

  const circle: CircleElement = {
    id: 'circ-1',
    type: 'circle',
    pageId: 'p1',
    x: 400,
    y: 300,
    width: 240,
    height: 240,
    rotation: 0,
    opacity: 1,
    fill: NO_PAINT,
    stroke: '#2f5bea',
    strokeWidth: 8
  }

  const line: LineElement = {
    id: 'line-1',
    type: 'line',
    pageId: 'p2',
    x: 100,
    y: 500,
    width: 600,
    height: 0,
    rotation: -15,
    opacity: 1,
    stroke: '#0b0a09',
    strokeWidth: 6,
    dash: 'dashed'
  }

  const pattern: PatternElement = {
    id: 'pat-1',
    type: 'pattern',
    pageId: 'back-cover',
    x: 60,
    y: 60,
    width: 880,
    height: 1200,
    rotation: 0,
    opacity: 1,
    pattern: 'dot-grid',
    spacing: PATTERN_PRESETS['dot-grid'].spacing,
    stroke: PATTERN_PRESETS['dot-grid'].stroke,
    strokeWidth: PATTERN_PRESETS['dot-grid'].strokeWidth
  }

  pageElementIds['front-cover'] = [image.id, text.id]
  pageElementIds.p1 = [rect.id, circle.id]
  pageElementIds.p2 = [line.id]
  pageElementIds['back-cover'] = [pattern.id]

  return {
    selectedPageId: 'p1',
    selectedElementId: 'rect-1',
    elements: {
      [image.id]: image,
      [text.id]: text,
      [rect.id]: rect,
      [circle.id]: circle,
      [line.id]: line,
      [pattern.id]: pattern
    },
    pageElementIds,
    previewGuides: false,
    exportGuides: true,
    exportSafeMargins: false
  }
}

describe('zineDocument', () => {
  describe('serializeZineState', () => {
    it('serializes all element types, replaces blob src with assetId, and strips selectedElementId', () => {
      const state = createSampleState()
      const updatedAt = '2026-11-30T19:00:00.000Z'
      const doc = serializeZineState(state, { updatedAt })

      expect(doc.version).toBe(ZINE_DOCUMENT_VERSION)
      expect(doc.updatedAt).toBe(updatedAt)
      expect(doc.selectedPageId).toBe('p1')
      expect(doc.previewGuides).toBe(false)
      expect(doc.exportGuides).toBe(true)
      expect(doc.exportSafeMargins).toBe(false)
      expect('selectedElementId' in doc).toBe(false)

      const img = doc.elements['img-1']
      expect(img).toBeDefined()
      expect(img?.type).toBe('image')
      if (img?.type === 'image') {
        expect(img.assetId).toBe('asset-photo-1')
        expect(img.fileName).toBe('cover.png')
        expect(img.naturalWidth).toBe(1200)
        expect(img.naturalHeight).toBe(800)
        expect('src' in img).toBe(false)
      }

      expect(Object.keys(doc.elements)).toHaveLength(6)
      expect(doc.pageElementIds['front-cover']).toEqual(['img-1', 'txt-1'])
      expect(doc.pageElementIds.p1).toEqual(['rect-1', 'circ-1'])
      expect(doc.pageElementIds.p2).toEqual(['line-1'])
      expect(doc.pageElementIds['back-cover']).toEqual(['pat-1'])
    })

    it('strips empty and whitespace-only text elements and keeps pageElementIds in sync', () => {
      const state = createSampleState()
      const emptyText: TextElement = {
        id: 'txt-empty',
        type: 'text',
        pageId: 'front-cover',
        text: '   \n\t  ',
        x: 10,
        y: 10,
        width: 200,
        height: 100,
        rotation: 0,
        opacity: 1,
        fontFamily: FONT_OPTIONS[0],
        fontSize: 48,
        fontStyle: 'normal',
        fill: TEXT_COLOR_OPTIONS[0],
        align: 'left',
        lineHeight: 1.2
      }
      state.elements[emptyText.id] = emptyText
      state.pageElementIds['front-cover'].push(emptyText.id)

      const doc = serializeZineState(state, { updatedAt: '2026-11-30T19:00:00.000Z' })

      expect(doc.elements['txt-empty']).toBeUndefined()
      expect(doc.pageElementIds['front-cover']).toEqual(['img-1', 'txt-1'])
    })

    it('deduplicates pageElementIds, drops mismatched/dangling entries, and clamps invalid selectedPageId', () => {
      const state = createSampleState()
      state.selectedPageId = 'unknown-page' as ZineState['selectedPageId']
      state.pageElementIds['front-cover'] = ['img-1', 'img-1', 'missing-id', 'rect-1', 'txt-1']

      const doc = serializeZineState(state)

      expect(doc.selectedPageId).toBe('front-cover')
      expect(doc.pageElementIds['front-cover']).toEqual(['img-1', 'txt-1'])
    })
  })

  describe('helpers (fingerprint, referenced assets, empty check)', () => {
    it('computes identical fingerprints when only updatedAt or selectedElementId differs', () => {
      const stateA = createSampleState()
      const stateB = createSampleState()
      stateB.selectedElementId = null

      const docA = serializeZineState(stateA, { updatedAt: '2026-01-01T00:00:00.000Z' })
      const docB = serializeZineState(stateB, { updatedAt: '2026-12-31T23:59:59.000Z' })

      expect(getDocumentFingerprint(docA)).toBe(getDocumentFingerprint(docB))

      stateB.previewGuides = true
      const docC = serializeZineState(stateB, { updatedAt: '2026-01-01T00:00:00.000Z' })
      expect(getDocumentFingerprint(docC)).not.toBe(getDocumentFingerprint(docA))
    })

    it('collects unique referenced assetIds and detects empty documents', () => {
      const state = createSampleState()
      const doc = serializeZineState(state)

      expect(getReferencedAssetIds(doc)).toEqual(['asset-photo-1'])
      expect(isDocumentEmpty(doc)).toBe(false)

      const emptyDoc = serializeZineState({
        selectedPageId: 'front-cover',
        selectedElementId: null,
        elements: {},
        pageElementIds: createEmptyPageElementIds(),
        previewGuides: true,
        exportGuides: true,
        exportSafeMargins: true
      })

      expect(getReferencedAssetIds(emptyDoc)).toEqual([])
      expect(isDocumentEmpty(emptyDoc)).toBe(true)
    })
  })

  describe('parseZineDocument', () => {
    it('round-trips a valid v1 document without warnings or dropped items', () => {
      const doc = serializeZineState(createSampleState(), { updatedAt: '2026-11-30T19:00:00.000Z' })
      const parsed = parseZineDocument(JSON.parse(JSON.stringify(doc)))

      expect(parsed.ok).toBe(true)
      if (!parsed.ok) return

      expect(parsed.document).toEqual(doc)
      expect(parsed.warnings).toEqual([])
      expect(parsed.droppedElementCount).toBe(0)
      expect(parsed.droppedDanglingIdCount).toBe(0)
    })

    it('rejects non-objects, invalid versions, future unsupported versions, and invalid elements maps', () => {
      expect(parseZineDocument(null)).toEqual({ ok: false, reason: 'invalid-root' })
      expect(parseZineDocument('corrupted')).toEqual({ ok: false, reason: 'invalid-root' })
      expect(parseZineDocument([])).toEqual({ ok: false, reason: 'invalid-root' })

      expect(parseZineDocument({ version: 0, elements: {} })).toEqual({ ok: false, reason: 'invalid-version' })
      expect(parseZineDocument({ version: '1', elements: {} })).toEqual({ ok: false, reason: 'invalid-version' })
      expect(parseZineDocument({ version: 1.5, elements: {} })).toEqual({ ok: false, reason: 'invalid-version' })

      expect(parseZineDocument({ version: 99, elements: {} })).toEqual({
        ok: false,
        reason: 'unsupported-version',
        version: 99
      })

      expect(parseZineDocument({ version: 1, elements: null })).toEqual({ ok: false, reason: 'invalid-elements' })
      expect(parseZineDocument({ version: 1, elements: [] })).toEqual({ ok: false, reason: 'invalid-elements' })
    })

    it('falls back safely when numeric updatedAt is outside the JavaScript Date range', () => {
      const parsed = parseZineDocument({
        version: 1,
        updatedAt: 1e20,
        elements: {}
      })

      expect(parsed.ok).toBe(true)
      if (!parsed.ok) return

      expect(parsed.document.updatedAt).toBe(new Date(0).toISOString())
      expect(parsed.warnings.length).toBeGreaterThan(0)
    })

    it('drops forbidden prototype keys in elements and pageElementIds', () => {
      const elements = JSON.parse(
        '{"__proto__":{"id":"__proto__","type":"rect","pageId":"front-cover","x":0,"y":0,"width":10,"height":10,"rotation":0,"opacity":1,"fill":"#0b0a09","stroke":"#0b0a09","strokeWidth":2},"constructor":{"id":"constructor","type":"rect","pageId":"front-cover","x":0,"y":0,"width":10,"height":10,"rotation":0,"opacity":1,"fill":"#0b0a09","stroke":"#0b0a09","strokeWidth":2}}'
      )
      const parsed = parseZineDocument({
        version: 1,
        updatedAt: '2026-11-30T19:00:00.000Z',
        pageElementIds: { 'front-cover': ['__proto__', 'constructor', 'toString'] },
        elements
      })

      expect(parsed.ok).toBe(true)
      if (!parsed.ok) return

      expect(Object.keys(parsed.document.elements)).toEqual([])
      expect(parsed.document.pageElementIds['front-cover']).toEqual([])
      expect(parsed.droppedDanglingIdCount).toBe(3)
    })

    it('clamps invalid selectedPageId, falls back invalid booleans/timestamps, and sanitizes salvageable fields', () => {
      const raw = {
        version: 1,
        updatedAt: 1700000000000,
        selectedPageId: 'page-99',
        previewGuides: 'yes',
        exportGuides: false,
        exportSafeMargins: null,
        pageElementIds: {
          'front-cover': ['txt-1', 'rect-1', 'line-1', 'pat-1']
        },
        elements: {
          'txt-1': {
            id: 'txt-1',
            type: 'text',
            pageId: 'front-cover',
            text: 'Hello',
            x: 10,
            y: 20,
            width: 300,
            height: 100,
            rotation: 0,
            opacity: 2.5,
            fontFamily: 'UnknownFont',
            fontSize: 48,
            fontStyle: 'heavy',
            fill: 'not-a-color',
            align: 'justify',
            lineHeight: -1
          },
          'rect-1': {
            id: 'rect-1',
            type: 'rect',
            pageId: 'front-cover',
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            rotation: 0,
            opacity: -0.5,
            fill: NO_PAINT,
            stroke: NO_PAINT,
            strokeWidth: -5
          },
          'line-1': {
            id: 'line-1',
            type: 'line',
            pageId: 'front-cover',
            x: 10,
            y: 20,
            width: 100,
            height: 40,
            rotation: 0,
            opacity: 1,
            stroke: 'bad',
            strokeWidth: 0,
            dash: 'zigzag'
          },
          'pat-1': {
            id: 'pat-1',
            type: 'pattern',
            pageId: 'front-cover',
            x: 0,
            y: 0,
            width: 400,
            height: 500,
            rotation: 0,
            opacity: 1,
            pattern: 'lined',
            spacing: 1,
            stroke: 'invalid',
            strokeWidth: -2
          }
        }
      }

      const parsed = parseZineDocument(raw)
      expect(parsed.ok).toBe(true)
      if (!parsed.ok) return

      expect(parsed.document.selectedPageId).toBe('front-cover')
      expect(parsed.document.updatedAt).toBe(new Date(1700000000000).toISOString())
      expect(parsed.document.previewGuides).toBe(true)
      expect(parsed.document.exportGuides).toBe(false)
      expect(parsed.document.exportSafeMargins).toBe(true)

      const txt = parsed.document.elements['txt-1']
      expect(txt?.type).toBe('text')
      if (txt?.type === 'text') {
        expect(txt.opacity).toBe(1)
        expect(txt.fontFamily).toBe(FONT_OPTIONS[0])
        expect(txt.fontStyle).toBe('normal')
        expect(txt.fill).toBe(TEXT_COLOR_OPTIONS[0])
        expect(txt.align).toBe('left')
        expect(txt.lineHeight).toBe(1.2)
      }

      const rect = parsed.document.elements['rect-1']
      expect(rect?.type).toBe('rect')
      if (rect?.type === 'rect') {
        expect(rect.opacity).toBe(0)
        expect(rect.fill).toBe(NO_PAINT)
        expect(rect.stroke).toBe(SHAPE_INK)
        expect(rect.strokeWidth).toBe(DEFAULT_STROKE_WIDTH)
      }

      const line = parsed.document.elements['line-1']
      expect(line?.type).toBe('line')
      if (line?.type === 'line') {
        expect(line.height).toBe(0)
        expect(line.stroke).toBe(SHAPE_INK)
        expect(line.strokeWidth).toBe(DEFAULT_STROKE_WIDTH)
        expect(line.dash).toBeUndefined()
      }

      const pat = parsed.document.elements['pat-1']
      expect(pat?.type).toBe('pattern')
      if (pat?.type === 'pattern') {
        expect(pat.spacing).toBe(MIN_PATTERN_SPACING)
        expect(pat.stroke).toBe(PATTERN_PRESETS.lined.stroke)
        expect(pat.strokeWidth).toBe(PATTERN_PRESETS.lined.strokeWidth)
      }
    })

    it('drops corrupted elements, dangling/duplicate pageElementIds, and reconciles orphaned valid elements', () => {
      const raw = {
        version: 1,
        updatedAt: '2026-11-30T19:00:00.000Z',
        selectedPageId: 'p2',
        pageElementIds: {
          'front-cover': ['valid-img', 'valid-img', 'dangling-1', 'bad-nan', 'orphan-p2'],
          p1: ['bad-empty-text', 'bad-img-no-asset', 'bad-pattern', 'bad-type', 'bad-mismatch']
        },
        elements: {
          'valid-img': {
            id: 'valid-img',
            type: 'image',
            pageId: 'front-cover',
            assetId: 'a1',
            src: 'blob:should-be-stripped',
            naturalWidth: 400,
            naturalHeight: 300,
            x: 0,
            y: 0,
            width: 400,
            height: 300,
            rotation: 0,
            opacity: 1
          },
          'orphan-p2': {
            id: 'orphan-p2',
            type: 'text',
            pageId: 'p2',
            text: 'Still valid',
            x: 10,
            y: 10,
            width: 200,
            height: 80,
            rotation: 0,
            opacity: 1,
            fontFamily: 'Arial',
            fontSize: 40,
            fontStyle: 'normal',
            fill: '#0b0a09',
            align: 'left',
            lineHeight: 1.2
          },
          'bad-nan': {
            id: 'bad-nan',
            type: 'rect',
            pageId: 'front-cover',
            x: Number.NaN,
            y: 0,
            width: 100,
            height: 100,
            rotation: 0,
            opacity: 1,
            fill: '#d25a36',
            stroke: '#0b0a09',
            strokeWidth: 4
          },
          'bad-empty-text': {
            id: 'bad-empty-text',
            type: 'text',
            pageId: 'p1',
            text: '   ',
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            rotation: 0,
            opacity: 1,
            fontFamily: 'Arial',
            fontSize: 40,
            fontStyle: 'normal',
            fill: '#0b0a09',
            align: 'left',
            lineHeight: 1.2
          },
          'bad-img-no-asset': {
            id: 'bad-img-no-asset',
            type: 'image',
            pageId: 'p1',
            naturalWidth: 100,
            naturalHeight: 100,
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            rotation: 0,
            opacity: 1
          },
          'bad-pattern': {
            id: 'bad-pattern',
            type: 'pattern',
            pageId: 'p1',
            pattern: 'hexagons',
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            rotation: 0,
            opacity: 1,
            spacing: 40,
            stroke: '#0b0a09',
            strokeWidth: 2
          },
          'bad-type': {
            id: 'bad-type',
            type: 'video',
            pageId: 'p1',
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            rotation: 0,
            opacity: 1
          },
          'bad-mismatch': {
            id: 'different-id',
            type: 'circle',
            pageId: 'p1',
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            rotation: 0,
            opacity: 1,
            fill: '#d25a36',
            stroke: '#0b0a09',
            strokeWidth: 4
          }
        }
      }

      const parsed = parseZineDocument(raw)
      expect(parsed.ok).toBe(true)
      if (!parsed.ok) return

      expect(parsed.droppedElementCount).toBe(6)
      expect(parsed.droppedDanglingIdCount).toBe(9)
      expect(Object.keys(parsed.document.elements).sort()).toEqual(['orphan-p2', 'valid-img'])
      expect(parsed.document.pageElementIds['front-cover']).toEqual(['valid-img'])
      expect(parsed.document.pageElementIds.p1).toEqual([])
      expect(parsed.document.pageElementIds.p2).toEqual(['orphan-p2'])
      expect('src' in parsed.document.elements['valid-img']!).toBe(false)

      for (const pageId of PAGE_IDS) {
        expect(Array.isArray(parsed.document.pageElementIds[pageId])).toBe(true)
      }
    })
  })

  describe('hydrateZineDocument', () => {
    it('resolves image assets, clears selection, drops missing image assets safely, and clones elements', () => {
      const state = createSampleState()
      const missingImage: ImageElement = {
        id: 'img-missing',
        assetId: 'asset-missing',
        type: 'image',
        pageId: 'p3',
        src: 'blob:old',
        naturalWidth: 500,
        naturalHeight: 500,
        x: 0,
        y: 0,
        width: 500,
        height: 500,
        rotation: 0,
        opacity: 1
      }
      state.elements[missingImage.id] = missingImage
      state.pageElementIds.p3.push(missingImage.id)

      const doc = serializeZineState(state)
      const hydrated = hydrateZineDocument(doc, (assetId) =>
        assetId === 'asset-photo-1' ? 'blob:https://fanzines.app/restored-1' : null
      )

      expect(hydrated.state.selectedElementId).toBeNull()
      expect(hydrated.state.selectedPageId).toBe('p1')
      expect(hydrated.state.previewGuides).toBe(false)
      expect(hydrated.state.exportGuides).toBe(true)
      expect(hydrated.state.exportSafeMargins).toBe(false)
      expect(hydrated.missingAssetIds).toEqual(['asset-missing'])
      expect(hydrated.restoredElementCount).toBe(6)
      expect(hydrated.state.elements['img-missing']).toBeUndefined()
      expect(hydrated.state.pageElementIds.p3).toEqual([])

      const restoredImage = hydrated.state.elements['img-1']
      expect(restoredImage?.type).toBe('image')
      if (restoredImage?.type === 'image') {
        expect(restoredImage.src).toBe('blob:https://fanzines.app/restored-1')
        expect(restoredImage.assetId).toBe('asset-photo-1')
      }

      // Mutating hydrated elements must not mutate the source document.
      const restoredText = hydrated.state.elements['txt-1']
      if (restoredText?.type === 'text') {
        restoredText.text = 'Mutated'
      }
      const sourceText = doc.elements['txt-1']
      expect(sourceText?.type === 'text' ? sourceText.text : '').toBe('Zine Title')
    })
  })

  describe('migrateRawZineDocument', () => {
    it('steps sequentially through future schema migrations', () => {
      const migrated = migrateRawZineDocument(
        { version: 1, title: 'v1' },
        3,
        {
          1: (doc) => ({ ...doc, version: 2, migratedFrom1: true }),
          2: (doc) => ({ ...doc, version: 3, migratedFrom2: true })
        }
      )

      expect(migrated).toEqual({
        version: 3,
        title: 'v1',
        migratedFrom1: true,
        migratedFrom2: true
      })
    })

    it('returns null when a migration step is missing or fails to advance version', () => {
      expect(migrateRawZineDocument({ version: 1 }, 2, {})).toBeNull()
      expect(migrateRawZineDocument({ version: 1 }, 2, {
        1: (doc) => ({ ...doc, version: 1 })
      })).toBeNull()
    })
  })
})
