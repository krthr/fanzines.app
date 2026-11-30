import type { ZineDocument } from '~/utils/zineDocument'

export const ZINE_DB_NAME = 'fanzines-drafts'
export const ZINE_DB_VERSION = 1
export const DRAFTS_STORE_NAME = 'drafts'
export const ASSETS_STORE_NAME = 'assets'
export const CURRENT_DRAFT_KEY = 'draft:current'

export type StorageErrorCode = 'unavailable' | 'quota' | 'error'

export type StorageResult<T = void> =
  | { ok: true, value: T }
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

type StoredAssetRecord = {
  bytes: ArrayBuffer
  type: string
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

    transaction.onabort = () => {
      const error = transaction.error ?? new Error('IndexedDB transaction aborted.')
      finish({ ok: false, code: classifyStorageError(error, 'transaction'), error })
    }

    transaction.onerror = () => {
      const error = transaction.error ?? new Error('IndexedDB transaction failed.')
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
          try {
            transaction.abort()
          } catch {
            // Ignore if transaction already finished.
          }
          finish({ ok: false, code: classifyStorageError(error, 'transaction'), error })
        })
    } catch (error) {
      try {
        transaction.abort()
      } catch {
        // Ignore if transaction already finished.
      }
      finish({ ok: false, code: classifyStorageError(error, 'transaction'), error })
    }
  })
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'))
  })
}

function runSyncOrOpen<T>(
  stores: string | string[],
  mode: IDBTransactionMode,
  syncAction: (transaction: IDBTransaction) => void,
  asyncRead?: (transaction: IDBTransaction) => Promise<T>
): Promise<StorageResult<T>> {
  if (!isStorageAvailable()) {
    return Promise.resolve({ ok: false, code: 'unavailable' })
  }

  // Fast path: start the transaction synchronously on the already-open connection.
  // Essential for pagehide / visibilitychange flushes where awaiting a microtask may be dropped.
  if (cachedDb && !asyncRead) {
    return new Promise<StorageResult<T>>((resolve) => {
      let settled = false
      const finish = (result: StorageResult<T>) => {
        if (settled) return
        settled = true
        resolve(result)
      }

      try {
        const transaction = cachedDb!.transaction(stores, mode)

        transaction.oncomplete = () => finish({ ok: true, value: undefined as T })
        transaction.onabort = () => {
          const error = transaction.error ?? new Error('IndexedDB transaction aborted.')
          finish({ ok: false, code: classifyStorageError(error, 'transaction'), error })
        }
        transaction.onerror = () => {
          const error = transaction.error ?? new Error('IndexedDB transaction failed.')
          finish({ ok: false, code: classifyStorageError(error, 'transaction'), error })
        }

        syncAction(transaction)
      } catch (error) {
        resetDbReference(cachedDb!)
        finish({ ok: false, code: classifyStorageError(error, 'transaction'), error })
      }
    })
  }

  return openDatabase().then(
    (db) => executeOnDb<T>(db, stores, mode, (tx) => {
      if (asyncRead) return asyncRead(tx)
      syncAction(tx)
      return undefined as T
    }),
    (error) => ({ ok: false, code: classifyStorageError(error, 'open'), error })
  )
}

export function loadDraft(): Promise<StorageResult<unknown | null>> {
  return runSyncOrOpen<unknown | null>(
    DRAFTS_STORE_NAME,
    'readonly',
    () => {},
    async (tx) => {
      const store = tx.objectStore(DRAFTS_STORE_NAME)
      const record = await requestToPromise(store.get(CURRENT_DRAFT_KEY))
      return record ?? null
    }
  )
}

export function saveDraft(document: ZineDocument): Promise<StorageResult<void>> {
  return runSyncOrOpen<void>(
    DRAFTS_STORE_NAME,
    'readwrite',
    (tx) => {
      tx.objectStore(DRAFTS_STORE_NAME).put(document, CURRENT_DRAFT_KEY)
    }
  )
}

export function deleteDraft(): Promise<StorageResult<void>> {
  return runSyncOrOpen<void>(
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

  return runSyncOrOpen<void>(
    ASSETS_STORE_NAME,
    'readwrite',
    (tx) => {
      tx.objectStore(ASSETS_STORE_NAME).put(record, assetId)
    }
  )
}

export function getAsset(assetId: string): Promise<StorageResult<Blob | null>> {
  return runSyncOrOpen<Blob | null>(
    ASSETS_STORE_NAME,
    'readonly',
    () => {},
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

  return runSyncOrOpen<Map<string, Blob>>(
    ASSETS_STORE_NAME,
    'readonly',
    () => {},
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
  return runSyncOrOpen<void>(
    ASSETS_STORE_NAME,
    'readwrite',
    (tx) => {
      tx.objectStore(ASSETS_STORE_NAME).delete(assetId)
    }
  )
}

export function clearAllDraftData(): Promise<StorageResult<void>> {
  return runSyncOrOpen<void>(
    [DRAFTS_STORE_NAME, ASSETS_STORE_NAME],
    'readwrite',
    (tx) => {
      tx.objectStore(DRAFTS_STORE_NAME).delete(CURRENT_DRAFT_KEY)
      tx.objectStore(ASSETS_STORE_NAME).clear()
    }
  )
}

export function gcUnreferencedAssets(referencedAssetIds: Iterable<string>): Promise<StorageResult<number>> {
  const keep = new Set(referencedAssetIds)

  return runSyncOrOpen<number>(
    ASSETS_STORE_NAME,
    'readwrite',
    () => {},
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
