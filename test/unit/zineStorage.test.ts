import { afterEach, describe, expect, it } from 'vitest'
import {
  CURRENT_DRAFT_KEY,
  DRAFT_REVISION_KEY,
  ASSETS_STORE_NAME,
  DRAFTS_STORE_NAME,
  classifyStorageError,
  clearAllDraftData,
  closeStorageConnection,
  commitDraft,
  flushDraftOnUnload,
  getAssets,
  loadDraftRevision,
  loadDraftWithRevision,
  type StoredAssetRecord
} from '~/utils/zineStorage.client'
import { createEmptyPageElementIds, ZINE_DOCUMENT_VERSION, type ZineDocument } from '~/utils/zineDocument'

type FakeRequest<T = unknown> = {
  result: T
  error: unknown
  onsuccess: ((event: Event) => void) | null
  onerror: ((event: Event) => void) | null
}

type FakeIndexedDbControl = {
  stores: Record<string, Map<string, unknown>>
  failNextPutWith: unknown
  failNextTransactionOnceWith: unknown
  openCount: number
}

function createFakeIndexedDb(): { idb: IDBFactory, control: FakeIndexedDbControl } {
  const control: FakeIndexedDbControl = {
    stores: {},
    failNextPutWith: null,
    failNextTransactionOnceWith: null,
    openCount: 0
  }

  function makeRequest<T>(): FakeRequest<T> {
    return { result: undefined as T, error: null, onsuccess: null, onerror: null }
  }

  function createDb(): IDBDatabase {
    const objectStoreNames = {
      contains: (name: string) => name in control.stores
    }

    const db = {
      objectStoreNames,
      onversionchange: null as (() => void) | null,
      onclose: null as (() => void) | null,
      createObjectStore(name: string) {
        if (!(name in control.stores)) {
          control.stores[name] = new Map<string, unknown>()
        }
        return {}
      },
      close() {
        // no-op
      },
      transaction(storeNames: string | string[], mode: IDBTransactionMode) {
        if (control.failNextTransactionOnceWith) {
          const err = control.failNextTransactionOnceWith
          control.failNextTransactionOnceWith = null
          throw err
        }

        const names = Array.isArray(storeNames) ? storeNames : [storeNames]
        const snapshots = new Map<string, Map<string, unknown>>()
        if (mode === 'readwrite') {
          for (const name of names) {
            snapshots.set(name, new Map(control.stores[name] ?? []))
          }
        }

        let aborted = false
        let finished = false
        let pendingRequests = 0
        let txScheduled = false

        const tx = {
          error: null as unknown,
          oncomplete: null as (() => void) | null,
          onabort: null as (() => void) | null,
          onerror: null as ((event: { target: unknown }) => void) | null,
          commit() {
            scheduleFinish()
          },
          abort() {
            if (finished) return
            aborted = true
            finished = true
            for (const [name, snap] of snapshots.entries()) {
              control.stores[name] = snap
            }
            tx.onabort?.()
          },
          objectStore(name: string) {
            const map = control.stores[name]!

            const runReq = <T>(exec: () => T): FakeRequest<T> => {
              const req = makeRequest<T>()
              pendingRequests += 1
              queueMicrotask(() => {
                pendingRequests -= 1
                if (aborted) return
                try {
                  req.result = exec()
                  req.onsuccess?.({ target: req } as unknown as Event)
                  scheduleFinish()
                } catch (err) {
                  req.error = err
                  // Simulate browser behavior where transaction.error is still null while
                  // request error bubbles, then populated on transaction abort.
                  req.onerror?.({ target: req } as unknown as Event)
                  tx.onerror?.({ target: req })
                  if (!aborted) {
                    tx.error = err
                    tx.abort()
                  }
                }
              })
              return req
            }

            return {
              get: (key: string) => runReq(() => map.get(key)),
              put: (value: unknown, key: string) => runReq(() => {
                if (control.failNextPutWith) {
                  const err = control.failNextPutWith
                  control.failNextPutWith = null
                  throw err
                }
                map.set(key, value)
                return key
              }),
              delete: (key: string) => runReq(() => {
                map.delete(key)
                return undefined
              }),
              clear: () => runReq(() => {
                map.clear()
                return undefined
              }),
              getAllKeys: () => runReq(() => Array.from(map.keys()))
            }
          }
        }

        function scheduleFinish() {
          if (txScheduled || finished || aborted) return
          txScheduled = true
          queueMicrotask(() => {
            txScheduled = false
            if (finished || aborted || pendingRequests > 0) return
            finished = true
            tx.oncomplete?.()
          })
        }

        return tx
      }
    }

    return db as unknown as IDBDatabase
  }

  const idb = {
    open() {
      control.openCount += 1
      const req = {
        result: null as unknown as IDBDatabase,
        error: null as unknown,
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null
      }

      queueMicrotask(() => {
        const db = createDb()
        req.result = db
        if (!(DRAFTS_STORE_NAME in control.stores) || !(ASSETS_STORE_NAME in control.stores)) {
          req.onupgradeneeded?.()
        }
        req.onsuccess?.()
      })

      return req as unknown as IDBOpenDBRequest
    }
  } as unknown as IDBFactory

  return { idb, control }
}

