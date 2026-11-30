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
  deleteAsset,
  gcUnreferencedAssets,
  getAssets,
  isStorageAvailable,
  loadDraft,
  saveAsset,
  saveDraft,
  type StorageErrorCode
} from '~/utils/zineStorage.client'

export type PersistenceStatus = 'idle' | 'saving' | 'saved' | 'error' | 'unavailable'

type BroadcastPayload =
  | { type: 'draft-saved', tabId: string, updatedAt: string }
  | { type: 'draft-reset', tabId: string, updatedAt: string }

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

let hasHydratedOnce = false
let isApplyingHydratedState = false
let userMutationCount = 0
let lastSavedFingerprint: string | null = null
let debounceTimerId: number | null = null
let hasPendingSave = false
let hasExternalUpdate = false
let saveGeneration = 0
let broadcastChannel: BroadcastChannel | null = null
let stopStateWatch: WatchStopHandle | null = null
let activeListenersCleanup: (() => void) | null = null
let activeErrorCode: StorageErrorCode | null = null
let activeErrorToastId: string | number | undefined
let activeConflictToastId: string | number | undefined
let hasShownUnavailableToast = false
const failedAssetIds = new Set<string>()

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

  async function persistCurrentDraft() {
    clearDebounceTimer()
    hasPendingSave = false

    if (persistenceStatus.value === 'unavailable' || hasExternalUpdate) return

    const doc = serializeZineState(state.value)
    const fingerprint = getDocumentFingerprint(doc)

    if (fingerprint === lastSavedFingerprint) {
      if (persistenceStatus.value === 'saving') {
        persistenceStatus.value = 'saved'
      }
      return
    }

    const generation = ++saveGeneration
    const result = await saveDraft(doc)

    if (generation !== saveGeneration) return

    if (result.ok) {
      lastSavedFingerprint = fingerprint
      const hasFailedReferencedAsset = getReferencedAssetIds(doc).some((assetId) => failedAssetIds.has(assetId))
      if (hasFailedReferencedAsset) {
        persistenceStatus.value = 'error'
      } else {
        persistenceStatus.value = 'saved'
        dismissErrorToast()
      }
      postSyncMessage({ type: 'draft-saved', tabId, updatedAt: doc.updatedAt })
    } else {
      reportStorageFailure(result.code)
    }
  }

  function flushPendingSave() {
    if (!hasPendingSave && debounceTimerId === null) return
    void persistCurrentDraft()
  }

  function scheduleSave() {
    if (isApplyingHydratedState) return

    const doc = serializeZineState(state.value)
    const fingerprint = getDocumentFingerprint(doc)

    if (fingerprint === lastSavedFingerprint) {
      clearDebounceTimer()
      hasPendingSave = false
      if (persistenceStatus.value === 'saving') {
        persistenceStatus.value = 'saved'
      }
      return
    }

    userMutationCount += 1

    // If another tab updated the draft, an intentional edit here takes ownership.
    if (hasExternalUpdate) {
      hasExternalUpdate = false
      dismissConflictToast()
    }

    if (persistenceStatus.value === 'unavailable') return

    hasPendingSave = true
    persistenceStatus.value = 'saving'
    clearDebounceTimer()
    debounceTimerId = window.setTimeout(() => {
      debounceTimerId = null
      void persistCurrentDraft()
    }, SAVE_DEBOUNCE_MS)
  }

  async function hydrateFromStorage(options: { force?: boolean, showRestoredToast?: boolean } = {}) {
    const { force = false, showRestoredToast = true } = options

    if (!force && hasHydratedOnce) return

    if (!isStorageAvailable()) {
      hasHydratedOnce = true
      reportStorageFailure('unavailable')
      return
    }

    const mutationsBeforeLoad = userMutationCount
    const draftResult = await loadDraft()

    if (!draftResult.ok) {
      hasHydratedOnce = true
      reportStorageFailure(draftResult.code)
      return
    }

    if (!force && userMutationCount !== mutationsBeforeLoad) {
      hasHydratedOnce = true
      return
    }

    if (draftResult.value === null) {
      hasHydratedOnce = true

      if (force) {
        const cleanState = createCleanInitialState()
        const cleanFingerprint = getDocumentFingerprint(serializeZineState(cleanState))
        isApplyingHydratedState = true
        try {
          hydrateZineState(cleanState)
          forgetLayouts()
          lastSavedFingerprint = cleanFingerprint
          clearDebounceTimer()
          hasPendingSave = false
          hasExternalUpdate = false
          wasDraftRestored.value = false
          persistenceStatus.value = 'idle'
        } finally {
          isApplyingHydratedState = false
        }
      } else if (lastSavedFingerprint === null) {
        lastSavedFingerprint = getDocumentFingerprint(serializeZineState(state.value))
      }

      return
    }

    const parsed = parseZineDocument(draftResult.value)
    if (!parsed.ok) {
      hasHydratedOnce = true
      lastSavedFingerprint = getDocumentFingerprint(serializeZineState(state.value))
      return
    }

    const referencedAssetIds = getReferencedAssetIds(parsed.document)
    const assetsResult = await getAssets(referencedAssetIds)

    if (!assetsResult.ok) {
      hasHydratedOnce = true
      reportStorageFailure(assetsResult.code)
      return
    }

    if (!force && userMutationCount !== mutationsBeforeLoad) {
      hasHydratedOnce = true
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

    isApplyingHydratedState = true
    try {
      hydrateZineState(hydrated.state)
      if (force) forgetLayouts()
      lastSavedFingerprint = hydratedFingerprint
      clearDebounceTimer()
      hasPendingSave = false
      hasExternalUpdate = false
      failedAssetIds.clear()
      persistenceStatus.value = 'saved'
      dismissErrorToast()
    } finally {
      isApplyingHydratedState = false
      hasHydratedOnce = true
    }

    void gcUnreferencedAssets(referencedAssetIds)

    if (hydrated.restoredElementCount > 0) {
      wasDraftRestored.value = true

      if (showRestoredToast) {
        toast.add({
          title: t('editor.persistence.restoredTitle'),
          description: hydrated.missingAssetIds.length > 0
            ? t('editor.persistence.restoredMissingImagesDescription')
            : t('editor.persistence.restoredDescription')
        })
      }
    } else {
      wasDraftRestored.value = false
    }
  }

  async function reloadDraftFromStorage() {
    dismissConflictToast()
    await hydrateFromStorage({ force: true, showRestoredToast: false })
  }

  function showOtherTabConflictToast(kind: 'saved' | 'reset') {
    dismissConflictToast()
    activeConflictToastId = toast.add({
      color: 'warning',
      title: kind === 'reset'
        ? t('editor.persistence.otherTabResetTitle')
        : t('editor.persistence.otherTabUpdatedTitle'),
      description: kind === 'reset'
        ? t('editor.persistence.otherTabResetDescription')
        : t('editor.persistence.otherTabUpdatedDescription'),
      actions: [{
        label: t('editor.persistence.reloadDraft'),
        icon: 'i-lucide-refresh-cw',
        color: 'neutral',
        variant: 'outline',
        onClick: () => { void reloadDraftFromStorage() }
      }]
    }).id
  }

  function handleBroadcastMessage(event: MessageEvent<BroadcastPayload>) {
    const payload = event.data
    if (!payload || typeof payload !== 'object' || payload.tabId === tabId) return

    if (payload.type === 'draft-saved' || payload.type === 'draft-reset') {
      // Stop any pending debounced write so this stale tab does not silently clobber the newer one.
      clearDebounceTimer()
      hasPendingSave = false
      hasExternalUpdate = true
      if (persistenceStatus.value === 'saving') {
        persistenceStatus.value = 'saved'
      }
      showOtherTabConflictToast(payload.type === 'draft-reset' ? 'reset' : 'saved')
    }
  }

  function handleVisibilityChange() {
    if (document.visibilityState === 'hidden') {
      flushPendingSave()
    }
  }

  function handlePageHide() {
    flushPendingSave()
  }

  function registerStoreHooks() {
    setZineStorePersistenceHooks({
      onAssetAdded: async (assetId, blob) => {
        if (persistenceStatus.value === 'unavailable') return
        const result = await saveAsset(assetId, blob)
        if (result.ok) {
          failedAssetIds.delete(assetId)
        } else {
          failedAssetIds.add(assetId)
          reportStorageFailure(result.code)
        }
      },
      onAssetRemoved: async (assetId) => {
        failedAssetIds.delete(assetId)
        if (persistenceStatus.value === 'unavailable') return
        await deleteAsset(assetId)
      },
      onReset: async () => {
        const generation = ++saveGeneration
        clearDebounceTimer()
        hasPendingSave = false
        hasExternalUpdate = false
        failedAssetIds.clear()
        wasDraftRestored.value = false
        dismissConflictToast()
        lastSavedFingerprint = getDocumentFingerprint(serializeZineState(state.value))

        if (persistenceStatus.value === 'unavailable') return

        persistenceStatus.value = 'idle'
        const result = await clearAllDraftData()
        if (generation !== saveGeneration) return

        if (result.ok) {
          dismissErrorToast()
          postSyncMessage({ type: 'draft-reset', tabId, updatedAt: new Date().toISOString() })
        } else {
          reportStorageFailure(result.code)
        }
      }
    })
  }

  function startPersistence() {
    if (!import.meta.client) return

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
      window.removeEventListener('pagehide', handlePageHide)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      if (broadcastChannel) {
        broadcastChannel.removeEventListener('message', handleBroadcastMessage)
        broadcastChannel.close()
        broadcastChannel = null
      }
    }

    void hydrateFromStorage()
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
    wasDraftRestored,
    startPersistence,
    stopPersistence,
    flushPendingSave,
    reloadDraftFromStorage
  }
}
