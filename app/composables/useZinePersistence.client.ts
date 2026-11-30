import { ref, watch, type WatchStopHandle } from 'vue'
import { useZineStore, setZineStorePersistenceHooks } from '~/composables/useZineStore'
import { usePageLayouts } from '~/composables/usePageLayouts.client'
import {
  createEmptyPageElementIds,
  getDocumentFingerprint,
  getReferencedAssetIds,
  hydrateZineDocument,
  parseZineDocument,
  serializeZineState
} from '~/utils/zineDocument'
import {
  clearAllDraftData,
  commitDraft,
  flushDraftOnUnload,
  getAssets,
  isStorageAvailable,
  loadDraftRevision,
  loadDraftWithRevision,
  type StorageErrorCode,
  type StoredAssetRecord
} from '~/utils/zineStorage.client'

export type PersistenceStatus = 'idle' | 'saving' | 'saved' | 'conflict' | 'error' | 'unavailable'

type BroadcastPayload =
  | { type: 'draft-saved', tabId: string, revision: number, updatedAt: string }
  | { type: 'draft-reset', tabId: string, revision: number, updatedAt: string }

const SAVE_DEBOUNCE_MS = 400
const SYNC_CHANNEL_NAME = 'fanzines-draft-sync'

function createTabId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID()
  }

  return `tab-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

const tabId = createTabId()
const persistenceStatus = ref<PersistenceStatus>('idle')
const wasDraftRestored = ref(false)
const isHydratingInitial = ref(true)

let hasHydratedOnce = false
let isReadyToPersist = false
let isIncompatibleFormat = false
let isApplyingHydratedState = false
let userMutationCount = 0
let knownRevision = 0
let lastSavedFingerprint: string | null = null
let inFlightFingerprint: string | null = null
let isWriting = false
let needsFollowUpWrite = false
let needsForceOverwrite = false
let debounceTimerId: number | null = null
let hasPendingSave = false
let hasConflict = false
let conflictKind: 'saved' | 'reset' = 'saved'
let saveGeneration = 0
let broadcastChannel: BroadcastChannel | null = null
let stopStateWatch: WatchStopHandle | null = null
let activeListenersCleanup: (() => void) | null = null
let activeErrorCode: StorageErrorCode | 'incompatible' | null = null
let activeErrorToastId: string | number | undefined
let activeConflictToastId: string | number | undefined
let hasShownUnavailableToast = false
const pendingAssets = new Map<string, StoredAssetRecord>()

function clearDebounceTimer() {
  if (debounceTimerId !== null) {
    window.clearTimeout(debounceTimerId)
    debounceTimerId = null
  }
}

function postSyncMessage(message: BroadcastPayload) {
  try {
    broadcastChannel?.postMessage(message)
  } catch {
    // Ignore closed or restricted BroadcastChannel instances.
  }
}

function createCleanInitialState() {
  return {
    selectedPageId: 'front-cover' as const,
    selectedElementId: null,
    elements: {},
    pageElementIds: createEmptyPageElementIds(),
    previewGuides: true,
    exportGuides: true,
    exportSafeMargins: true
  }
}

export function useZinePersistence() {
  const { state, hydrateZineState } = useZineStore()
  const { forgetLayouts } = usePageLayouts()
  const toast = useToast()
  const { t } = useI18n()

  function dismissConflictToast() {
    if (activeConflictToastId !== undefined) {
      toast.remove(activeConflictToastId)
      activeConflictToastId = undefined
    }
  }

  function dismissErrorToast() {
    if (activeErrorToastId !== undefined) {
      toast.remove(activeErrorToastId)
      activeErrorToastId = undefined
    }
    activeErrorCode = null
  }

  function reportIncompatibleVersion() {
    isIncompatibleFormat = true
    isReadyToPersist = false
    persistenceStatus.value = 'error'

    if (activeErrorCode === 'incompatible') return
    dismissErrorToast()
    activeErrorCode = 'incompatible'

    activeErrorToastId = toast.add({
      color: 'warning',
      title: t('editor.persistence.incompatibleTitle'),
      description: t('editor.persistence.incompatibleDescription')
    }).id
  }

  function reportStorageFailure(code: StorageErrorCode) {
    if (code === 'unavailable') {
      persistenceStatus.value = 'unavailable'
      if (hasShownUnavailableToast) return
      hasShownUnavailableToast = true

      activeErrorCode = code
      activeErrorToastId = toast.add({
        color: 'warning',
        title: t('editor.persistence.unavailableTitle'),
        description: t('editor.persistence.unavailableDescription')
      }).id
      return
    }

    persistenceStatus.value = 'error'

    // Avoid spamming duplicate toasts on rapid edits for the same failure mode.
    if (activeErrorCode === code) return
    dismissErrorToast()
    activeErrorCode = code

    if (code === 'quota') {
      activeErrorToastId = toast.add({
        color: 'error',
        title: t('editor.persistence.quotaTitle'),
        description: t('editor.persistence.quotaDescription')
      }).id
      return
    }

    activeErrorToastId = toast.add({
      color: 'error',
      title: t('editor.persistence.saveFailedTitle'),
      description: t('editor.persistence.saveFailedDescription')
    }).id
  }

  function showConflictToast(kind: 'saved' | 'reset') {
    dismissConflictToast()
    activeConflictToastId = toast.add({
      color: 'warning',
      title: kind === 'reset'
        ? t('editor.persistence.otherTabResetTitle')
        : t('editor.persistence.otherTabUpdatedTitle'),
      description: kind === 'reset'
        ? t('editor.persistence.otherTabResetDescription')
        : t('editor.persistence.otherTabUpdatedDescription'),
      actions: [
        {
          label: t('editor.persistence.reloadDraft'),
          icon: 'i-lucide-refresh-cw',
          color: 'neutral',
          variant: 'outline',
          onClick: () => { void reloadDraftFromStorage() }
        },
        {
          label: t('editor.persistence.keepLocalDraft'),
          color: 'neutral',
          variant: 'outline',
          onClick: () => { void keepLocalDraftOverConflict() }
        }
      ]
    }).id
  }

  function enterConflictState(kind: 'saved' | 'reset') {
    clearDebounceTimer()
    hasPendingSave = false
    needsFollowUpWrite = false
    hasConflict = true
    conflictKind = kind
    persistenceStatus.value = 'conflict'
    showConflictToast(kind)
  }

  function showRestoredToastIfNeeded(restoredElementCount: number, missingAssetCount: number, showSuccessToast: boolean) {
    if (missingAssetCount > 0) {
      toast.add({
        color: 'warning',
        title: t('editor.persistence.restoredTitle'),
        description: restoredElementCount > 0
          ? t('editor.persistence.restoredMissingImagesDescription')
          : t('editor.persistence.restoredOnlyMissingImagesDescription')
      })
      return
    }

    if (showSuccessToast && restoredElementCount > 0) {
      toast.add({
        title: t('editor.persistence.restoredTitle'),
        description: t('editor.persistence.restoredDescription')
      })
    }
  }

  async function persistCurrentDraft(options: { forceOverwrite?: boolean, immediate?: boolean } = {}) {
    const { forceOverwrite = false, immediate = false } = options

    clearDebounceTimer()
    hasPendingSave = false

    if (!isReadyToPersist || isIncompatibleFormat || persistenceStatus.value === 'unavailable') return
    if (hasConflict && !forceOverwrite) return

    if (isWriting) {
      needsFollowUpWrite = true
      if (forceOverwrite) needsForceOverwrite = true
      return
    }

    const doc = serializeZineState(state.value)
    const fingerprint = getDocumentFingerprint(doc)

    if (!forceOverwrite && fingerprint === lastSavedFingerprint) {
      if (persistenceStatus.value === 'saving') {
        persistenceStatus.value = 'saved'
      }
      return
    }

    const referencedIds = getReferencedAssetIds(doc)
    const assetsToCommit = new Map<string, StoredAssetRecord>()
    for (const assetId of referencedIds) {
      const staged = pendingAssets.get(assetId)
      if (staged) assetsToCommit.set(assetId, staged)
    }

    isWriting = true
    inFlightFingerprint = fingerprint
    needsFollowUpWrite = false
    persistenceStatus.value = 'saving'

    const generation = ++saveGeneration
    const result = await commitDraft({
      document: doc,
      expectedRevision: forceOverwrite ? null : knownRevision,
      pendingAssets: assetsToCommit,
      gcUnreferenced: true
    })

    if (generation !== saveGeneration) {
      isWriting = false
      inFlightFingerprint = null
      needsFollowUpWrite = false
      return
    }

    isWriting = false
    inFlightFingerprint = null

    if (result.ok) {
      knownRevision = result.value.revision
      lastSavedFingerprint = fingerprint
      for (const assetId of assetsToCommit.keys()) {
        pendingAssets.delete(assetId)
      }
      dismissErrorToast()
      postSyncMessage({
        type: 'draft-saved',
        tabId,
        revision: knownRevision,
        updatedAt: doc.updatedAt
      })

      // Re-check live state so edits (or reverts) made while this write was in flight are never lost.
      const latestFingerprint = getDocumentFingerprint(serializeZineState(state.value))
      if (latestFingerprint !== lastSavedFingerprint || needsFollowUpWrite || needsForceOverwrite || hasPendingSave) {
        const shouldForce = needsForceOverwrite
        needsFollowUpWrite = false
        needsForceOverwrite = false
        persistenceStatus.value = 'saving'
        if (immediate || shouldForce || debounceTimerId === null) {
          void persistCurrentDraft({ immediate, forceOverwrite: shouldForce })
        }
      } else {
        persistenceStatus.value = 'saved'
      }
      return
    }

    needsFollowUpWrite = false

    if (result.code === 'conflict') {
      enterConflictState('saved')
      return
    }

    reportStorageFailure(result.code)
  }

  function flushPendingSave(options: { unload?: boolean } = {}) {
    if (!hasPendingSave && debounceTimerId === null && !needsFollowUpWrite) return
    if (!isReadyToPersist || isIncompatibleFormat || hasConflict || persistenceStatus.value === 'unavailable') return

    if (options.unload) {
      clearDebounceTimer()
      hasPendingSave = false
      needsFollowUpWrite = false

      const doc = serializeZineState(state.value)
      const fingerprint = getDocumentFingerprint(doc)
      if (fingerprint === lastSavedFingerprint) return

      const referencedIds = getReferencedAssetIds(doc)
      const assetsToCommit = new Map<string, StoredAssetRecord>()
      for (const assetId of referencedIds) {
        const staged = pendingAssets.get(assetId)
        if (staged) assetsToCommit.set(assetId, staged)
      }

      const nextRevision = knownRevision + 1
      const generation = ++saveGeneration
      void flushDraftOnUnload({
        document: doc,
        nextRevision,
        pendingAssets: assetsToCommit
      }).then((result) => {
        if (generation !== saveGeneration || !result.ok) return
        knownRevision = result.value.revision
        lastSavedFingerprint = fingerprint
        for (const assetId of assetsToCommit.keys()) {
          pendingAssets.delete(assetId)
        }
        persistenceStatus.value = 'saved'
        postSyncMessage({
          type: 'draft-saved',
          tabId,
          revision: knownRevision,
          updatedAt: doc.updatedAt
        })
      })
      return
    }

    void persistCurrentDraft({ immediate: true })
  }

  function scheduleSave() {
    if (isApplyingHydratedState) return

    userMutationCount += 1

    if (!isReadyToPersist || isIncompatibleFormat || persistenceStatus.value === 'unavailable') return

    // Keep conflict state visible until the user explicitly chooses to reload or keep this version.
    if (hasConflict) {
      persistenceStatus.value = 'conflict'
      if (activeConflictToastId === undefined) {
        showConflictToast(conflictKind)
      }
      return
    }

    const doc = serializeZineState(state.value)
    const fingerprint = getDocumentFingerprint(doc)
    const targetFingerprint = inFlightFingerprint ?? lastSavedFingerprint

    if (fingerprint === targetFingerprint) {
      clearDebounceTimer()
      hasPendingSave = false
      needsFollowUpWrite = false
      if (!isWriting && persistenceStatus.value === 'saving') {
        persistenceStatus.value = lastSavedFingerprint !== null ? 'saved' : 'idle'
      }
      return
    }

    hasPendingSave = true
    persistenceStatus.value = 'saving'

    if (isWriting) {
      needsFollowUpWrite = true
      return
    }

    clearDebounceTimer()
    debounceTimerId = window.setTimeout(() => {
      debounceTimerId = null
      void persistCurrentDraft()
    }, SAVE_DEBOUNCE_MS)
  }

  async function hydrateFromStorage(options: { force?: boolean, showRestoredToast?: boolean } = {}) {
    const { force = false, showRestoredToast = true } = options

    if (!force && hasHydratedOnce) {
      isHydratingInitial.value = false
      return
    }

    if (!isStorageAvailable()) {
      hasHydratedOnce = true
      isReadyToPersist = false
      isHydratingInitial.value = false
      reportStorageFailure('unavailable')
      return
    }

    const mutationsBeforeLoad = userMutationCount
    const loaded = await loadDraftWithRevision()

    if (!loaded.ok) {
      hasHydratedOnce = true
      isReadyToPersist = false
      isHydratingInitial.value = false
      reportStorageFailure(loaded.code)
      return
    }

    // If the user edited during an async forced reload, keep their fresh edits and the conflict banner.
    if (force && userMutationCount !== mutationsBeforeLoad) {
      if (hasConflict) showConflictToast(conflictKind)
      return
    }

    if (loaded.value.document === null) {
      knownRevision = loaded.value.revision

      if (force) {
        ++saveGeneration
        const cleanState = createCleanInitialState()
        const cleanFingerprint = getDocumentFingerprint(serializeZineState(cleanState))
        isApplyingHydratedState = true
        try {
          hydrateZineState(cleanState)
          forgetLayouts()
          pendingAssets.clear()
          lastSavedFingerprint = cleanFingerprint
          clearDebounceTimer()
          hasPendingSave = false
          needsFollowUpWrite = false
          hasConflict = false
          isIncompatibleFormat = false
          isReadyToPersist = true
          wasDraftRestored.value = false
          persistenceStatus.value = 'idle'
          dismissConflictToast()
          dismissErrorToast()
        } finally {
          isApplyingHydratedState = false
        }
      } else {
        lastSavedFingerprint = getDocumentFingerprint(serializeZineState(state.value))
        isReadyToPersist = true
      }

      hasHydratedOnce = true
      isHydratingInitial.value = false
      return
    }

    const parsed = parseZineDocument(loaded.value.document)
    if (!parsed.ok) {
      knownRevision = loaded.value.revision
      hasHydratedOnce = true
      isHydratingInitial.value = false

      if (parsed.reason === 'unsupported-version') {
        reportIncompatibleVersion()
        return
      }

      lastSavedFingerprint = getDocumentFingerprint(serializeZineState(state.value))
      isReadyToPersist = true
      return
    }

    const referencedAssetIds = getReferencedAssetIds(parsed.document)
    const assetsResult = await getAssets(referencedAssetIds)

    if (!assetsResult.ok) {
      hasHydratedOnce = true
      isReadyToPersist = false
      isHydratingInitial.value = false
      reportStorageFailure(assetsResult.code)
      return
    }

    if (force && userMutationCount !== mutationsBeforeLoad) {
      if (hasConflict) showConflictToast(conflictKind)
      return
    }

    const assetUrls = new Map<string, string>()
    const usedUrls = new Set<string>()

    for (const [assetId, blob] of assetsResult.value.entries()) {
      assetUrls.set(assetId, URL.createObjectURL(blob))
    }

    const hydrated = hydrateZineDocument(parsed.document, (assetId) => {
      const url = assetUrls.get(assetId)
      if (url) usedUrls.add(url)
      return url
    })

    for (const url of assetUrls.values()) {
      if (!usedUrls.has(url)) {
        URL.revokeObjectURL(url)
      }
    }

    const hydratedFingerprint = getDocumentFingerprint(serializeZineState(hydrated.state))

    ++saveGeneration
    isApplyingHydratedState = true
    try {
      hydrateZineState(hydrated.state)
      if (force) forgetLayouts()
      knownRevision = loaded.value.revision
      lastSavedFingerprint = hydratedFingerprint
      pendingAssets.clear()
      clearDebounceTimer()
      hasPendingSave = false
      needsFollowUpWrite = false
      hasConflict = false
      isIncompatibleFormat = false
      isReadyToPersist = true
      persistenceStatus.value = 'saved'
      dismissConflictToast()
      dismissErrorToast()
    } finally {
      isApplyingHydratedState = false
      hasHydratedOnce = true
      isHydratingInitial.value = false
    }

    wasDraftRestored.value = hydrated.restoredElementCount > 0
    showRestoredToastIfNeeded(
      hydrated.restoredElementCount,
      hydrated.missingAssetIds.length,
      showRestoredToast
    )
  }

  async function reloadDraftFromStorage() {
    dismissConflictToast()
    await hydrateFromStorage({ force: true, showRestoredToast: false })
  }

  async function keepLocalDraftOverConflict() {
    dismissConflictToast()

    // Ensure every live image element has staged bytes in case the other tab cleared assets.
    const imageElements = Object.values(state.value.elements).filter(
      (element) => element.type === 'image' && !pendingAssets.has(element.assetId)
    )

    await Promise.all(imageElements.map(async (element) => {
      if (element.type !== 'image') return
      try {
        const response = await fetch(element.src)
        const blob = await response.blob()
        const bytes = await blob.arrayBuffer()
        pendingAssets.set(element.assetId, { bytes, type: blob.type })
      } catch {
        // If a live blob URL can't be re-read, commit still preserves existing IDB blobs.
      }
    }))

    hasConflict = false
    await persistCurrentDraft({ forceOverwrite: true, immediate: true })
  }

  async function checkRemoteRevisionOnRemount() {
    if (!isStorageAvailable() || isIncompatibleFormat) return

    const revisionResult = await loadDraftRevision()
    if (!revisionResult.ok) return

    if (revisionResult.value !== knownRevision) {
      enterConflictState('saved')
    }
  }

  function handleBroadcastMessage(event: MessageEvent<BroadcastPayload>) {
    const payload = event.data
    if (!payload || typeof payload !== 'object' || payload.tabId === tabId) return
    if (typeof payload.revision === 'number' && payload.revision <= knownRevision) return

    if (payload.type === 'draft-saved' || payload.type === 'draft-reset') {
      enterConflictState(payload.type === 'draft-reset' ? 'reset' : 'saved')
    }
  }

  function handleVisibilityChange() {
    if (document.visibilityState === 'hidden') {
      flushPendingSave({ unload: true })
    }
  }

  function handlePageHide() {
    flushPendingSave({ unload: true })
  }

  function registerStoreHooks() {
    setZineStorePersistenceHooks({
      onAssetStaged: (assetId, record) => {
        pendingAssets.set(assetId, record)
      },
      onAssetUnreferenced: (assetId) => {
        pendingAssets.delete(assetId)
      },
      onReset: async () => {
        const generation = ++saveGeneration
        clearDebounceTimer()
        hasPendingSave = false
        needsFollowUpWrite = false
        needsForceOverwrite = false
        isWriting = false
        inFlightFingerprint = null
        hasConflict = false
        isIncompatibleFormat = false
        wasDraftRestored.value = false
        pendingAssets.clear()
        dismissConflictToast()
        lastSavedFingerprint = getDocumentFingerprint(serializeZineState(state.value))

        if (!isStorageAvailable()) {
          isReadyToPersist = false
          persistenceStatus.value = 'unavailable'
          return
        }

        isReadyToPersist = true
        persistenceStatus.value = 'idle'

        const result = await clearAllDraftData()
        if (generation !== saveGeneration) return

        if (result.ok) {
          knownRevision = result.value.revision
          dismissErrorToast()
          postSyncMessage({
            type: 'draft-reset',
            tabId,
            revision: knownRevision,
            updatedAt: new Date().toISOString()
          })
        } else {
          reportStorageFailure(result.code)
        }
      }
    })
  }

  function startPersistence(): Promise<void> {
    if (!import.meta.client) return Promise.resolve()

    if (lastSavedFingerprint === null) {
      lastSavedFingerprint = getDocumentFingerprint(serializeZineState(state.value))
    }

    registerStoreHooks()

    stopStateWatch?.()
    stopStateWatch = watch(
      () => [
        state.value.selectedPageId,
        state.value.previewGuides,
        state.value.exportGuides,
        state.value.exportSafeMargins,
        state.value.pageElementIds,
        state.value.elements
      ],
      () => {
        scheduleSave()
      },
      { deep: true }
    )

    activeListenersCleanup?.()
    window.addEventListener('beforeunload', handlePageHide)
    window.addEventListener('pagehide', handlePageHide)
    document.addEventListener('visibilitychange', handleVisibilityChange)

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        broadcastChannel?.close()
        broadcastChannel = new BroadcastChannel(SYNC_CHANNEL_NAME)
        broadcastChannel.addEventListener('message', handleBroadcastMessage)
      } catch {
        broadcastChannel = null
      }
    }

    activeListenersCleanup = () => {
      window.removeEventListener('beforeunload', handlePageHide)
      window.removeEventListener('pagehide', handlePageHide)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      if (broadcastChannel) {
        broadcastChannel.removeEventListener('message', handleBroadcastMessage)
        broadcastChannel.close()
        broadcastChannel = null
      }
    }

    if (hasHydratedOnce) {
      isHydratingInitial.value = false
      return checkRemoteRevisionOnRemount()
    }

    isHydratingInitial.value = true
    return hydrateFromStorage()
  }

  function stopPersistence() {
    if (!import.meta.client) return

    flushPendingSave()
    clearDebounceTimer()
    stopStateWatch?.()
    stopStateWatch = null
    activeListenersCleanup?.()
    activeListenersCleanup = null
    setZineStorePersistenceHooks(null)
  }

  return {
    persistenceStatus,
    isHydratingInitial,
    wasDraftRestored,
    startPersistence,
    stopPersistence,
    flushPendingSave,
    reloadDraftFromStorage,
    keepLocalDraftOverConflict
  }
}
