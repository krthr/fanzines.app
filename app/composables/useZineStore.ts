import { computed } from 'vue'
import {
  FONT_OPTIONS,
  PAGE_IDS,
  TEXT_COLOR_OPTIONS,
  type ImageBatchInsertResult,
  type ImageBatchSkippedFile,
  type ImageElement,
  type PageId,
  type ShapeKind,
  type TextElement,
  type ZineElement,
  type ZineElementDraft,
  type ZineState
} from '~/types/zine'
import { clearCachedHtmlImages, forgetCachedHtmlImage } from '~/utils/zineImageCache'
import { PAGE_H, PAGE_W } from '~/utils/zineLayout'
import { createShapeDraft } from '~/utils/zineShapes'
import { clearAllDraftData, saveAsset, type StoredAssetRecord } from '~/utils/zineStorage.client'

export type ZineStorePersistenceHooks = {
  onAssetStaged?: (assetId: string, record: StoredAssetRecord) => void
  onAssetUnreferenced?: (assetId: string) => void
  onReset?: () => Promise<void> | void
}

let persistenceHooks: ZineStorePersistenceHooks | null = null

export function setZineStorePersistenceHooks(hooks: ZineStorePersistenceHooks | null) {
  persistenceHooks = hooks
}

const MAX_WARN_SIZE = 8 * 1024 * 1024
const MAX_IMAGE_LONG_EDGE = 2400

