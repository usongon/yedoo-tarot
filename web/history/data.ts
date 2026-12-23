/**
 * 历史快照在浏览器侧的归档/提升适配。
 *
 * 根据 actor 类型走本地 IndexedDB 或 `/history` API；读取前同步擦除墓碑，保存/提升时生成/提交 receipt。
 */

import type { Static } from '@sinclair/typebox'
import type { ChartReceipt, Receipt, Snapshot, SaveResult } from '../../contracts/history.js'
import type { EraseReceipt } from '../../contracts/erasure.js'
import type { ReadingView } from '../../contracts/models.js'
import type { routes } from '../../contracts/routes.js'
import { pathId, request } from '../api.js'
import { listLocal, putLocal } from '../storage/local.js'
import type { Owner } from '../storage/private.js'
import { synchronizeErasure } from '../storage/sync.js'

export type TarotSnapshot = Extract<Snapshot, { kind: 'tarot' }>
export type Promotion = Static<typeof routes.historyPromotion.schema.response[200]>
export const spreadNames: Record<string, string> = {
  single: '单张', three: '三张 · 现状', timeline: '三张 · 时间线',
  choice: '二选一', cross: '凯尔特十字',
}
export const snapshotId = (item: Snapshot) => item.kind === 'tarot' ? item.original.reading.id : item.chart.chartId
export const snapshotName = (item: Snapshot) => item.kind === 'chart'
  ? '八字 · ' + item.chart.referenceDay
  : item.original.reading.question || item.original.reading.cards.map(card => card.name).join('、') || '牌局'

/** 读取档案前尝试同步删除标记。同步失败时游客仍可浏览本地历史，账号则向上抛出错误。 */
export async function loadArchive(owner: Owner, current: () => boolean) {
  try {
    await synchronizeErasure(owner, () => request<EraseReceipt>('erasure'), async () => {}, { isCurrent: current })
  } catch (error) {
    if (owner.kind === 'account') throw error
  }
  return owner.kind === 'guest' ? listLocal(owner) : request<Snapshot[]>('history')
}

/** 向服务端获取牌局原文及对应回执，写入游客的本地历史。 */
export async function saveGuestReading(owner: Owner, id: string) {
  const receipt = await request<Receipt>('history/' + pathId(id) + '/receipt')
  return putLocal({ kind: 'tarot', ...receipt }, undefined, owner)
}

/** 游客保存到本地，账号提交当前牌局版本。是否自动保存由调用方决定。 */
export async function saveActiveReading(owner: Owner, reading: ReadingView) {
  if (owner.kind === 'guest') return saveGuestReading(owner, reading.id)
  return request<SaveResult>('history/' + pathId(reading.id) + '/save', {
    method: 'POST', body: { version: reading.version },
  })
}

/** 用预览中的版本与确认凭据提交保存请求。游客还需将返回的回执写入本地。 */
export async function promoteReading(owner: Owner, id: string, preview: Promotion, key: string) {
  const result = await request<SaveResult | Receipt>('history/' + pathId(id) + '/promote', {
    method: 'POST',
    key,
    body: { version: preview.version, confirmation: preview.confirmation },
  })
  if (owner.kind === 'guest' && 'receipt' in result) return putLocal({ kind: 'tarot', ...result }, undefined, owner)
  return 'saved' in result ? result : { saved: false } as const
}

export function claimable(item: Snapshot): Receipt | ChartReceipt | undefined {
  if (!item.receipt) return
  return item.kind === 'tarot'
    ? { original: item.original, receipt: item.receipt }
    : { ...item, receipt: item.receipt }
}
