/**
 * 历史快照、游客 receipt、保存与提升（promote）的共享契约。
 */

import { Type, type Static } from '@sinclair/typebox'
import { TypeCompiler } from '@sinclair/typebox/compiler'
import { ChartViewSchema, ReadingRecoveryViewSchema, isReadingView } from './models.js'

const closed = { additionalProperties: false } as const
const version = Type.Integer({ minimum: 1, maximum: 4294967295 })
export const receiptPattern = '^v1[.][A-Za-z0-9_-]{1,64}[.][A-Za-z0-9_-]{16}[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]{22}$'
export const ReceiptSchema = Type.String({ pattern: receiptPattern, maxLength: 4096 })
export const GuestReadingSchema = Type.Object({
  receipt: ReceiptSchema,
  original: ReadingRecoveryViewSchema,
}, closed)
const chartClaim = Type.Object({ id: Type.String({ pattern: '^[A-Za-z0-9_-]{1,128}$' }), version }, closed)
export const ChartReceiptSchema = Type.Object({
  kind: Type.Literal('chart'), version, chart: ChartViewSchema,
  receipt: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  claim: Type.Optional(chartClaim),
}, closed)
export type ChartReceipt = Static<typeof ChartReceiptSchema>
export const SnapshotSchema = Type.Union([
  Type.Object({
    kind: Type.Literal('tarot'),
    original: ReadingRecoveryViewSchema,
    receipt: Type.Optional(ReceiptSchema),
  }, closed),
  Type.Object({ kind: Type.Literal('chart'), version, chart: ChartViewSchema, receipt: Type.Optional(ChartReceiptSchema.properties.receipt), claim: Type.Optional(chartClaim) }, closed),
])
export const historyTemporaryNotice = '这次的进度和新解读不会写回原记录'
const confirmation = Type.String({ pattern: '^[0-9a-f]{64}$' })
export const PromotionInputSchema = Type.Object({ version, confirmation }, closed)
export const PromotionPreviewSchema = Type.Object({
  version, confirmation,
  sourceId: Type.String({ minLength: 1 }),
  sourceVersion: version,
  snapshot: SnapshotSchema,
}, closed)
export const SaveInputSchema = Type.Object({ version }, closed)
export const SaveResultSchema = Type.Union([
  Type.Object({ saved: Type.Literal(true) }, closed),
  Type.Object({ saved: Type.Literal(false), message: Type.Literal('尚未保存') }, closed),
])

export type Snapshot = Static<typeof SnapshotSchema>
export type SaveResult = Static<typeof SaveResultSchema>
export type Receipt = Static<typeof GuestReadingSchema>

export const unsaved = { saved: false, message: '尚未保存' } as const
const snapshotValidator = TypeCompiler.Compile(SnapshotSchema)

export function isSnapshot(item: unknown): item is Snapshot {
  return snapshotValidator.Check(item) && (item.kind === 'chart' ? item.version === item.chart.version : isReadingView(item.original.reading))
}
