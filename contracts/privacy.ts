/**
 * 手记、记忆、引用同意与隐私删除的共享契约。
 */

import { Type, type Static, type TSchema } from '@sinclair/typebox'

const id = Type.String({ pattern: '^[A-Za-z0-9_-]{1,128}$' })
export const version = Type.Integer({ minimum: 1, maximum: 4294967294 })
const text = Type.String({ minLength: 1, maxLength: 4000 })
const literal = Type.Literal
const object = <T extends Record<string, TSchema>>(properties: T) =>
  Type.Object(properties, { additionalProperties: false })

export const PrivateScopeSchema = object({ kind: Type.Union([literal('reading'), literal('chart')]), id })
export const JournalSchema = object({
  scope: Type.Union([PrivateScopeSchema, object({ kind: literal('personal') })]), kind: Type.Union([literal('journal'), literal('afterword')]), text,
})
export const MemorySchema = object({
  scope: Type.Union([PrivateScopeSchema, object({ kind: literal('personal') })]),
  mode: Type.Union([literal('once'), literal('continuous')]),
  text, trigger: Type.String({ minLength: 2, maxLength: 200 }),
  expiresAt: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z$' }),
  confirmed: literal(true),
})
export const JournalViewSchema = object({ ...JournalSchema.properties, id, version })
export const MemoryViewSchema = object({ ...MemorySchema.properties, id, version, consumed: Type.Boolean() })
const journalSync = { ...JournalSchema.properties, sync: literal(true) }
const memorySync = { ...MemorySchema.properties, sync: literal(true) }
export const JournalSyncSchema = object(journalSync)
export const JournalEditSchema = object({ ...journalSync, expectedVersion: version })
export const MemorySyncSchema = object(memorySync)
export const MemoryEditSchema = object({ ...memorySync, expectedVersion: version })
export const PrivacyDeleteSchema = object({ expectedVersion: version })
export const TurnTargetSchema = object({
  target: object({ kind: Type.Union([literal('reading'), literal('chart')]), id, version }), turn: id,
})
export const QuoteSchema = object({ id, version, text, local: Type.Optional(literal(true)) })
export const ShareQuotesSchema = object({
  ...TurnTargetSchema.properties, confirmed: literal(true),
  expectedGrantRevision: Type.Integer({ minimum: 0, maximum: 4294967294 }),
  quotes: Type.Array(QuoteSchema, { maxItems: 8 }),
})
export const ShareResultSchema = object({ grantRevision: version })
export const LocalWithdrawalSchema = object({ id, version })
export type Journal = Static<typeof JournalSchema>
export type Memory = Static<typeof MemorySchema>
export type JournalView = Static<typeof JournalViewSchema>
export type MemoryView = Static<typeof MemoryViewSchema>
export type TurnTarget = Static<typeof TurnTargetSchema>
export type Quote = Static<typeof QuoteSchema>

export function normalizedTopic(text: string) {
  return text.normalize('NFKC').toLowerCase().trim()
}

export function validTrigger(trigger: string) {
  const normalized = normalizedTopic(trigger)
  return [...normalized.matchAll(/[\p{L}\p{N}]/gu)].length >= 2
}

export function pausesMemory(text: string) {
  return /先不聊|不想聊|暂不|不谈|不聊|别聊|don.t (?:discuss|talk)|not now/u.test(normalizedTopic(text))
}

export function matchesMemory(memory: Memory, latestText: string, now: number) {
  const latest = normalizedTopic(latestText)
  const trigger = normalizedTopic(memory.trigger)
  if (!memory.confirmed || !(Date.parse(memory.expiresAt) > now) || !validTrigger(trigger) || pausesMemory(latest)) return false
  const index = latest.indexOf(trigger)
  if (index < 0) return false
  if (!/^[a-z0-9 ]+$/u.test(trigger)) return true
  return !/[a-z0-9]/u.test(latest[index - 1] ?? '') && !/[a-z0-9]/u.test(latest[index + trigger.length] ?? '')
}
