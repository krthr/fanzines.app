import { ref, watch, type WatchStopHandle } from 'vue'
import { createInitialZineState, useZineStore, setZineStorePersistenceHooks } from '~/composables/useZineStore'
import { usePageLayouts } from '~/composables/usePageLayouts.client'
import {
  getDocumentFingerprint,
  getReferencedAssetIds,
  hydrateZineDocument,
  parseZineDocument,
  serializeZineState,
  type ZineDocument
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
let resetEpoch = 0
let knownRevision = 0
let lastSavedFingerprint: string | null = null
let inFlightFingerprint: string | null = null
let debounceTimerId: number | null = null
let hasPendingSave = false
let hasConflict = false
let conflictKind: 'saved' | 'reset' = 'saved'
let opQueue: Promise<void> = Promise.resolve()
let activeOpCount = 0
let broadcastChannel: BroadcastChannel | null = null
let stopStateWatch: WatchStopHandle | null = null
let activeListenersCleanup: (() => void) | null = null
let activeErrorCode: StorageErrorCode | 'incompatible' | null = null
let activeErrorToastId: string | number | undefined
let activeConflictToastId: string | number | undefined
let hasShownUnavailableToast = false
const pendingAssets = new Map<string, StoredAssetRecord>()

function enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
  activeOpCount += 1
  const run = opQueue.then(fn, fn)
  opQueue = run.then(
    () => { activeOpCount -= 1 },
    () => { activeOpCount -= 1 }
  )
  return run
}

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

function collectAssetsToCommit(doc: ZineDocument): Map<string, StoredAssetRecord> {
  const assetsToCommit = new Map<string, StoredAssetRecord>()
  for (const assetId of getReferencedAssetIds(doc)) {
    const staged = pendingAssets.get(assetId)
    if (staged) assetsToCommit.set(assetId, staged)
  }
  return assetsToCommit
}

