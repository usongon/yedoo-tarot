/**
 * 浏览器私密记录 IndexedDB 存储。
 *
 * 保存手记、记忆、引用队列、暂停状态、同步偏好与擦除墓碑；与 history 存储共同构成账号切换时的本地状态。
 */

import type { EraseReceipt } from '../../contracts/erasure.js'
import { Value } from '@sinclair/typebox/value'
import { JournalSchema, MemorySchema, matchesMemory, type Journal, type Memory, type Quote, type TurnTarget } from '../../contracts/privacy.js'

export type Owner = { kind: 'guest' | 'account'; id: string }
type Bodies = { journal: Journal; memory: Memory }
type Kind = keyof Bodies
type RecordEntry<K extends Kind> = { id: string; version: number; body: Bodies[K] | null; consumed?: boolean }
type QuoteTarget = TurnTarget & { expectedGrantRevision: number }
type QueueEntry = QuoteTarget & { localRevision: number; quote: Quote & { local: true } }

const database = 'night-ferry-private'
const storeName = 'private-records'
type QuoteState = QuoteTarget & { localRevision: number }
type MemoryEvent = { id: string; target: TurnTarget; reservedUntil: number; visible: boolean }
type StoredMemory = RecordEntry<'memory'> & { event?: MemoryEvent }
type SelectedMemory = RecordEntry<'memory'> & { eventId?: string }
function sameTurn(first: TurnTarget, second: TurnTarget) {
  return first.turn === second.turn && Value.Equal(first.target, second.target)
}

type StoredQuote = QueueEntry & { expiresAt: number }
type Key = [Owner['kind'], string, Kind | 'queue' | 'preference' | 'pause' | 'quote-state' | 'memory-turn' | 'erased', string]

/**
 * 创建私密记录存储句柄。
 *
 * 所有 key 都带 owner 前缀，读写在一个 IndexedDB 事务内完成；`now` 可注入以测试 quote/memory 过期。
 * 这里不直接调用 API，同步与远端合并由 history 组件决定。
 */
