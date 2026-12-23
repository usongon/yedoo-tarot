/**
 * 浏览器历史 IndexedDB 存储。
 *
 * 保存 tarot/chart 快照、游客 receipt、暂存 chart 收据与删除墓碑；按 actor 隔离命名空间，账号切换时清理。
 */

import type { EraseReceipt } from '../../contracts/erasure.js'
import type { Owner } from './private.js'
import { TypeCompiler } from '@sinclair/typebox/compiler'
import { Value } from '@sinclair/typebox/value'
import { ChartReceiptSchema, isSnapshot, unsaved, type ChartReceipt, type SaveResult, type Snapshot } from '../../contracts/history.js'

const databaseName = 'night-ferry-history'
const storeName = 'snapshots'

function snapshotKey(kind: Snapshot['kind'], id: string, owner?: Owner) {
  return owner ? [owner.kind, owner.id, kind, id] : [kind, id]
}

const tombstoneKey = (kind: Snapshot['kind'], id: string, owner?: Owner) => {
  if (kind === 'tarot' && owner) return [owner.kind, owner.id, 'erased', id]
  return owner ? [owner.kind, owner.id, 'erased', kind, id] : ['erased', kind, id]
}

const stagedChartKey = (owner: Owner, id: string) => [owner.kind, owner.id, 'staged-chart', id]
const receiptValidator = TypeCompiler.Compile(ChartReceiptSchema)

function isChartReceipt(value: unknown): value is ChartReceipt {
  return receiptValidator.Check(value) && value.version === value.chart.version
}

interface StagedChart {
  previousReceipt: string
  candidate: ChartReceipt
}

function stagedCandidate(value: unknown): value is StagedChart {
  return Boolean(value && typeof value === 'object' && 'previousReceipt' in value &&
    typeof value.previousReceipt === 'string' && 'candidate' in value && isChartReceipt(value.candidate) &&
    value.candidate.claim)
}

function open(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(databaseName, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(storeName)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
}

/**
 * 写入历史快照到 IndexedDB。
 *
 * 游客或未指定身份的塔罗快照必须带回执，账号塔罗快照可以省略。
 * 带 claim 的命盘回执需要先暂存，待服务端确认后再写入原盘。
 */
export async function putLocal(item: Snapshot, factory?: IDBFactory, owner?: Owner): Promise<SaveResult> {
  if (!isSnapshot(item) || (item.kind === 'tarot' && !item.receipt && owner?.kind !== 'account')) return unsaved
  if (item.kind === 'chart' && item.claim) return unsaved
  const id = item.kind === 'tarot' ? item.original.reading.id : item.chart.chartId
  const version = item.kind === 'tarot' ? item.original.reading.version : item.version
  try {
    const db = await open(factory ?? globalThis.indexedDB)
    try {
      return await new Promise<SaveResult>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite')
        let result: SaveResult = { saved: true }
        tx.oncomplete = () => resolve(result)
        tx.onabort = () => reject(tx.error)
        const store = tx.objectStore(storeName)
        const key = snapshotKey(item.kind, id, owner)
        const marker = store.get(tombstoneKey(item.kind, id, owner))
        marker.onsuccess = () => {
          if (marker.result) result = unsaved
        }
        const existing = store.get(key)
        existing.onsuccess = () => {
          if (!result.saved) return
          const previous: unknown = existing.result
          if (isChartReceipt(previous) && item.kind === 'chart' && owner?.kind !== 'account') {
            if (!Value.Equal(previous, item)) result = unsaved
            return
          }
          if (isSnapshot(previous)) {
            const previousVersion = previous.kind === 'tarot' ? previous.original.reading.version : previous.version
            const previousContent = previous.kind === 'tarot' ? previous.original : previous.chart
            const incomingContent = item.kind === 'tarot' ? item.original : item.chart
            if (previousVersion > version || (previousVersion === version && !Value.Equal(previousContent, incomingContent))) {
              result = unsaved
              return
            }
          }
          try {
            store.put(item, key)
          } catch {
            tx.abort()
          }
        }
      })
    } finally {
      db.close()
    }
  } catch {
    return unsaved
  }
}

