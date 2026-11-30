import { getReferencedAssetIds, type ZineDocument } from '~/utils/zineDocument'

export const ZINE_DB_NAME = 'fanzines-drafts'
export const ZINE_DB_VERSION = 1
export const DRAFTS_STORE_NAME = 'drafts'
export const ASSETS_STORE_NAME = 'assets'
export const CURRENT_DRAFT_KEY = 'draft:current'
export const DRAFT_REVISION_KEY = 'draft:revision'

export type StorageErrorCode = 'unavailable' | 'quota' | 'error'

export type StorageResult<T = void> =
  | { ok: true, value: T }
  | { ok: false, code: StorageErrorCode, error?: unknown }

export type StoredAssetRecord = {
  bytes: ArrayBuffer
  type: string
}

export type LoadedDraftRecord = {
  document: unknown | null
  revision: number
}

export type CommitDraftOptions = {
  document: ZineDocument
  // Pass `null` to force overwrite after an explicit user decision on conflict.
  expectedRevision: number | null
  pendingAssets?: ReadonlyMap<string, StoredAssetRecord>
  gcUnreferenced?: boolean
}

export type CommitDraftResult =
  | { ok: true, value: { revision: number } }
  | { ok: false, code: 'conflict', currentRevision: number }
  | { ok: false, code: StorageErrorCode, error?: unknown }

let cachedDb: IDBDatabase | null = null
let openingPromise: Promise<IDBDatabase> | null = null

export function isStorageAvailable(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null
  } catch {
    return false
  }
}

export function classifyStorageError(error: unknown, phase: 'open' | 'transaction' = 'transaction'): StorageErrorCode {
  const name = error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException)
    ? error.name
    : typeof error === 'object' && error !== null && 'name' in error && typeof error.name === 'string'
      ? error.name
      : ''

  const message = error instanceof Error
    ? error.message
    : typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
      ? error.message
      : ''

  if (
    name === 'QuotaExceededError'
    || name === 'NS_ERROR_DOM_QUOTA_REACHED'
    || /quota/i.test(message)
  ) {
    return 'quota'
  }

  if (
    name === 'SecurityError'
    || name === 'NotAllowedError'
    || (phase === 'open' && (name === 'InvalidStateError' || name === 'UnknownError'))
  ) {
    return 'unavailable'
  }

  return 'error'
}

function resolveStoredRevision(rawRevision: unknown, hasDocument: boolean): number {
  if (typeof rawRevision === 'number' && Number.isInteger(rawRevision) && rawRevision >= 0) {
    return rawRevision
  }

  // Legacy drafts written before DRAFT_REVISION_KEY existed are treated as revision 1.
  return hasDocument ? 1 : 0
}

function hydrateStoredAsset(record: unknown): Blob | null {
  if (record instanceof Blob) return record

  if (
    typeof record === 'object'
    && record !== null
    && 'bytes' in record
    && record.bytes instanceof ArrayBuffer
  ) {
    const type = 'type' in record && typeof record.type === 'string' ? record.type : ''
    return new Blob([record.bytes], { type })
  }

  return null
}

function resetDbReference(db?: IDBDatabase) {
  if (!db || cachedDb === db) {
    cachedDb = null
  }
}

function openDatabase(): Promise<IDBDatabase> {
  if (cachedDb) return Promise.resolve(cachedDb)
  if (openingPromise) return openingPromise

  if (!isStorageAvailable()) {
    return Promise.reject(new DOMException('IndexedDB is unavailable.', 'SecurityError'))
  }

  openingPromise = new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest

    try {
      request = indexedDB.open(ZINE_DB_NAME, ZINE_DB_VERSION)
    } catch (error) {
      openingPromise = null
      reject(error)
      return
    }

    request.onupgradeneeded = () => {
      const db = request.result

      if (!db.objectStoreNames.contains(DRAFTS_STORE_NAME)) {
        db.createObjectStore(DRAFTS_STORE_NAME)
      }

      if (!db.objectStoreNames.contains(ASSETS_STORE_NAME)) {
        db.createObjectStore(ASSETS_STORE_NAME)
      }
    }

    request.onsuccess = () => {
      const db = request.result
      cachedDb = db
      openingPromise = null

      db.onversionchange = () => {
        db.close()
        resetDbReference(db)
      }

      db.onclose = () => {
        resetDbReference(db)
      }

      resolve(db)
    }

    request.onerror = () => {
      openingPromise = null
      reject(request.error ?? new Error('Could not open IndexedDB.'))
    }

    request.onblocked = () => {
      openingPromise = null
      reject(new DOMException('IndexedDB open request was blocked.', 'InvalidStateError'))
    }
  })

  return openingPromise
}