export function useZinePersistence() {
  const { state, hydrateZineState } = useZineStore()
  const { forgetLayouts } = usePageLayouts()
  const toast = useToast()
  const { t } = useI18n()

  function isConflictToastOpen(): boolean {
    if (activeConflictToastId === undefined) return false
    return toast.toasts.value.some((item) => item.id === activeConflictToastId && item.open !== false)
  }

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
    pendingAssets.clear()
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
      pendingAssets.clear()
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
      duration: 0,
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

  async function runCommit(options: { forceOverwrite?: boolean } = {}) {
    const { forceOverwrite = false } = options

    if (!isReadyToPersist || isIncompatibleFormat || persistenceStatus.value === 'unavailable') return
    if (hasConflict && !forceOverwrite) return

    const doc = serializeZineState(state.value)
    const fingerprint = getDocumentFingerprint(doc)

    if (!forceOverwrite && fingerprint === lastSavedFingerprint) {
      if (persistenceStatus.value === 'saving') {
        persistenceStatus.value = knownRevision > 0 ? 'saved' : 'idle'
      }
      return
    }

    const epochAtStart = resetEpoch
    const assetsToCommit = collectAssetsToCommit(doc)

    inFlightFingerprint = fingerprint
    persistenceStatus.value = 'saving'

    const result = await commitDraft({
      document: doc,
      expectedRevision: forceOverwrite ? null : knownRevision,
      pendingAssets: assetsToCommit
    })

    inFlightFingerprint = null

    // If the user triggered Reset while this write was executing, the queued reset op handles cleanup.
    if (resetEpoch !== epochAtStart) return

    if (result.ok) {
      knownRevision = result.value.revision
      lastSavedFingerprint = fingerprint
      hasConflict = false
      for (const assetId of assetsToCommit.keys()) {
        pendingAssets.delete(assetId)
      }
      dismissConflictToast()
      dismissErrorToast()
      postSyncMessage({
        type: 'draft-saved',
        tabId,
        revision: knownRevision,
        updatedAt: doc.updatedAt
      })

      // Re-check live state so edits or reverts made while this write was in flight are never lost.
      const latestFingerprint = getDocumentFingerprint(serializeZineState(state.value))
      if (latestFingerprint !== lastSavedFingerprint) {
        persistenceStatus.value = 'saving'
        if (debounceTimerId === null) {
          hasPendingSave = false
          void enqueueOp(() => runCommit())
        }
      } else if (!hasPendingSave) {
        persistenceStatus.value = 'saved'
      }
      return
    }

    if (result.code === 'conflict') {
      enterConflictState('saved')
      return
    }

    reportStorageFailure(result.code)
  }

  function persistCurrentDraft(options: { forceOverwrite?: boolean } = {}) {
    clearDebounceTimer()
    hasPendingSave = false
    return enqueueOp(() => runCommit(options))
  }

  function flushPendingSave(options: { unload?: boolean } = {}) {
    if (!hasPendingSave && debounceTimerId === null) return
    if (!isReadyToPersist || isIncompatibleFormat || hasConflict || persistenceStatus.value === 'unavailable') return

    // Only use the single-turn fire-and-forget unload write during actual pagehide/beforeunload
    // when no queued transaction is already running.
    if (options.unload && activeOpCount === 0) {
      clearDebounceTimer()
      hasPendingSave = false

      const doc = serializeZineState(state.value)
      const fingerprint = getDocumentFingerprint(doc)
      if (fingerprint === lastSavedFingerprint) return

      const assetsToCommit = collectAssetsToCommit(doc)
      const nextRevision = knownRevision + 1

      void flushDraftOnUnload({
        document: doc,
        nextRevision,
        pendingAssets: assetsToCommit
      }).then((result) => {
        if (!result.ok) return
        knownRevision = result.value.revision
        lastSavedFingerprint = fingerprint
        for (const assetId of assetsToCommit.keys()) {
          pendingAssets.delete(assetId)
        }
        postSyncMessage({
          type: 'draft-saved',
          tabId,
          revision: knownRevision,
          updatedAt: doc.updatedAt
        })
      })
      return
    }

    void persistCurrentDraft()
  }

  function scheduleSave() {
    if (isApplyingHydratedState) return

    userMutationCount += 1

    if (!isReadyToPersist || isIncompatibleFormat || persistenceStatus.value === 'unavailable') return

    // Keep conflict state visible until the user explicitly chooses to reload or keep this version.
    if (hasConflict) {
      persistenceStatus.value = 'conflict'
      if (!isConflictToastOpen()) {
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
      if (inFlightFingerprint === null && persistenceStatus.value === 'saving') {
        persistenceStatus.value = knownRevision > 0 ? 'saved' : 'idle'
      }
      return
    }

    hasPendingSave = true
    persistenceStatus.value = 'saving'

    clearDebounceTimer()
    debounceTimerId = window.setTimeout(() => {
      debounceTimerId = null
      void persistCurrentDraft()
    }, SAVE_DEBOUNCE_MS)
  }

  async function runHydrate(options: { force?: boolean, showRestoredToast?: boolean } = {}) {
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
      if (force && hasConflict) showConflictToast(conflictKind)
      return
    }

    // If the user edited during an async forced reload, keep their fresh edits and the conflict toast.
    if (force && userMutationCount !== mutationsBeforeLoad) {
      if (hasConflict) showConflictToast(conflictKind)
      return
    }

    if (loaded.value.document === null) {
      knownRevision = loaded.value.revision

      if (force) {
        const cleanState = createInitialZineState()
        const cleanFingerprint = getDocumentFingerprint(serializeZineState(cleanState))
        isApplyingHydratedState = true
        try {
          hydrateZineState(cleanState)
          forgetLayouts()
          pendingAssets.clear()
          lastSavedFingerprint = cleanFingerprint
          clearDebounceTimer()
          hasPendingSave = false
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

      if (parsed.reason === 'unsupported-version' || parsed.reason === 'migration-failed') {
        hasConflict = false
        dismissConflictToast()
        reportIncompatibleVersion()
        return
      }

      if (force && hasConflict) {
        showConflictToast(conflictKind)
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
      if (force && hasConflict) showConflictToast(conflictKind)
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

    isApplyingHydratedState = true
    try {
      hydrateZineState(hydrated.state)
      if (force) forgetLayouts()
      knownRevision = loaded.value.revision
      lastSavedFingerprint = hydratedFingerprint
      pendingAssets.clear()
      clearDebounceTimer()
      hasPendingSave = false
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

  function reloadDraftFromStorage() {
    dismissConflictToast()
    return enqueueOp(() => runHydrate({ force: true, showRestoredToast: false }))
  }

  function keepLocalDraftOverConflict() {
    dismissConflictToast()
    const epochAtStart = resetEpoch

    return enqueueOp(async () => {
      if (resetEpoch !== epochAtStart) return

      // Ensure every live image element has staged bytes in case the other tab cleared assets.
      const imageElements = Object.values(state.value.elements).filter(
        (element) => element.type === 'image' && !pendingAssets.has(element.assetId)
      )

      const staged = await Promise.all(imageElements.map(async (element) => {
        if (element.type !== 'image') return null
        try {
          const response = await fetch(element.src)
          const blob = await response.blob()
          const bytes = await blob.arrayBuffer()
          return [element.assetId, { bytes, type: blob.type }] as const
        } catch {
          return null
        }
      }))

      if (resetEpoch !== epochAtStart) return

      for (const entry of staged) {
        if (entry) pendingAssets.set(entry[0], entry[1])
      }

      await runCommit({ forceOverwrite: true })
    })
  }

  function checkRemoteRevisionOnRemount() {
    return enqueueOp(async () => {
      if (!isStorageAvailable() || isIncompatibleFormat) return

      const revisionResult = await loadDraftRevision()
      if (!revisionResult.ok) return

      if (revisionResult.value !== knownRevision) {
        // If this tab has no local edits yet, silently pull the newer remote draft instead of nagging.
        if (Object.keys(state.value.elements).length === 0 && !hasPendingSave) {
          await runHydrate({ force: true, showRestoredToast: true })
          return
        }

        enterConflictState('saved')
      }
    })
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
      // Use a regular revision-checked save on tab switch so errors and conflicts are never swallowed.
      flushPendingSave()
    }
  }

  function handlePageHide() {
    flushPendingSave({ unload: true })
  }

  function registerStoreHooks() {
    setZineStorePersistenceHooks({
      onAssetStaged: (assetId, record) => {
        if (persistenceStatus.value === 'unavailable' || isIncompatibleFormat) return
        pendingAssets.set(assetId, record)
      },
      onAssetUnreferenced: (assetId) => {
        pendingAssets.delete(assetId)
      },
      onReset: () => {
        resetEpoch += 1
        clearDebounceTimer()
        hasPendingSave = false
        hasConflict = false
        isIncompatibleFormat = false
        wasDraftRestored.value = false
        pendingAssets.clear()
        dismissConflictToast()
        const resetFingerprint = getDocumentFingerprint(serializeZineState(state.value))
        lastSavedFingerprint = resetFingerprint

        if (!isStorageAvailable()) {
          isReadyToPersist = false
          persistenceStatus.value = 'unavailable'
          return
        }

        isReadyToPersist = true
        persistenceStatus.value = 'saving'

        return enqueueOp(async () => {
          const result = await clearAllDraftData()
          if (result.ok) {
            knownRevision = result.value.revision
            dismissErrorToast()
            postSyncMessage({
              type: 'draft-reset',
              tabId,
              revision: knownRevision,
              updatedAt: new Date().toISOString()
            })

            const currentFingerprint = getDocumentFingerprint(serializeZineState(state.value))
            if (currentFingerprint === resetFingerprint && !hasPendingSave) {
              persistenceStatus.value = 'idle'
            }
          } else {
            reportStorageFailure(result.code)
          }
        })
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
    return enqueueOp(() => runHydrate())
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
    stopPersistence
  }
}