function makeDoc(assetIds: string[] = []): ZineDocument {
  const pageElementIds = createEmptyPageElementIds()
  const elements: ZineDocument['elements'] = {}

  for (const assetId of assetIds) {
    const id = `el-${assetId}`
    pageElementIds['front-cover'].push(id)
    elements[id] = {
      id,
      assetId,
      type: 'image',
      pageId: 'front-cover',
      naturalWidth: 100,
      naturalHeight: 100,
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      rotation: 0,
      opacity: 1
    }
  }

  return {
    version: ZINE_DOCUMENT_VERSION,
    updatedAt: '2026-11-30T19:00:00.000Z',
    selectedPageId: 'front-cover',
    previewGuides: true,
    exportGuides: true,
    exportSafeMargins: true,
    pageElementIds,
    elements
  }
}

function makeAsset(byte: number): StoredAssetRecord {
  const bytes = new Uint8Array([byte, byte + 1, byte + 2]).buffer
  return { bytes, type: 'image/png' }
}

const originalIndexedDb = globalThis.indexedDB

function installFakeIndexedDb() {
  const fake = createFakeIndexedDb()
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    writable: true,
    value: fake.idb
  })
  return fake.control
}

afterEach(() => {
  closeStorageConnection()
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    writable: true,
    value: originalIndexedDb
  })
})