export async function readLocal(kind: Snapshot['kind'], id: string, factory = globalThis.indexedDB, owner?: Owner): Promise<Snapshot | undefined> {
  const db = await open(factory)
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction(storeName, 'readonly').objectStore(storeName).get(snapshotKey(kind, id, owner))
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const item: unknown = request.result
        if (isSnapshot(item)) return resolve(item)
        // A damaged receipt must not make a validated visible original unreadable.
        if (item && typeof item === 'object' && 'kind' in item && item.kind === 'tarot' && 'original' in item) {
          const original = { kind: 'tarot', original: item.original }
          if (isSnapshot(original)) return resolve(original)
        }
        resolve(undefined)
      }
    })
  } finally {
    db.close()
  }
}

export async function stageGuestChartReceipt(owner: Owner, candidate: ChartReceipt, factory?: IDBFactory): Promise<SaveResult> {
  if (owner.kind !== 'guest' || !isChartReceipt(candidate) || !candidate.claim) return unsaved
  const id = candidate.chart.chartId
  const copyId = candidate.claim.id
  let saved = false
  try {
    await updateSnapshots(factory ?? globalThis.indexedDB, store => {
      const original = store.get(snapshotKey('chart', id, owner))
      const sourceErased = store.get(tombstoneKey('chart', id, owner))
      const copyErased = store.get(tombstoneKey('chart', copyId, owner))
      const pendingKey = stagedChartKey(owner, id)
      const pending = store.get(pendingKey)
      pending.onsuccess = () => {
        if (sourceErased.result || copyErased.result || !isChartReceipt(original.result) ||
            original.result.version + 1 !== candidate.version) return
        const entry = { previousReceipt: original.result.receipt, candidate }
        if (pending.result && !Value.Equal(pending.result, entry)) return
        try {
          if (!pending.result) store.put(entry, pendingKey)
          saved = true
        } catch {
          store.transaction.abort()
        }
      }
    })
    return saved ? { saved: true } : unsaved
  } catch {
    return unsaved
  }
}

export async function readStagedGuestChartReceipt(owner: Owner, id: string, factory = globalThis.indexedDB) {
  if (owner.kind !== 'guest') return undefined
  const db = await open(factory)
  try {
    return await new Promise<ChartReceipt | undefined>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly')
      const request = tx.objectStore(storeName).get(stagedChartKey(owner, id))
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(stagedCandidate(request.result) ? request.result.candidate : undefined)
    })
  } finally {
    db.close()
  }
}

type ReceiptAcknowledgement = 'accepted' | 'rejected' | 'retry'

export async function confirmGuestChartReceipt(owner: Owner, id: string,
  acknowledge: (receipt: ChartReceipt) => Promise<ReceiptAcknowledgement>, factory?: IDBFactory): Promise<SaveResult> {
  if (owner.kind !== 'guest') return unsaved
  try {
    const storage = factory ?? globalThis.indexedDB
    const attempted = await readStagedGuestChartReceipt(owner, id, storage)
    if (!attempted) return unsaved
    const result = await acknowledge(attempted)
    if (result !== 'accepted' && result !== 'rejected') return unsaved
    let saved = false
    await updateSnapshots(storage, store => {
      const originalKey = snapshotKey('chart', id, owner)
      const original = store.get(originalKey)
      const erased = store.get(tombstoneKey('chart', id, owner))
      const pendingKey = stagedChartKey(owner, id)
      const pending = store.get(pendingKey)
      pending.onsuccess = () => {
        if (erased.result) return
        if (isChartReceipt(original.result) && Value.Equal(original.result, attempted)) {
          saved = true
          return
        }
        if (!stagedCandidate(pending.result) || !Value.Equal(pending.result.candidate, attempted)) return
        if (result === 'accepted' && isChartReceipt(original.result) &&
            original.result.receipt === pending.result.previousReceipt) {
          try {
            store.put(attempted, originalKey)
            saved = true
          } catch {
            store.transaction.abort()
            return
          }
        }
        if (saved || result === 'rejected') store.delete(pendingKey)
      }
    })
    return saved ? { saved: true } : unsaved
  } catch {
    return unsaved
  }
}

