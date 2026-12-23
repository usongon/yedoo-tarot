/**
 * 删除预览、擦除范围与 `EraseReceipt` 的共享契约。
 */

import { Type, type Static } from '@sinclair/typebox'

const id = Type.String({ pattern: '^[A-Za-z0-9_-]{1,128}$' })
const kind = Type.Union([Type.Literal('session'), Type.Literal('reading'), Type.Literal('journal'), Type.Literal('memory'), Type.Literal('chart')])
const version = Type.Integer({ minimum: 1, maximum: 4294967295 })
const proof = Type.String({ pattern: '^[0-9a-f]{64}$' })
export const EraseRefSchema = Type.Object({ kind, id }, { additionalProperties: false })
const marker = Type.Object({ kind, id, version }, { additionalProperties: false })
export const EraseReceiptSchema = Type.Object({
  tombstones: Type.Array(marker),
  committedChartReceipts: Type.Optional(Type.Array(Type.Object({
    id, version, receipt: proof, branchId: id,
  }, { additionalProperties: false }))),
  detachedJournals: Type.Array(Type.Object({ id, version }, { additionalProperties: false })),
}, { additionalProperties: false })
export const DeletionScopeSchema = Type.Object({
  resource: marker, related: Type.Array(marker), retainableJournalIds: Type.Array(id), retainableChartIds: Type.Optional(Type.Array(id)), proof,
}, { additionalProperties: false })
export const EraseInputSchema = Type.Object({
  version, proof, retainJournalIds: Type.Array(id, { uniqueItems: true }),
  retainChartIds: Type.Optional(Type.Array(id, { uniqueItems: true })),
}, { additionalProperties: false })
export type EraseRef = Static<typeof EraseRefSchema>
export type EraseReceipt = Static<typeof EraseReceiptSchema>
export type DeletionScope = Static<typeof DeletionScopeSchema>
export type EraseChoice = Static<typeof EraseInputSchema> & { ref: EraseRef; key: string }