describe('zineStorage', () => {
  describe('classifyStorageError', () => {
    it('classifies quota, unavailable, and generic errors accurately', () => {
      expect(classifyStorageError(new DOMException('Quota exceeded', 'QuotaExceededError'))).toBe('quota')
      expect(classifyStorageError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })).toBe('quota')
      expect(classifyStorageError(new Error('Disk quota reached'))).toBe('quota')
      expect(classifyStorageError(new DOMException('Denied', 'SecurityError'))).toBe('unavailable')
      expect(classifyStorageError(new DOMException('Blocked', 'InvalidStateError'), 'open')).toBe('unavailable')
      expect(classifyStorageError(new DOMException('Closed', 'InvalidStateError'), 'transaction')).toBe('error')
      expect(classifyStorageError(new Error('Something else'))).toBe('error')
    })
  })

  describe('revisions, atomic commits, GC, and error recovery', () => {
    it('treats an empty store as revision 0 and a legacy draft without revision key as revision 1', async () => {
      const control = installFakeIndexedDb()

      const empty = await loadDraftWithRevision()
      expect(empty).toEqual({ ok: true, value: { document: null, revision: 0 } })

      // Simulate a legacy draft written without DRAFT_REVISION_KEY.
      control.stores[DRAFTS_STORE_NAME]!.set(CURRENT_DRAFT_KEY, makeDoc())
      const legacy = await loadDraftWithRevision()
      expect(legacy.ok).toBe(true)
      if (legacy.ok) {
        expect(legacy.value.document).not.toBeNull()
        expect(legacy.value.revision).toBe(1)
      }
    })

    it('commits pending assets and document atomically, rejects stale revisions, and GCs unreferenced assets', async () => {
      const control = installFakeIndexedDb()
      const doc1 = makeDoc(['a1', 'a2'])
      const pending = new Map<string, StoredAssetRecord>([
        ['a1', makeAsset(1)],
        ['a2', makeAsset(2)]
      ])

      const first = await commitDraft({ document: doc1, expectedRevision: 0, pendingAssets: pending })
      expect(first).toEqual({ ok: true, value: { revision: 1 } })
      expect(control.stores[ASSETS_STORE_NAME]!.has('a1')).toBe(true)
      expect(control.stores[ASSETS_STORE_NAME]!.has('a2')).toBe(true)

      // Stale tab attempting to write with expectedRevision: 0 must get a conflict without overwriting.
      const stale = await commitDraft({ document: makeDoc([]), expectedRevision: 0 })
      expect(stale).toEqual({ ok: false, code: 'conflict', currentRevision: 1 })
      expect(control.stores[ASSETS_STORE_NAME]!.size).toBe(2)

      // Removing a2 in revision 2 prunes a2 atomically in the same transaction.
      const second = await commitDraft({ document: makeDoc(['a1']), expectedRevision: 1 })
      expect(second).toEqual({ ok: true, value: { revision: 2 } })
      expect(control.stores[ASSETS_STORE_NAME]!.has('a1')).toBe(true)
      expect(control.stores[ASSETS_STORE_NAME]!.has('a2')).toBe(false)

      const blobs = await getAssets(['a1', 'a2'])
      expect(blobs.ok).toBe(true)
      if (blobs.ok) {
        expect(blobs.value.has('a1')).toBe(true)
        expect(blobs.value.has('a2')).toBe(false)
      }
    })

    it('preserves request-level QuotaExceededError and rolls back the incomplete document commit', async () => {
      const control = installFakeIndexedDb()
      control.failNextPutWith = new DOMException('Quota exceeded', 'QuotaExceededError')

      const result = await commitDraft({
        document: makeDoc(['big-photo']),
        expectedRevision: 0,
        pendingAssets: new Map([['big-photo', makeAsset(9)]])
      })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.code).toBe('quota')
      }
      // Transaction rollback must leave neither the draft nor the partial asset committed.
      expect(control.stores[DRAFTS_STORE_NAME]!.has(CURRENT_DRAFT_KEY)).toBe(false)
      expect(control.stores[ASSETS_STORE_NAME]!.size).toBe(0)
    })

    it('reopens once when a cached IDB connection throws InvalidStateError', async () => {
      const control = installFakeIndexedDb()

      // Establish cached connection first.
      await loadDraftRevision()
      expect(control.openCount).toBe(1)

      // Simulate Safari silently closing the cached handle before the next transaction.
      control.failNextTransactionOnceWith = new DOMException('Connection is closing', 'InvalidStateError')
      const committed = await commitDraft({ document: makeDoc([]), expectedRevision: 0 })

      expect(committed).toEqual({ ok: true, value: { revision: 1 } })
      expect(control.openCount).toBe(2)
    })

    it('advances revision monotonically on clearAllDraftData and supports single-turn flushDraftOnUnload', async () => {
      const control = installFakeIndexedDb()

      const flushed = await flushDraftOnUnload({
        document: makeDoc(['a1']),
        nextRevision: 1,
        pendingAssets: new Map([['a1', makeAsset(5)]])
      })
      expect(flushed).toEqual({ ok: true, value: { revision: 1 } })
      expect(control.stores[DRAFTS_STORE_NAME]!.get(DRAFT_REVISION_KEY)).toBe(1)

      const cleared = await clearAllDraftData()
      expect(cleared).toEqual({ ok: true, value: { revision: 2 } })
      expect(control.stores[DRAFTS_STORE_NAME]!.has(CURRENT_DRAFT_KEY)).toBe(false)
      expect(control.stores[DRAFTS_STORE_NAME]!.get(DRAFT_REVISION_KEY)).toBe(2)
      expect(control.stores[ASSETS_STORE_NAME]!.size).toBe(0)
    })
  })
})
