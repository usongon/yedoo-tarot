/**
 * 隐私引用与记忆授权。
 *
 * 手记摘录需要按回合确认。账号记忆按触发条件、作用范围、有效期和暂停状态筛选。
 */

import { Value } from '@sinclair/typebox/value'

import { randomUUID } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import { matchesMemory, pausesMemory, type Quote, type ShareQuotesSchema, type TurnTarget } from '../../contracts/privacy.js'
import type { Static } from '@sinclair/typebox'
import type { Tx } from '../../db/client.js'
import { IdentityError, type ResourceRef } from '../identity/guard.js'
import type { Actor } from '../identity/session.js'
import { SessionError } from '../table/errors.js'
import { activeTarget, createSourceStore, invalidateQuotes, lockPrivacy, scopeAllowed, sourceRow, type SourceKind, type SourceRow } from './journal.js'

export type TurnId = string
/** 引用绑定来源类型、ID 和版本。按回合授权的手记摘录还可携带 grantId。 */
export interface PrivacyRef { kind: SourceKind; id: string; version: number; grantId?: string }
/** 一条已授权的上下文文本及其来源/可见事件 ID。 */
export interface ContextLine { text: string; source: PrivacyRef; eventId?: string }
/** 本轮允许进入模型的引用与记忆；由 collect 阶段按授权与可见性过滤后给出。 */
export interface AllowedContext { quotes: ContextLine[]; memories: ContextLine[] }
/** 解读分段关联的来源，供恢复和展示时检查可见性。 */
export interface DerivedSegment { readonly references: readonly PrivacyRef[] }

interface ConsentRow extends RowDataPacket { quotes: Quote[]; grant_id: string | null; grant_revision: number }
interface EventRow extends RowDataPacket {
  target_kind: 'chart' | 'reading'
  reading_id: string
  turn_id: string
  reading_version: number
  memory_id: string
  source_version: number
  visible: number
  acknowledged: number
}

const eligibleDelivery = `((j.status = 'complete' AND j.durable AND d.official) OR
  (j.status IN ('running','reconciling','complete') AND j.expires_ms > ?))`

const activeDelivery = `SELECT d.event_id FROM interpretation_deliveries d JOIN interpretation_jobs j
  ON j.id = d.job_id AND j.attempt = d.attempt WHERE NOT j.disposed
    AND ${eligibleDelivery}`

/**
 * 创建隐私/记忆服务（绑定到调用方事务）。
 *
 * share 保存本轮摘录并推进授权版本，collect 筛选可用摘录与记忆。
 * 一次性记忆通过事件预留，ackShown 记录已展示状态，避免重复使用。
 */