function executeOnDb<T>(
  db: IDBDatabase,
  stores: string | string[],
  mode: IDBTransactionMode,
  run: (transaction: IDBTransaction) => Promise<T> | T
): Promise<StorageResult<T>> {
  return new Promise<StorageResult<T>>((resolve) => {
    let settled = false
    let txCompleted = false
    let runCompleted = false
    let resultValue: T | undefined
    let capturedError: unknown = null

    const finish = (result: StorageResult<T>) => {
      if (settled) return
      settled = true
      resolve(result)
    }

    const maybeComplete = () => {
      if (txCompleted && runCompleted) {
        finish({ ok: true, value: resultValue as T })
      }
    }

    let transaction: IDBTransaction

    try {
      transaction = db.transaction(stores, mode)
    } catch (error) {
      // If the cached connection was closed underneath us, drop it so future calls reopen.
      resetDbReference(db)
      finish({ ok: false, code: classifyStorageError(error, 'transaction'), error })
      return
    }

    transaction.oncomplete = () => {
      txCompleted = true
      maybeComplete()
    }

    // Capture bubbling request-level errors (e.g. QuotaExceededError) before settling on abort,
    // because transaction.error may still be null while the request error event is bubbling.
    transaction.onerror = (event) => {
      const targetError = (event.target as IDBRequest | null)?.error
      if (targetError) {
        capturedError = targetError
      } else if (transaction.error) {
        capturedError = transaction.error
      }
    }

    transaction.onabort = () => {
      const error = transaction.error ?? capturedError ?? new Error('IndexedDB transaction aborted.')
      finish({ ok: false, code: classifyStorageError(error, 'transaction'), error })
    }

    try {
      const maybePromise = run(transaction)
      Promise.resolve(maybePromise)
        .then((value) => {
          resultValue = value
          runCompleted = true
          maybeComplete()
        })
        .catch((error) => {
          if (error) capturedError = error
          try {
            transaction.abort()
          } catch {
            // Ignore if transaction already finished.
          }
          finish({ ok: false, code: classifyStorageError(error ?? capturedError, 'transaction'), error })
        })
    } catch (error) {
      if (error) capturedError = error
      try {
        transaction.abort()
      } catch {
        // Ignore if transaction already finished.
      }
      finish({ ok: false, code: classifyStorageError(error ?? capturedError, 'transaction'), error })
    }
  })
}

function runTransaction<T>(
  stores: string | string[],
  mode: IDBTransactionMode,
  run: (transaction: IDBTransaction) => Promise<T> | T
): Promise<StorageResult<T>> {
  if (!isStorageAvailable()) {
    return Promise.resolve({ ok: false, code: 'unavailable' })
  }

  // Fast path: start the transaction synchronously on the already-open connection
  // so pagehide / visibilitychange flushes enqueue requests in the same turn.
  if (cachedDb) {
    return executeOnDb<T>(cachedDb, stores, mode, run)
  }

  return openDatabase().then(
    (db) => executeOnDb<T>(db, stores, mode, run),
    (error) => ({ ok: false, code: classifyStorageError(error, 'open'), error })
  )
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'))
  })
}

function readDraftAndRevisionSync(
  draftsStore: IDBObjectStore,
  onLoaded: (record: LoadedDraftRecord) => void,
  onError: (error: unknown) => void
) {
  let docDone = false
  let revDone = false
  let rawDoc: unknown = null
  let rawRev: unknown = undefined

  const finishIfReady = () => {
    if (!docDone || !revDone) return
    const document = rawDoc ?? null
    onLoaded({
      document,
      revision: resolveStoredRevision(rawRev, document !== null)
    })
  }

  const docReq = draftsStore.get(CURRENT_DRAFT_KEY)
  const revReq = draftsStore.get(DRAFT_REVISION_KEY)

  docReq.onsuccess = () => {
    rawDoc = docReq.result
    docDone = true
    finishIfReady()
  }
  docReq.onerror = () => onError(docReq.error ?? new Error('Could not read draft document.'))

  revReq.onsuccess = () => {
    rawRev = revReq.result
    revDone = true
    finishIfReady()
  }
  revReq.onerror = () => onError(revReq.error ?? new Error('Could not read draft revision.'))
}