function createId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID()
  }

  return `zine-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function createInitialPageElementIds(): Record<PageId, string[]> {
  return PAGE_IDS.reduce((acc, pageId) => {
    acc[pageId] = []
    return acc
  }, {} as Record<PageId, string[]>)
}

function createInitialZineState(): ZineState {
  return {
    selectedPageId: 'front-cover',
    selectedElementId: null,
    elements: {},
    pageElementIds: createInitialPageElementIds(),
    previewGuides: true,
    exportGuides: true,
    exportSafeMargins: true
  }
}

function revokeIfObjectUrl(element?: ZineElement) {
  if (import.meta.client && element?.type === 'image' && element.src.startsWith('blob:')) {
    URL.revokeObjectURL(element.src)
  }
}

function loadImageFromObjectUrl(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()

    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('The image could not be loaded.'))
    image.src = src
  })
}

function createCanvasBlob(canvas: HTMLCanvasElement, mimeType: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob)
      } else {
        reject(new Error('The image could not be downsampled.'))
      }
    }, mimeType, quality)
  })
}

async function createDownsampledImage(image: HTMLImageElement, file: File) {
  const longEdge = Math.max(image.naturalWidth, image.naturalHeight)
  if (longEdge <= MAX_IMAGE_LONG_EDGE) return null

  const scale = MAX_IMAGE_LONG_EDGE / longEdge
  const width = Math.max(1, Math.round(image.naturalWidth * scale))
  const height = Math.max(1, Math.round(image.naturalHeight * scale))
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d')

  if (!context) return null

  canvas.width = width
  canvas.height = height
  context.drawImage(image, 0, 0, width, height)

  const mimeType = file.type === 'image/png' ? 'image/png' : 'image/jpeg'
  const blob = await createCanvasBlob(canvas, mimeType, mimeType === 'image/jpeg' ? 0.9 : undefined)

  return {
    blob,
    src: URL.createObjectURL(blob)
  }
}

async function prepareImageFile(file: File) {
  const originalSrc = URL.createObjectURL(file)

  try {
    const originalImage = await loadImageFromObjectUrl(originalSrc)
    const downsampled = await createDownsampledImage(originalImage, file)

    if (!downsampled) {
      return {
        blob: file,
        src: originalSrc,
        image: originalImage
      }
    }

    URL.revokeObjectURL(originalSrc)

    try {
      return {
        blob: downsampled.blob,
        src: downsampled.src,
        image: await loadImageFromObjectUrl(downsampled.src)
      }
    } catch {
      URL.revokeObjectURL(downsampled.src)
      throw new Error('The downsampled image could not be loaded.')
    }
  } catch (error) {
    URL.revokeObjectURL(originalSrc)
    throw error
  }
}

function createSkippedFile(file: File, reason: ImageBatchSkippedFile['reason']): ImageBatchSkippedFile {
  return {
    fileName: file.name,
    reason
  }
}

function isEmptyTextElement(element: ZineElement | undefined): element is TextElement {
  return element?.type === 'text' && element.text.trim().length === 0
}

export function useZineStore() {
  const state = useState<ZineState>('mini-zine-a4-state', createInitialZineState)

  const selectedElement = computed(() => {
    const id = state.value.selectedElementId
    return id ? state.value.elements[id] ?? null : null
  })

  const currentPageElements = computed(() => {
    const ids = state.value.pageElementIds[state.value.selectedPageId] ?? []
    return ids.map((id) => state.value.elements[id]).filter((element): element is ZineElement => Boolean(element))
  })

  const elementCount = computed(() => Object.keys(state.value.elements).length)

  function deleteSelectedEmptyTextElement() {
    const selectedId = state.value.selectedElementId
    const element = selectedId ? state.value.elements[selectedId] : undefined

    if (selectedId && isEmptyTextElement(element)) {
      deleteElement(selectedId)
    }
  }

  function selectPage(pageId: PageId) {
    deleteSelectedEmptyTextElement()
    state.value.selectedPageId = pageId
    state.value.selectedElementId = null
  }

  function selectElement(id: string | null) {
    if (id !== state.value.selectedElementId) {
      deleteSelectedEmptyTextElement()
    }

    state.value.selectedElementId = id
  }

  function insertElement(element: ZineElement) {
    deleteSelectedEmptyTextElement()
    state.value.elements[element.id] = element
    state.value.pageElementIds[element.pageId].push(element.id)
    state.value.selectedElementId = element.id
  }

  function isAssetReferenced(assetId: string): boolean {
    return Object.values(state.value.elements).some(
      (element) => element.type === 'image' && element.assetId === assetId
    )
  }

  function isImageSrcReferenced(src: string): boolean {
    return Object.values(state.value.elements).some(
      (element) => element.type === 'image' && element.src === src
    )
  }

  function revokeAllObjectUrls() {
    const revoked = new Set<string>()
    for (const element of Object.values(state.value.elements)) {
      if (element.type === 'image' && !revoked.has(element.src)) {
        revoked.add(element.src)
        revokeIfObjectUrl(element)
      }
    }
  }

  async function addImageElement(file: File, pageId: PageId = state.value.selectedPageId): Promise<boolean> {
    if (!import.meta.client) {
      return false
    }

    if (!file.type.startsWith('image/')) {
      return false
    }

    try {
      const { blob, src, image } = await prepareImageFile(file)
      let assetRecord: StoredAssetRecord | null = null
      try {
        assetRecord = { bytes: await blob.arrayBuffer(), type: blob.type }
      } catch {
        // Keep in-memory editing functional even if raw bytes cannot be read for storage.
      }

      const margin = PAGE_W * 0.1
      const maxW = PAGE_W - margin * 2
      const maxH = PAGE_H - margin * 2
      const scale = Math.min(maxW / image.naturalWidth, maxH / image.naturalHeight, 1)
      const width = image.naturalWidth * scale
      const height = image.naturalHeight * scale
      const id = createId()

      const element: ImageElement = {
        id,
        assetId: id,
        type: 'image',
        pageId,
        src,
        fileName: file.name,
        naturalWidth: image.naturalWidth,
        naturalHeight: image.naturalHeight,
        x: (PAGE_W - width) / 2,
        y: (PAGE_H - height) / 2,
        width,
        height,
        rotation: 0,
        opacity: 1
      }

      if (assetRecord) {
        if (persistenceHooks?.onAssetStaged) {
          persistenceHooks.onAssetStaged(element.assetId, assetRecord)
        } else {
          void saveAsset(element.assetId, blob)
        }
      }

      insertElement(element)

      return true
    } catch {
      return false
    }
  }

  async function addImageElements(files: File[], startPageId?: PageId): Promise<ImageBatchInsertResult> {
    const result: ImageBatchInsertResult = {
      importedCount: 0,
      skippedFiles: [],
      largeFileCount: 0,
      overflowCount: 0
    }

    const effectiveStartPageId = startPageId && PAGE_IDS.includes(startPageId) ? startPageId : state.value.selectedPageId
    const startIndex = PAGE_IDS.indexOf(effectiveStartPageId)
    const targetPageIds = PAGE_IDS.slice(Math.max(startIndex, 0))
    let targetPageIndex = 0
    let lastInsertedPageId: PageId | null = null

    for (const file of files) {
      const pageId = targetPageIds[targetPageIndex]

      if (!pageId) {
        result.overflowCount += 1
        result.skippedFiles.push(createSkippedFile(file, 'no-page'))
        continue
      }

      const inserted = await addImageElement(file, pageId)

      if (!inserted) {
        const reason: ImageBatchSkippedFile['reason'] = !import.meta.client
          ? 'browser-only'
          : file.type.startsWith('image/')
            ? 'load-error'
            : 'not-image'

        result.skippedFiles.push(createSkippedFile(file, reason))
        continue
      }

      result.importedCount += 1
      targetPageIndex += 1
      lastInsertedPageId = pageId

      if (file.size > MAX_WARN_SIZE) {
        result.largeFileCount += 1
      }
    }

    if (lastInsertedPageId) {
      state.value.selectedPageId = lastInsertedPageId
    }

    return result
  }

  // The caller passes the placeholder text, in the language of the editor.
  function addTextElement(text: string) {
    const element: TextElement = {
      id: createId(),
      type: 'text',
      pageId: state.value.selectedPageId,
      text,
      x: PAGE_W * 0.15,
      y: PAGE_H * 0.16,
      width: PAGE_W * 0.7,
      height: 180,
      rotation: 0,
      opacity: 1,
      fontFamily: FONT_OPTIONS[0],
      fontSize: 64,
      fontStyle: 'normal',
      fill: TEXT_COLOR_OPTIONS[0],
      align: 'left',
      lineHeight: 1.2
    }

    insertElement(element)
    return element.id
  }

  function addShapeElement(kind: ShapeKind) {
    const element = {
      ...createShapeDraft(kind),
      id: createId(),
      pageId: state.value.selectedPageId
    } as ZineElement

    insertElement(element)
    return element.id
  }

  // Appends the drafts on top of what the page already has, in order, and opens that
  // page with nothing selected. Returns the new ids, so the caller can take them back.
  function addElementDrafts(pageId: PageId, drafts: ZineElementDraft[]) {
    deleteSelectedEmptyTextElement()

    const ids = drafts.map((draft) => {
      const element = { ...draft, id: createId(), pageId } as ZineElement
      state.value.elements[element.id] = element
      state.value.pageElementIds[pageId].push(element.id)
      return element.id
    })

    state.value.selectedPageId = pageId
    state.value.selectedElementId = null

    return ids
  }

  function updateElement(id: string, patch: Partial<ZineElement>) {
    const current = state.value.elements[id]
    if (!current) return

    state.value.elements[id] = {
      ...current,
      ...patch
    } as ZineElement
  }

  function deleteElement(id: string) {
    const current = state.value.elements[id]
    if (!current) return

    delete state.value.elements[id]
    state.value.pageElementIds[current.pageId] = state.value.pageElementIds[current.pageId].filter((item) => item !== id)

    if (state.value.selectedElementId === id) {
      state.value.selectedElementId = null
    }

    if (current.type === 'image') {
      // Only evict and revoke once the last element referencing this URL is gone.
      if (!isImageSrcReferenced(current.src)) {
        forgetCachedHtmlImage(current.src)
        revokeIfObjectUrl(current)
      }

      if (!isAssetReferenced(current.assetId)) {
        persistenceHooks?.onAssetUnreferenced?.(current.assetId)
      }
    }
  }

  function deleteElements(ids: string[]) {
    ids.forEach(deleteElement)
  }

  function moveElementForward(id: string) {
    const element = state.value.elements[id]
    if (!element) return

    const ids = state.value.pageElementIds[element.pageId]
    const index = ids.indexOf(id)
    if (index === -1 || index === ids.length - 1) return

    ids.splice(index, 1)
    ids.splice(index + 1, 0, id)
  }

  function moveElementBackward(id: string) {
    const element = state.value.elements[id]
    if (!element) return

    const ids = state.value.pageElementIds[element.pageId]
    const index = ids.indexOf(id)
    if (index <= 0) return

    ids.splice(index, 1)
    ids.splice(index - 1, 0, id)
  }

  function hydrateZineState(nextState: ZineState) {
    revokeAllObjectUrls()
    clearCachedHtmlImages()
    state.value = nextState
  }

  function resetZine() {
    revokeAllObjectUrls()
    clearCachedHtmlImages()
    state.value = createInitialZineState()

    if (import.meta.client) {
      try {
        if (persistenceHooks?.onReset) {
          void Promise.resolve(persistenceHooks.onReset()).catch(() => {})
        } else {
          void clearAllDraftData()
        }
      } catch {
        // Ignore storage cleanup failures.
      }
    }
  }

  return {
    state,
    selectedElement,
    currentPageElements,
    elementCount,
    selectPage,
    selectElement,
    addImageElement,
    addImageElements,
    addTextElement,
    addShapeElement,
    addElementDrafts,
    updateElement,
    deleteElement,
    deleteElements,
    moveElementForward,
    moveElementBackward,
    hydrateZineState,
    resetZine
  }
}