/**
 * 把服务端 EraseReceipt 应用到本地历史存储。
 *
 * 记录删除标记并清理对应快照。若被删的是游客命盘分支，还要核对服务端的提交记录。
 * 只有服务端确认了同一候选回执、原盘未删除且旧回执仍匹配时，才用候选回执更新原盘。
 */
export async function applyLocalErasure(owner: Owner, receipt: EraseReceipt, factory = globalThis.indexedDB) {
  await updateSnapshots(factory, store => {
    const erasedCharts = new Set(receipt.tombstones.filter(marker => marker.kind === 'chart').map(marker => marker.id))
    for (const { kind, id } of receipt.tombstones) {
      if (kind !== 'reading' && kind !== 'chart') continue
      const localKind = kind === 'reading' ? 'tarot' : 'chart'
      store.put(true, tombstoneKey(localKind, id, owner))
      store.delete(snapshotKey(localKind, id, owner))
      if (owner.kind === 'guest') {
        if (kind === 'chart') store.delete(stagedChartKey(owner, id))
        store.put(true, tombstoneKey(localKind, id))
        store.delete(snapshotKey(localKind, id))
      }
    }
    if (owner.kind !== 'guest' || !erasedCharts.size) return
    const cursor = store.openCursor()
    cursor.onsuccess = () => {
      const entry = cursor.result
      if (!entry) return
      const key = entry.key
      const staged: unknown = entry.value
      if (Array.isArray(key) && key[0] === owner.kind && key[1] === owner.id && key[2] === 'staged-chart' &&
          stagedCandidate(staged)) {
        const { candidate } = staged
        const id = candidate.chart.chartId
        const copyId = candidate.claim!.id
        if (erasedCharts.has(copyId)) {
          const committed = receipt.committedChartReceipts?.some(marker => marker.id === id &&
            marker.branchId === copyId && marker.version === candidate.version && marker.receipt === candidate.receipt)
          if (!committed) entry.delete()
          else {
            const originalKey = snapshotKey('chart', id, owner)
            const marker = store.get(tombstoneKey('chart', id, owner))
            const original = store.get(originalKey)
            original.onsuccess = () => {
              if (!marker.result && isChartReceipt(original.result) && original.result.receipt === staged.previousReceipt) {
                store.put(candidate, originalKey)
              }
              store.delete(key)
            }
          }
        }
      }
      entry.continue()
    }
  })
}

/** 登出/账号切换时只删除该账号的 tarot/chart 快照；guest 数据与全局墓碑不受影响。 */
export async function clearAccountSnapshots(owner: Owner, factory = globalThis.indexedDB, keyRange = globalThis.IDBKeyRange) {
  if (owner.kind !== 'account') return
  await updateSnapshots(factory, store => {
    for (const kind of ['tarot', 'chart']) {
      store.delete(keyRange.bound(['account', owner.id, kind], ['account', owner.id, kind, []]))
    }
  })
}

async function updateSnapshots(factory: IDBFactory, update: (store: IDBObjectStore) => void) {
  const db = await open(factory)
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite')
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
      update(tx.objectStore(storeName))
    })
  } finally {
    db.close()
  }
}

export async function listLocal(owner: Owner, factory = globalThis.indexedDB): Promise<Snapshot[]> {
  const db = await open(factory)
  try {
    return await new Promise((resolve, reject) => {
      const store = db.transaction(storeName, 'readonly').objectStore(storeName)
      const bounds = IDBKeyRange.bound([owner.kind, owner.id], [owner.kind, owner.id, []])
      const query = store.getAll(bounds)
      query.onerror = () => reject(query.error)
      query.onsuccess = () => resolve(query.result.flatMap((item: unknown) => {
        if (isSnapshot(item)) return [item]
        if (item && typeof item === 'object' && 'kind' in item && item.kind === 'tarot' && 'original' in item) {
          const original = { kind: 'tarot', original: item.original }
          if (isSnapshot(original)) return [original]
        }
        return []
      }))
    })
  } finally {
    db.close()
  }
}