export function loadDraftWithRevision(): Promise<StorageResult<LoadedDraftRecord>> {
  return runTransaction<LoadedDraftRecord>(
    DRAFTS_STORE_NAME,
    'readonly',
    (tx) => new Promise<LoadedDraftRecord>((resolve, reject) => {
      readDraftAndRevisionSync(tx.objectStore(DRAFTS_STORE_NAME), resolve, reject)
    })
  )
}

export function loadDraftRevision(): Promise<StorageResult<number>> {
  return loadDraftWithRevision().then((result) =>
    result.ok ? { ok: true, value: result.value.revision } : result
  )
}

export function loadDraft(): Promise<StorageResult<unknown | null>> {
  return loadDraftWithRevision().then((result) =>
    result.ok ? { ok: true, value: result.value.document } : result
  )
}

/**
 * Atomically checks the stored revision, writes pending assets and the draft document,
 * advances the revision, and optionally prunes unreferenced assets in one transaction.
 */
export async function commitDraft(options: CommitDraftOptions): Promise<CommitDraftResult> {
  type Outcome =
    | { conflicted: true, currentRevision: number }
    | { conflicted: false, revision: number }

  const result = await runTransaction<Outcome>(
    [DRAFTS_STORE_NAME, ASSETS_STORE_NAME],
    'readwrite',
    (tx) => new Promise<Outcome>((resolve, reject) => {
      const draftsStore = tx.objectStore(DRAFTS_STORE_NAME)
      const assetsStore = tx.objectStore(ASSETS_STORE_NAME)

      readDraftAndRevisionSync(
        draftsStore,
        ({ revision: storedRevision }) => {
          if (options.expectedRevision !== null && storedRevision !== options.expectedRevision) {
            resolve({ conflicted: true, currentRevision: storedRevision })
            return
          }

          const referencedIds = new Set(getReferencedAssetIds(options.document))

          if (options.pendingAssets) {
            for (const [assetId, record] of options.pendingAssets.entries()) {
              if (referencedIds.has(assetId)) {
                assetsStore.put(record, assetId)
              }
            }
          }

          const nextRevision = storedRevision + 1
          draftsStore.put(options.document, CURRENT_DRAFT_KEY)
          draftsStore.put(nextRevision, DRAFT_REVISION_KEY)

          if (options.gcUnreferenced === false) {
            resolve({ conflicted: false, revision: nextRevision })
            return
          }

          const keysReq = assetsStore.getAllKeys()
          keysReq.onsuccess = () => {
            for (const key of keysReq.result) {
              if (typeof key !== 'string' || !referencedIds.has(key)) {
                assetsStore.delete(key)
              }
            }
            resolve({ conflicted: false, revision: nextRevision })
          }
          keysReq.onerror = () => reject(keysReq.error ?? new Error('Could not read IndexedDB asset keys.'))
        },
        reject
      )
    })
  )

  if (!result.ok) return result
  if (result.value.conflicted) {
    return { ok: false, code: 'conflict', currentRevision: result.value.currentRevision }
  }
  return { ok: true, value: { revision: result.value.revision } }
}

/**
 * Synchronous single-turn commit for pagehide / visibilitychange flushes:
 * enqueues pending assets, the draft document, and the next revision without waiting
 * on a JS onsuccess callback that may never run once the renderer unloads.
 */
export function flushDraftOnUnload(options: {
  document: ZineDocument
  nextRevision: number
  pendingAssets?: ReadonlyMap<string, StoredAssetRecord>
}): Promise<StorageResult<{ revision: number }>> {
  return runTransaction<{ revision: number }>(
    [DRAFTS_STORE_NAME, ASSETS_STORE_NAME],
    'readwrite',
    (tx) => {
      const draftsStore = tx.objectStore(DRAFTS_STORE_NAME)
      const assetsStore = tx.objectStore(ASSETS_STORE_NAME)
      const referencedIds = new Set(getReferencedAssetIds(options.document))

      if (options.pendingAssets) {
        for (const [assetId, record] of options.pendingAssets.entries()) {
          if (referencedIds.has(assetId)) {
            assetsStore.put(record, assetId)
          }
        }
      }

      draftsStore.put(options.document, CURRENT_DRAFT_KEY)
      draftsStore.put(options.nextRevision, DRAFT_REVISION_KEY)
      if (typeof tx.commit === 'function') {
        tx.commit()
      }
      return { revision: options.nextRevision }
    }
  )
}

export function saveDraft(document: ZineDocument): Promise<StorageResult<void>> {
  return runTransaction<void>(
    DRAFTS_STORE_NAME,
    'readwrite',
    (tx) => {
      tx.objectStore(DRAFTS_STORE_NAME).put(document, CURRENT_DRAFT_KEY)
    }
  )
}