export function createPrivateStorage(factory?: IDBFactory, keyRange?: typeof IDBKeyRange, now = Date.now) {
  async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore, finish: (result: T) => void) => void) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = (factory ?? globalThis.indexedDB).open(database, 1)
      request.onupgradeneeded = () => request.result.createObjectStore(storeName)
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result)
    })
    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(storeName, mode)
        let result: T
        transaction.oncomplete = () => resolve(result)
        transaction.onabort = () => reject(transaction.error ?? new Error('Private record changed'))
        work(transaction.objectStore(storeName), value => { result = value })
      })
    } finally {
      db.close()
    }
  }

  const key = (owner: Owner, kind: Key[2], id: string): Key => [owner.kind, owner.id, kind, id]
  const range = (owner: Owner, kind: Key[2]) =>
    (keyRange ?? globalThis.IDBKeyRange).bound([owner.kind, owner.id, kind], [owner.kind, owner.id, kind, []], false, true)

  function update<K extends Kind>(owner: Owner, kind: K, id: string, body: Bodies[K] | null, expectedVersion: number) {
    return run<RecordEntry<K>>('readwrite', (store, finish) => {
      const scope = body?.scope
      if (scope?.kind === 'reading' || scope?.kind === 'chart') {
        const barrier = store.get(key(owner, 'erased', scope.kind === 'chart' ? 'chart:' + scope.id : scope.id))
        barrier.onsuccess = () => { if (barrier.result) store.transaction.abort() }
      }
      const entryKey = key(owner, kind, id)
      const request = store.get(entryKey)
      request.onsuccess = () => {
        const previous: RecordEntry<K> | undefined = request.result
        if ((previous?.version ?? 0) !== expectedVersion || (previous && !previous.body) ||
            (previous?.consumed && body && 'mode' in body && body.mode === 'once')) {
          store.transaction.abort()
          return
        }
        const next = { id, version: expectedVersion + 1, body }
        store.put(next, entryKey)
        store.delete(key(owner, 'queue', id))
        finish(next)
      }
    })
  }

  function put<K extends Kind>(owner: Owner, kind: K, id: string, body: Bodies[K], expectedVersion: number) {
    if (!owner.id || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || !Value.Check(kind === 'journal' ? JournalSchema : MemorySchema, body)) {
      return Promise.reject(new TypeError('Invalid private record'))
    }
    return update(owner, kind, id, body, expectedVersion)
  }

  function remove(owner: Owner, kind: Kind, id: string, expectedVersion: number) {
    return update(owner, kind, id, null, expectedVersion)
  }

  function list<K extends Kind>(owner: Owner, kind: K) {
    return run<Array<RecordEntry<K>>>('readonly', (store, finish) => {
      const request = store.getAll(range(owner, kind))
      request.onsuccess = () => finish((request.result as Array<RecordEntry<K>>).filter(record => record.body))
    })
  }

  function compareQuoteTarget(current: QuoteTarget, previous: QuoteTarget) {
    if (current.target.version !== previous.target.version) return current.target.version - previous.target.version
    if (current.turn !== previous.turn) return -1
    return current.expectedGrantRevision - previous.expectedGrantRevision
  }

  function quoteState(owner: Owner, target: QuoteTarget) {
    return run<number | undefined>('readonly', (store, finish) => {
      const barrier = store.get(key(owner, 'erased', target.target.kind === 'chart' ? 'chart:' + target.target.id : target.target.id))
      const request = store.get(key(owner, 'quote-state', target.target.id))
      request.onsuccess = () => {
        if (barrier.result) return finish(undefined)
        const state: QuoteState | undefined = request.result
        const order = state ? compareQuoteTarget(target, state) : 1
        finish(order < 0 ? undefined : order === 0 ? state!.localRevision : 0)
      }
    })
  }

  function purgeQuotes(store: IDBObjectStore, owner: Owner, target: QuoteTarget, includeCurrent: boolean) {
    const request = store.openCursor(range(owner, 'queue'))
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return
      const entry = cursor.value as StoredQuote
      const order = compareQuoteTarget(entry, target)
      if (entry.target.id === target.target.id && (order < 0 || (includeCurrent && order === 0))) cursor.delete()
      cursor.continue()
    }
  }

  // The caller obtains a local revision when presenting the preview.
  function selectQuote(owner: Owner, id: string, version: number, text: string, target: QuoteTarget, expectedLocalRevision = 0) {
    return run<QueueEntry>('readwrite', (store, finish) => {
      const stateKey = key(owner, 'quote-state', target.target.id)
      const barrier = store.get(key(owner, 'erased', target.target.kind === 'chart' ? 'chart:' + target.target.id : target.target.id))
      barrier.onsuccess = () => { if (barrier.result) store.transaction.abort() }
      const stateRequest = store.get(stateKey)
      stateRequest.onsuccess = () => {
        const state: QuoteState | undefined = stateRequest.result
        const order = state ? compareQuoteTarget(target, state) : 1
        if (order < 0 || expectedLocalRevision !== (order === 0 ? state!.localRevision : 0)) {
          store.transaction.abort()
          return
        }
        const request = store.get(key(owner, 'journal', id))
        request.onsuccess = () => {
          const draft: RecordEntry<'journal'> | undefined = request.result
          if (!draft?.body || draft.version !== version || draft.body.scope.kind !== target.target.kind ||
              draft.body.scope.id !== target.target.id || !Number.isSafeInteger(target.expectedGrantRevision) ||
              target.expectedGrantRevision < 0 || !text.trim() || !draft.body.text.includes(text)) {
            store.transaction.abort()
            return
          }
          const localRevision = expectedLocalRevision + 1
          const entry: QueueEntry = { ...target, localRevision, quote: { id, version, text, local: true } }
          store.put({ ...target, localRevision }, stateKey)
          store.put({ ...entry, expiresAt: now() + 86_400_000 }, key(owner, 'queue', id))
          if (order > 0) purgeQuotes(store, owner, target, false)
          finish(entry)
        }
      }
    })
  }

  function pending(owner: Owner, target: QuoteTarget) {
    return run<QueueEntry[]>('readwrite', (store, finish) => {
      const latest = store.get(key(owner, 'quote-state', target.target.id))
      latest.onsuccess = () => {
        const state: QuoteState | undefined = latest.result
        const authorized = state && compareQuoteTarget(target, state) === 0
        const request = store.openCursor(range(owner, 'queue'))
        const entries: QueueEntry[] = []
        request.onsuccess = () => {
          const cursor = request.result
          if (!cursor) {
            finish(entries)
            return
          }
          const { expiresAt, ...entry } = cursor.value as StoredQuote
          if (!(expiresAt > now())) cursor.delete()
          else if (authorized && Value.Equal(entry.target, target.target) && compareQuoteTarget(entry, target) === 0) entries.push(entry)
          cursor.continue()
        }
      }
    })
  }

  // A local cancel advances the preview revision only. It does not imply a server write.
  function discardQuotes(owner: Owner, target: QuoteTarget, expectedLocalRevision: number) {
    return run<boolean>('readwrite', (store, finish) => {
      const stateKey = key(owner, 'quote-state', target.target.id)
      const barrier = store.get(key(owner, 'erased', target.target.kind === 'chart' ? 'chart:' + target.target.id : target.target.id))
      const request = store.get(stateKey)
      request.onsuccess = () => {
        if (barrier.result) return finish(false)
        const state: QuoteState | undefined = request.result
        const order = state ? compareQuoteTarget(target, state) : 1
        if (order < 0 || expectedLocalRevision !== (order === 0 ? state!.localRevision : 0)) return finish(false)
        store.put({ ...target, localRevision: expectedLocalRevision + 1 }, stateKey)
        purgeQuotes(store, owner, target, true)
        finish(true)
      }
    })
  }

  // A caller acknowledges the exact submitted selection after the server confirms it.
  function acknowledgeQuote(owner: Owner, entry: QueueEntry) {
    return run<boolean>('readwrite', (store, finish) => {
      const stateKey = key(owner, 'quote-state', entry.target.id)
      const request = store.get(stateKey)
      request.onsuccess = () => {
        const state: QuoteState | undefined = request.result
        if (!state || compareQuoteTarget(entry, state) !== 0 || state.localRevision !== entry.localRevision) return finish(false)
        const saved = store.get(key(owner, 'queue', entry.quote.id))
        saved.onsuccess = () => {
          const existing: StoredQuote | undefined = saved.result
          if (!existing || !Value.Equal(existing.quote, entry.quote) || existing.localRevision !== entry.localRevision) return finish(false)
          const next: QuoteState = {
            target: entry.target, turn: entry.turn, expectedGrantRevision: entry.expectedGrantRevision + 1, localRevision: 0,
          }
          store.put(next, stateKey)
          purgeQuotes(store, owner, next, false)
          finish(true)
        }
      }
    })
  }

  function pauseMemory(owner: Owner, target: TurnTarget) {
    return run<void>('readwrite', (store, finish) => {
      const barrier = store.get(key(owner, 'erased', target.target.kind === 'chart' ? 'chart:' + target.target.id : target.target.id))
      barrier.onsuccess = () => {
        if (!barrier.result) store.put(true, key(owner, 'pause', target.target.id))
      }
      const request = store.openCursor(range(owner, 'memory'))
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) return finish()
        const { event, ...memory } = cursor.value as StoredMemory
        if (event && !event.visible && event.target.target.id === target.target.id) cursor.update(memory)
        cursor.continue()
      }
    })
  }

  function updateEvent(owner: Owner, target: TurnTarget, eventId: string, action: 'display' | 'release' | 'ack', latestText = '') {
    return run<boolean>('readwrite', (store, finish) => {
      function write() {
        const request = store.openCursor(range(owner, 'memory'))
        request.onsuccess = () => {
          const cursor = request.result
          if (!cursor) return finish(false)
          const { event, ...memory } = cursor.value as StoredMemory
          if (event?.id !== eventId) return cursor.continue()
          if (!sameTurn(event.target, target) || memory.body?.mode !== 'once') return finish(false)
          if (action === 'ack') {
            if (!event.visible) return finish(false)
            cursor.update({ ...memory, event, consumed: true })
          } else if (action === 'release') {
            if (event.visible) return finish(false)
            cursor.update(memory)
          } else {
            if (event.visible || memory.consumed || event.reservedUntil <= now() || !matchesMemory(memory.body, latestText, now())) {
              return finish(false)
            }
            cursor.update({ ...memory, event: { ...event, visible: true } })
          }
          finish(true)
        }
      }
      if (action !== 'display') {
        write()
        return
      }
      const active = store.get(key(owner, 'memory-turn', target.target.id))
      active.onsuccess = () => {
        if (!active.result || !sameTurn(active.result as TurnTarget, target)) return finish(false)
        const pause = store.get(key(owner, 'pause', target.target.id))
        pause.onsuccess = () => {
          if (pause.result) return finish(false)
          write()
        }
      }
    })
  }

  function matchingMemories(owner: Owner, target: TurnTarget, latestText: string) {
    return run<SelectedMemory[]>('readwrite', (store, finish) => {
      const barrier = store.get(key(owner, 'erased', target.target.kind === 'chart' ? 'chart:' + target.target.id : target.target.id))
      barrier.onsuccess = () => {
        if (barrier.result) return finish([])
        matchActive()
      }
      function matchActive() {
        const turnKey = key(owner, 'memory-turn', target.target.id)
        const active = store.get(turnKey)
        active.onsuccess = () => {
          const previous: TurnTarget | undefined = active.result
          if (previous && target.target.version <= previous.target.version && !sameTurn(previous, target)) return finish([])
          store.put({ target: target.target, turn: target.turn }, turnKey)
          const pause = store.get(key(owner, 'pause', target.target.id))
          pause.onsuccess = () => {
            if (pause.result) return finish([])
            const request = store.openCursor(range(owner, 'memory'))
            const matches: SelectedMemory[] = []
            const timestamp = now()
            request.onsuccess = () => {
              const cursor = request.result
              if (!cursor) return finish(matches)
              const { event, ...memory } = cursor.value as StoredMemory
              const { body, consumed } = memory
              const superseded = event && !event.visible && event.target.target.id === target.target.id &&
                event.target.target.version < target.target.version
              if (superseded) cursor.update(memory)
              if (body && !consumed && ((target.target.kind === 'reading' && body.scope.kind === 'personal') ||
                  (body.scope.kind === target.target.kind && body.scope.id === target.target.id)) && matchesMemory(body, latestText, timestamp)) {
                if (body.mode === 'continuous') matches.push(memory)
                else if (!event?.visible) {
                  if (!event || event.reservedUntil <= timestamp || superseded) {
                    const id = globalThis.crypto.randomUUID()
                    cursor.update({ ...memory, event: { id, target, visible: false, reservedUntil: timestamp + 300_000 } })
                    matches.push({ ...memory, eventId: id })
                  } else if (sameTurn(event.target, target)) {
                    matches.push({ ...memory, eventId: event.id })
                  }
                }
              }
              cursor.continue()
            }
          }
        }
      }
    })
  }

  function setSync(owner: Owner, kind: Kind, enabled: boolean) {
    return run<void>('readwrite', (store, finish) => {
      store.put(owner.kind === 'account' && enabled, key(owner, 'preference', kind))
      finish()
    })
  }

  function getSync(owner: Owner, kind: Kind) {
    return run<boolean>('readonly', (store, finish) => {
      const request = store.get(key(owner, 'preference', kind))
      request.onsuccess = () => finish(owner.kind === 'account' && request.result === true)
    })
  }

  function applyErasure(owner: Owner, { tombstones, detachedJournals }: EraseReceipt, retainLocalJournalIds: readonly string[] = []) {
    const readingIds = new Set(tombstones.filter(marker => marker.kind === 'reading').map(marker => marker.id))
    const chartIds = new Set(tombstones.filter(marker => marker.kind === 'chart').map(marker => marker.id))
    const erasedSources = new Map(tombstones.map(marker => [marker.kind + ':' + marker.id, marker.version]))
    const detached = new Map(detachedJournals.map(marker => [marker.id, marker.version]))
    const retainedLocal = new Set(retainLocalJournalIds)
    return run<void>('readwrite', (store, finish) => {
      for (const id of readingIds) store.put(true, key(owner, 'erased', id))
      for (const id of chartIds) store.put(true, key(owner, 'erased', 'chart:' + id))
      for (const { kind, id, version } of tombstones) {
        if (kind !== 'journal' && kind !== 'memory') continue
        const recordKey = key(owner, kind, id)
        const request = store.get(recordKey)
        request.onsuccess = () => {
          const current = request.result as RecordEntry<typeof kind> | undefined
          store.put({ id, version: Math.max(version, current?.version ?? 0), body: null }, recordKey)
        }
      }
      sweep(owner, store, (kind, id, cursor) => {
        if (kind === 'queue') {
          const entry = cursor.value as StoredQuote
          if ((entry.target.kind === 'chart' ? chartIds : readingIds).has(entry.target.id) || erasedSources.has('journal:' + id) ||
              detached.has(id) || retainedLocal.has(id)) cursor.delete()
        } else if (kind === 'journal' || kind === 'memory') {
          const record = cursor.value as RecordEntry<typeof kind> & { event?: MemoryEvent }
          const scope = record.body?.scope
          if (erasedSources.has(kind + ':' + id)) return
          if ((scope?.kind === 'reading' && readingIds.has(scope.id)) || (scope?.kind === 'chart' && chartIds.has(scope.id))) {
            const version = kind === 'journal' ? detached.get(id) ?? (retainedLocal.has(id) ? record.version + 1 : undefined) : undefined
            cursor.update({
              id, version: Math.max(record.version + 1, version ?? 0),
              body: version ? { ...record.body, scope: { kind: 'personal' } } : null,
            })
          } else if (record.event && (record.event.target.target.kind === 'chart' ? chartIds : readingIds).has(record.event.target.target.id)) {
            const { event, ...entry } = record
            cursor.update({ ...entry, consumed: record.consumed || event.visible })
          }
        } else if ((readingIds.has(id) || chartIds.has(id)) && (kind === 'quote-state' || kind === 'memory-turn' || kind === 'pause')) {
          cursor.delete()
        }
      }, finish)
    })
  }

  function sweep(owner: Owner, store: IDBObjectStore, visit: (kind: Key[2], id: string, cursor: IDBCursorWithValue) => void, finish: () => void) {
    const bounds = (keyRange ?? globalThis.IDBKeyRange).bound([owner.kind, owner.id], [owner.kind, owner.id, []])
    const request = store.openCursor(bounds)
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return finish()
      const [, , kind, id] = cursor.key as Key
      visit(kind, id, cursor)
      cursor.continue()
    }
  }

  function clearTransient(owner: Owner) {
    return run<void>('readwrite', (store, finish) => {
      sweep(owner, store, (kind, _id, cursor) => {
        if (kind === 'queue' || kind === 'quote-state' || kind === 'preference' ||
            kind === 'memory-turn' || kind === 'pause') cursor.delete()
        else if (kind === 'memory') {
          const { event, ...memory } = cursor.value as StoredMemory
          if (event) cursor.update({ ...memory, consumed: memory.consumed || event.visible })
        }
      }, finish)
    })
  }

  return {
    applyErasure, clearTransient, put, remove, list, selectQuote, quoteState, pending, discardQuotes, acknowledgeQuote, pauseMemory, matchingMemories, setSync, getSync,
    markLocalMemoryVisible: (owner: Owner, target: TurnTarget, eventId: string, latestText: string) =>
      updateEvent(owner, target, eventId, 'display', latestText),
    releaseLocalMemory: (owner: Owner, target: TurnTarget, eventId: string) =>
      updateEvent(owner, target, eventId, 'release'),
    acknowledgeLocalMemory: (owner: Owner, target: TurnTarget, eventId: string) =>
      updateEvent(owner, target, eventId, 'ack'),
  }
}