export function createPrivacyService(tx: Tx, now: () => number = Date.now) {
  const sources = createSourceStore(tx, now)

  async function share(actor: Actor, input: Static<typeof ShareQuotesSchema>) {
    await lockPrivacy(tx, actor)
    const reading = await activeTarget(tx, actor, input, now)
    if (input.target.kind === 'chart') await scopeAllowed(tx, actor, input.target, now)
    if (!input.confirmed) throw new SessionError(422)
    const [[existing]] = await tx.execute<ConsentRow[]>(
      'SELECT quotes, grant_revision FROM privacy_turns WHERE reading_id = ? AND turn_id = ?', [input.target.id, input.turn])
    const revision = existing?.grant_revision ?? 0
    const replay = revision === input.expectedGrantRevision + 1 && Value.Equal(existing?.quotes, input.quotes)
    if (!replay && revision !== input.expectedGrantRevision) throw new SessionError(409)
    for (const quote of input.quotes) {
      if (!quote.text.trim()) throw new SessionError(422)
      if (quote.local) {
        const previous = await sourceRow(tx, actor, 'local-journal', quote.id)
        if (previous && (previous.version > quote.version || previous.body?.scope.kind !== input.target.kind ||
            previous.body.scope.id !== input.target.id)) {
          throw new SessionError(409)
        }
        if (!previous || previous.version < quote.version) {
          if (replay) throw new SessionError(409)
          // A marker records the source scope. Only the exact excerpt enters the turn.
          const marker = { scope: { kind: input.target.kind, id: input.target.id } }
          await tx.execute(`
            INSERT INTO privacy_sources (actor_id, kind, id, version, body) VALUES (?, 'local-journal', ?, ?, ?)
            ON DUPLICATE KEY UPDATE version = ?, body = ?
          `,
          [actor.id, quote.id, quote.version, JSON.stringify(marker), quote.version, JSON.stringify(marker)])
        }
      } else {
        const record = await sources.get(actor, 'journal', quote.id)
        if (record.scope.kind !== input.target.kind || record.scope.id !== input.target.id) throw new IdentityError(404)
        if (record.version !== quote.version) throw new SessionError(409)
        if (!record.text.includes(quote.text)) throw new SessionError(422)
      }
    }
    if (replay) return { grantRevision: revision }
    const quotes = JSON.stringify(input.quotes)
    const grant = input.quotes.length ? randomUUID() : null
    const expiry = Math.min(reading.expires_ms, now() + 86_400_000)
    const grantRevision = revision + 1
    await tx.execute(`
      INSERT INTO privacy_turns (reading_id, turn_id, quotes, grant_id, expires_ms, grant_revision) VALUES (?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE quotes = ?, grant_id = ?, expires_ms = ?, grant_revision = ?
    `, [input.target.id, input.turn, quotes, grant, expiry, grantRevision, quotes, grant, expiry, grantRevision])
    return { grantRevision }
  }

  async function withdrawLocalJournal(actor: Actor, id: string, version: number) {
    await lockPrivacy(tx, actor)
    const row = await sourceRow(tx, actor, 'local-journal', id)
    if (row && row.version > version) return
    await tx.execute(`
      INSERT INTO privacy_sources (actor_id, kind, id, version, body) VALUES (?, 'local-journal', ?, ?, NULL)
      ON DUPLICATE KEY UPDATE version = ?, body = NULL
    `, [actor.id, id, version, version])
    await invalidateQuotes(tx, actor, id, true)
  }

  async function pause(actor: Actor, target: TurnTarget) {
    await lockPrivacy(tx, actor)
    const row = await activeTarget(tx, actor, target, now)
    if (row.private) throw new IdentityError(404)
    await tx.execute(`
      INSERT INTO privacy_turns (reading_id, turn_id, quotes, paused, expires_ms) VALUES (?, ?, JSON_ARRAY(), TRUE, ?)
      ON DUPLICATE KEY UPDATE paused = TRUE
    `, [target.target.id, target.turn, row.expires_ms])
  }

  async function validReference(actor: Actor, ref: PrivacyRef, target: TurnTarget) {
    const row = await sourceRow(tx, actor, ref.kind, ref.id)
    if (!row?.body || row.version !== ref.version) return false
    if (ref.kind !== 'memory') {
      if (!ref.grantId) return false
      const [[grant]] = await tx.execute<ConsentRow[]>(`
        SELECT c.quotes FROM privacy_turns c
        JOIN actor_resources r ON r.id = c.reading_id AND r.kind = ? AND NOT r.deleted
        WHERE c.grant_id = ? AND c.expires_ms > ? AND r.actor_id = ? AND c.reading_id = ? AND c.turn_id = ?
      `, [target.target.kind, ref.grantId, now(), actor.id, target.target.id, target.turn])
      if (!grant?.quotes.some(quote => quote.id === ref.id && quote.version === ref.version &&
          Boolean(quote.local) === (ref.kind === 'local-journal'))) return false
    }
    if ((ref.kind !== 'memory' || target.target.kind === 'chart') &&
        (row.body.scope.kind !== target.target.kind || row.body.scope.id !== target.target.id)) return false
    try {
      await scopeAllowed(tx, actor, row.body.scope, now)
      return true
    } catch (error) {
      if (error instanceof IdentityError && error.statusCode === 404) return false
      throw error
    }
  }

  async function contextFor(actor: Actor, ref: ResourceRef, turn: TurnId, latestText?: string): Promise<AllowedContext> {
    if ((ref.kind !== 'reading' && ref.kind !== 'chart') || ref.version === undefined) throw new IdentityError(404)
    return collect(actor, { target: { kind: ref.kind, id: ref.id, version: ref.version }, turn }, latestText, true)
  }

  async function collect(actor: Actor, target: TurnTarget, latestText: string | undefined, issue: boolean): Promise<AllowedContext> {
    await lockPrivacy(tx, actor)
    const { target: ref, turn } = target
    const row = await activeTarget(tx, actor, target, now)
    const context: AllowedContext = { quotes: [], memories: [] }
    if (row.private) return context
    const [[consent]] = await tx.execute<ConsentRow[]>(
      'SELECT quotes, grant_id FROM privacy_turns WHERE reading_id = ? AND turn_id = ? AND expires_ms > ?', [ref.id, turn, now()])
    for (const quote of consent?.quotes ?? []) {
      const source: PrivacyRef = { kind: quote.local ? 'local-journal' : 'journal', id: quote.id, version: quote.version, ...(consent?.grant_id && { grantId: consent.grant_id }) }
      if (await validReference(actor, source, target)) context.quotes.push({ text: quote.text, source })
    }
    const [[answer]] = ref.kind === 'reading' && row.revision > 1 && latestText === undefined
      ? await tx.execute<(RowDataPacket & { answer: string | null })[]>(
        'SELECT answer FROM table_reading_turns WHERE reading_id = ? AND revision = ?', [ref.id, row.revision])
      : [[]]
    const candidate = latestText ?? (row.revision === 1 ? row.snapshot.question : answer?.answer) ?? ''
    if (actor.kind !== 'account') return context
    if (pausesMemory(candidate)) {
      if (issue) await pause(actor, target)
      return context
    }
    if (await paused(ref.id)) return context
    for (const memory of await sources.list(actor, 'memory')) {
      if (memory.consumed || !matchesMemory(memory, candidate, now()) ||
          ((ref.kind === 'chart' || memory.scope.kind !== 'personal') &&
            (memory.scope.kind !== ref.kind || memory.scope.id !== ref.id))) continue
      const source: PrivacyRef = { kind: 'memory', id: memory.id, version: memory.version }
      if (memory.mode === 'continuous') {
        context.memories.push({ text: memory.text, source })
        continue
      }
      const event = await reserveEvent(actor, target, memory.id, memory.version, issue)
      // A visible event is recovered from its persisted output by the future renderer.
      if (event && !event.visible) context.memories.push({ text: memory.text, source, eventId: event.id })
    }
    return context
  }

  async function reserveEvent(actor: Actor, target: TurnTarget, memoryId: string, version: number, issue: boolean) {
    const [[event]] = await tx.execute<(EventRow & { id: string })[]>(`
      SELECT e.id, e.reading_id, e.turn_id, e.reading_version, e.visible, pin.event_id IS NOT NULL AS pinned
      FROM privacy_events e
      LEFT JOIN (${activeDelivery}) pin ON pin.event_id = e.id
      LEFT JOIN table_readings t ON t.id = e.reading_id
      LEFT JOIN chart_records c ON c.id = e.reading_id
      LEFT JOIN actor_resources r ON r.id = e.reading_id AND r.kind IN ('reading', 'chart')
      WHERE e.actor_id = ? AND e.memory_id = ? AND e.source_version = ?
      AND (e.visible OR pin.event_id IS NOT NULL OR (
        e.turn_id = COALESCE(t.current_turn, c.turn_id) AND e.reading_version = r.version
        AND COALESCE(t.expires_ms, c.expires_ms, 9007199254740991) > ? AND NOT r.deleted
        AND NOT EXISTS (SELECT 1 FROM privacy_turns p WHERE p.reading_id = e.reading_id AND p.paused)
      ))
      LIMIT 1
    `, [now(), actor.id, memoryId, version, now()])
    if (event) {
      if (event.pinned && issue) return undefined
      return event.reading_id === target.target.id && event.reading_version === target.target.version &&
        event.turn_id === target.turn ? event : undefined
    }
    if (!issue) return undefined
    // A completed interpretation can advance the revision without changing the
    // turn token. Retire the unused reservation before creating its successor.
    await tx.execute(`DELETE e FROM privacy_events e LEFT JOIN (${activeDelivery}) pin ON pin.event_id = e.id
      WHERE e.actor_id = ? AND e.reading_id = ? AND e.turn_id = ? AND e.reading_version <> ?
        AND e.memory_id = ? AND e.source_version = ? AND NOT e.visible AND pin.event_id IS NULL`,
      [now(), actor.id, target.target.id, target.turn, target.target.version, memoryId, version])
    const id = randomUUID()
    await tx.execute(`
      INSERT INTO privacy_events (actor_id, id, reading_id, turn_id, reading_version, memory_id, source_version)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [actor.id, id, target.target.id, target.turn, target.target.version, memoryId, version])
    return { id, visible: 0 }
  }

  async function eventFor(actor: Actor, eventId: string, expected?: TurnTarget) {
    const [[event]] = await tx.execute<EventRow[]>(`
      SELECT r.kind AS target_kind, e.reading_id, e.turn_id, e.reading_version, CONVERT(e.memory_id USING ascii) AS memory_id,
        e.source_version, e.visible, e.acknowledged
      FROM privacy_events e JOIN actor_resources r ON r.id = e.reading_id AND r.actor_id = e.actor_id
        AND r.kind IN ('reading', 'chart') AND NOT r.deleted WHERE e.id = ? AND e.actor_id = ?
    `, [eventId, actor.id])
    if (!event || (expected && (event.target_kind !== expected.target.kind || event.reading_id !== expected.target.id || event.reading_version !== expected.target.version ||
        event.turn_id !== expected.turn))) throw new IdentityError(404)
    return event
  }

  async function paused(readingId: string) {
    const [[row]] = await tx.execute<RowDataPacket[]>(
      'SELECT 1 FROM privacy_turns WHERE reading_id = ? AND paused LIMIT 1', [readingId])
    return Boolean(row)
  }

  async function markVisible(actor: Actor, eventId: string, latestText?: string) {
    await lockPrivacy(tx, actor)
    const event = await eventFor(actor, eventId)
    const target: TurnTarget = {
      target: { kind: event.target_kind, id: event.reading_id, version: event.reading_version }, turn: event.turn_id,
    }
    const authorized = await currentAuthorization(actor, target, latestText)
    if (!authorized?.memories.some(line => line.eventId === eventId)) return false
    await tx.execute('UPDATE privacy_events SET visible = TRUE WHERE id = ?', [eventId])
    return true
  }

  async function releaseUnshown(actor: Actor, eventId: string) {
    await lockPrivacy(tx, actor)
    await tx.execute(`DELETE e FROM privacy_events e LEFT JOIN (${activeDelivery}) pin ON pin.event_id = e.id
      WHERE e.id = ? AND e.actor_id = ? AND NOT e.visible AND pin.event_id IS NULL`, [now(), eventId, actor.id])
  }

  async function ackShown(actor: Actor, eventId: string, expected?: TurnTarget) {
    await lockPrivacy(tx, actor)
    const event = await eventFor(actor, eventId, expected)
    if (event.acknowledged) return
    if (!event.visible) {
      const [[pin]] = await tx.execute<RowDataPacket[]>(`
        SELECT d.official, j.status, j.durable, j.authorized_refs, j.input_body FROM interpretation_deliveries d
        JOIN interpretation_jobs j ON j.id = d.job_id AND j.attempt = d.attempt
        WHERE d.event_id = ? AND j.actor_id = ? AND NOT j.disposed AND
          ${eligibleDelivery} LIMIT 1
      `, [eventId, actor.id, now()])
      if (!pin) throw new SessionError(409)
      const target: TurnTarget = { target: { kind: event.target_kind, id: event.reading_id, version: event.reading_version }, turn: event.turn_id }
      const allowed = pin.status === 'complete'
        ? (pin.durable && pin.official) || await canRecoverOutput(actor, target, pin.authorized_refs ?? [])
        : await validateFrozenOutput(actor, target, pin.authorized_refs ?? [], [eventId], pin.input_body?.answer)
      if (!allowed) throw new SessionError(409)
    }
    await tx.execute("UPDATE privacy_sources SET consumed = TRUE WHERE actor_id = ? AND kind = 'memory' AND id = ? AND version = ?",
      [actor.id, event.memory_id, event.source_version])
    await tx.execute('UPDATE privacy_events SET visible = TRUE, acknowledged = TRUE WHERE id = ?', [eventId])
  }

  async function currentAuthorization(actor: Actor, target: TurnTarget | undefined, latestText?: string) {
    if (!target) return undefined
    try {
      return await collect(actor, target, latestText, false)
    } catch (error) {
      if (error instanceof IdentityError || error instanceof SessionError) return undefined
      throw error
    }
  }

  function authorizedRefs(context: AllowedContext, references: readonly PrivacyRef[]) {
    const sources = [...context.quotes, ...context.memories]
    return references.every(ref => sources.some(line => Value.Equal(ref, line.source)))
  }

  async function canOutput(actor: Actor, target: TurnTarget, references: readonly PrivacyRef[], latestText?: string) {
    const authorized = await currentAuthorization(actor, target, latestText)
    return authorized !== undefined && authorizedRefs(authorized, references)
  }

  async function canRecoverOutput(actor: Actor, target: TurnTarget, lines: readonly { source: PrivacyRef }[]) {
    await lockPrivacy(tx, actor)
    for (const { source } of lines) {
      if (!await validReference(actor, source, target)) return false
      if (source.kind === 'memory') {
        if (await paused(target.target.id)) return false
        const memory = await sources.get(actor, 'memory', source.id)
        if (!memory.confirmed || Date.parse(memory.expiresAt) <= now()) return false
      }
    }
    return true
  }

  // A live job can finish using its own already-visible reservation. New
  // prompts still go through collect, which never reissues that memory.
  async function validateFrozenOutput(actor: Actor, target: TurnTarget,
    lines: readonly { source: PrivacyRef; eventId?: string }[],
    visibleEventIds: readonly string[], latestText?: string,
  ) {
    const authorized = await currentAuthorization(actor, target, latestText)
    if (!authorized) return false
    for (const id of visibleEventIds) {
      if (!lines.some(line => line.eventId === id)) return false
    }
    for (const line of lines) {
      if (!line.eventId) {
        if (!authorizedRefs(authorized, [line.source])) return false
        continue
      }
      try {
        const event = await eventFor(actor, line.eventId, target)
        if (line.source.kind !== 'memory' || event.memory_id !== line.source.id ||
            event.source_version !== line.source.version) return false
        if (event.visible) {
          if (await paused(target.target.id) || !await validReference(actor, line.source, target)) return false
          const memory = await sources.get(actor, 'memory', line.source.id)
          if (memory.mode !== 'once' || !memory.confirmed || Date.parse(memory.expiresAt) <= now() ||
              (latestText !== undefined && !matchesMemory(memory, latestText, now()))) return false
        } else if (!authorized.memories.some(current => current.eventId === line.eventId &&
            Value.Equal(current.source, line.source))) return false
      } catch (error) {
        if (error instanceof IdentityError || error instanceof SessionError) return false
        throw error
      }
    }
    return true
  }

  async function filterSegments<T extends DerivedSegment>(actor: Actor, segments: readonly T[], target: TurnTarget, latestText?: string): Promise<T[]> {
    const authorized = await currentAuthorization(actor, target, latestText)
    return authorized ? segments.filter(segment => authorizedRefs(authorized, segment.references)) : []
  }

  return {
    sources, share, withdrawLocalJournal, pause, contextFor, markVisible, releaseUnshown, ackShown, canOutput, filterSegments,
    validateFrozenOutput, canRecoverOutput,
    revoke: (actor: Actor, memoryId: string) => sources.remove(actor, 'memory', memoryId),
  }
}