export function deleteDraft(): Promise<StorageResult<void>> {
  return runTransaction<void>(
    DRAFTS_STORE_NAME,
    'readwrite',
    (tx) => {
      tx.objectStore(DRAFTS_STORE_NAME).delete(CURRENT_DRAFT_KEY)
    }
  )
}

export async function saveAsset(assetId: string, blob: Blob): Promise<StorageResult<void>> {
  if (!isStorageAvailable()) {
    return { ok: false, code: 'unavailable' }
  }

  let record: StoredAssetRecord
  try {
    // Store raw ArrayBuffer + MIME type rather than File/Blob directly to avoid
    // WebKit/Safari IndexedDB structured-clone bugs with File objects across reloads.
    const bytes = await blob.arrayBuffer()
    record = { bytes, type: blob.type }
  } catch (error) {
    return { ok: false, code: classifyStorageError(error, 'transaction'), error }
  }

  return runTransaction<void>(
    ASSETS_STORE_NAME,
    'readwrite',
    (tx) => {
      tx.objectStore(ASSETS_STORE_NAME).put(record, assetId)
    }
  )
}

export function getAsset(assetId: string): Promise<StorageResult<Blob | null>> {
  return runTransaction<Blob | null>(
    ASSETS_STORE_NAME,
    'readonly',
    async (tx) => {
      const record = await requestToPromise(tx.objectStore(ASSETS_STORE_NAME).get(assetId))
      return hydrateStoredAsset(record)
    }
  )
}

export function getAssets(assetIds: string[]): Promise<StorageResult<Map<string, Blob>>> {
  if (assetIds.length === 0) {
    return Promise.resolve({ ok: true, value: new Map<string, Blob>() })
  }

  return runTransaction<Map<string, Blob>>(
    ASSETS_STORE_NAME,
    'readonly',
    async (tx) => {
      const store = tx.objectStore(ASSETS_STORE_NAME)
      const entries = await Promise.all(
        assetIds.map(async (assetId) => {
          const record = await requestToPromise(store.get(assetId))
          return [assetId, hydrateStoredAsset(record)] as const
        })
      )

      const blobs = new Map<string, Blob>()
      for (const [assetId, blob] of entries) {
        if (blob) blobs.set(assetId, blob)
      }
      return blobs
    }
  )
}

export function deleteAsset(assetId: string): Promise<StorageResult<void>> {
  return runTransaction<void>(
    ASSETS_STORE_NAME,
    'readwrite',
    (tx) => {
      tx.objectStore(ASSETS_STORE_NAME).delete(assetId)
    }
  )
}

export function clearAllDraftData(): Promise<StorageResult<{ revision: number }>> {
  return runTransaction<{ revision: number }>(
    [DRAFTS_STORE_NAME, ASSETS_STORE_NAME],
    'readwrite',
    (tx) => new Promise<{ revision: number }>((resolve, reject) => {
      const draftsStore = tx.objectStore(DRAFTS_STORE_NAME)
      const assetsStore = tx.objectStore(ASSETS_STORE_NAME)

      readDraftAndRevisionSync(
        draftsStore,
        ({ revision: storedRevision }) => {
          const nextRevision = storedRevision + 1
          draftsStore.delete(CURRENT_DRAFT_KEY)
          draftsStore.put(nextRevision, DRAFT_REVISION_KEY)
          assetsStore.clear()
          resolve({ revision: nextRevision })
        },
        reject
      )
    })
  )
}

export function gcUnreferencedAssets(referencedAssetIds: Iterable<string>): Promise<StorageResult<number>> {
  const keep = new Set(referencedAssetIds)

  return runTransaction<number>(
    ASSETS_STORE_NAME,
    'readwrite',
    (tx) => new Promise<number>((resolve, reject) => {
      const store = tx.objectStore(ASSETS_STORE_NAME)
      const request = store.getAllKeys()

      request.onsuccess = () => {
        const keys = request.result
        let removed = 0

        for (const key of keys) {
          if (typeof key !== 'string' || !keep.has(key)) {
            store.delete(key)
            removed += 1
          }
        }

        resolve(removed)
      }

      request.onerror = () => {
        reject(request.error ?? new Error('Could not read IndexedDB asset keys.'))
      }
    })
  )
}

export function closeStorageConnection(): void {
  if (cachedDb) {
    cachedDb.close()
    cachedDb = null
  }
  openingPromise = null
}
