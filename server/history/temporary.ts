/**
 * 临时/私密 reading 与 fork 管理。
 *
 * 管理私密牌局的预览和保存，记录临时分支来源。另提供命盘初读的选择和版本检查。
 */

import { lockActor } from '../identity/guard.js'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import type { Receipt, SaveResult, Snapshot } from '../../contracts/history.js'
import type { ReadingRecoveryView } from '../../contracts/models.js'
import { commandDigest, once, type Tx } from '../../db/client.js'
import { assertOwner, IdentityError, registerResource, updateResource } from '../identity/guard.js'
import type { Actor } from '../identity/session.js'
import { disposeSupersededJobs } from '../jobs/disposal.js'
import { SessionError } from '../table/errors.js'
import type { createReadingService } from '../table/reveal.js'
import type { createSessionService } from '../table/session.js'
import { getContinuation, getSaved, saveSnapshot, type Continuation } from './snapshots.js'

/** 未保存的临时 reading/chart 的默认过期时间（24 小时）；测试可用注入时钟验证。 */
export const temporaryLifetime = 24 * 60 * 60 * 1000

/** 从已保存快照派生出的临时分支描述；sourceId/sourceVersion 指回原资源，用于合并与擦除范围。 */
export interface TemporaryCopy {
  id: string
  sourceId: string
  sourceVersion: number
  snapshot: Snapshot
  expiresAt: number
}

/** 复制快照并分配新 ID，保留来源 ID 与版本。塔罗分支还会移除原回执。 */
export function branch(source: Snapshot, now: Date): TemporaryCopy {
  const id = randomUUID()
  const snapshot = structuredClone(source)
  const expiresAt = now.getTime() + temporaryLifetime
  if (snapshot.kind === 'chart') {
    const sourceId = snapshot.chart.chartId
    snapshot.chart.chartId = id
    return { id, sourceId, sourceVersion: snapshot.version, snapshot, expiresAt }
  }
  const sourceId = snapshot.original.reading.id
  snapshot.original.reading.id = id
  delete snapshot.receipt
  return { id, sourceId, sourceVersion: snapshot.original.reading.version, snapshot, expiresAt }
}

/** 把 reading 标记为不归档的私密副本（history_private）；幂等写入。 */
export async function markPrivate(tx: Tx, id: string): Promise<void> {
  await tx.execute(`
    INSERT INTO history_private (reading_id) VALUES (?)
    ON DUPLICATE KEY UPDATE reading_id = history_private.reading_id
  `, [id])
}

/** 核验牌局归属后，锁定并检查 history_private 中的标记。 */
export async function isPrivate(tx: Tx, actor: Actor, id: string): Promise<boolean> {
  await assertOwner(tx, actor, { kind: 'reading', id })
  const [[row]] = await tx.execute<RowDataPacket[]>(
    'SELECT reading_id FROM history_private WHERE reading_id = ? FOR UPDATE', [id])
  return Boolean(row)
}

interface ForkRow extends RowDataPacket {
  guest_confirmed: number
  source_id: string
  source_version: number
}

/** 读取临时分支的来源、版本及游客确认状态。没有分支记录时返回 undefined。 */
export async function getFork(tx: Tx, id: string) {
  const [[row]] = await tx.execute<ForkRow[]>(
    'SELECT source_id, source_version, guest_confirmed FROM history_temporary WHERE reading_id = ?', [id])
  return row
}

/** 锁定 actor_resources 中的牌局版本，缺失或版本不一致时返回 409。 */
export async function assertReadingVersion(tx: Tx, id: string, version: number) {
  const [[resource]] = await tx.execute<RowDataPacket[]>(
    "SELECT version FROM actor_resources WHERE kind = 'reading' AND id = ? FOR UPDATE", [id])
  if (resource?.version !== version) throw new SessionError(409)
}

/**
 * 创建临时副本/私密分支服务。
 *
 * privateCopy 从快照派生临时牌局。preview 提供确认凭据，promote 复核版本后保存。
 * 游客获得新的回执，账号分支则写回来源牌局。
 */
export function createTemporaryHistory(
  readings: ReturnType<typeof createReadingService>,
  resolveChoices: ReturnType<typeof createSessionService>['resolveChoices'],
  commandKey: Buffer,
  now: () => number,
  restoreTemporary: (tx: Tx, original: ReadingRecoveryView, continuation: Continuation, now: number, sessionId?: string) => Promise<void>,
  restoreAnswers: (tx: Tx, original: ReadingRecoveryView) => Promise<void>,
  issueReceipt: (tx: Tx, actor: Actor, id: string) => Promise<Receipt>,
) {
  async function privateCopy(tx: Tx, actor: Actor, sourceId: string, guestSource?: {
    original: ReadingRecoveryView
    continuation: Continuation
  }) {
    await lockActor(tx, actor)
    await assertOwner(tx, actor, { kind: 'reading', id: sourceId })
    const source = actor.kind === 'guest'
      ? guestSource ?? {
        original: await readings.getReading(tx, actor, sourceId),
        continuation: await getContinuation(tx, sourceId, resolveChoices),
      }
      : undefined
    const { snapshot, continuation } = source
      ? { snapshot: { kind: 'tarot' as const, original: source.original }, continuation: source.continuation }
      : await getSaved(tx, actor, sourceId)
    if (snapshot.kind !== 'tarot' || !continuation) throw new IdentityError(404)
    const version = snapshot.original.reading.version
    await assertReadingVersion(tx, sourceId, version)
    const timestamp = now()
    const [[active]] = await tx.execute<RowDataPacket[]>(`
      SELECT t.reading_id FROM history_temporary t
      JOIN table_readings r ON r.id = t.reading_id
      JOIN history_private p ON p.reading_id = r.id
      WHERE t.source_id = ? AND t.source_version = ? AND r.expires_ms > ?
      ORDER BY r.expires_ms DESC LIMIT 1
    `, [sourceId, version, timestamp])
    if (active) return (await readings.getReading(tx, actor, active.reading_id)).reading

    const copy = branch(snapshot, new Date(timestamp))
    if (copy.snapshot.kind !== 'tarot') throw new TypeError('Expected tarot')
    await registerResource(tx, actor, { kind: 'reading', id: copy.id, version })
    await markPrivate(tx, copy.id)
    await restoreTemporary(tx, copy.snapshot.original, continuation, timestamp, randomUUID())
    await tx.execute('INSERT INTO history_temporary (reading_id, source_id, source_version) VALUES (?, ?, ?)',
      [copy.id, sourceId, version])
    return (await readings.getReading(tx, actor, copy.id)).reading
  }

  const confirm = (actor: Actor, id: string, version: number) =>
    commandDigest(commandKey, { action: 'history.promote', actor: actor.id, id, version })

  async function preview(tx: Tx, actor: Actor, id: string) {
    await lockActor(tx, actor)
    if (!await isPrivate(tx, actor, id)) throw new IdentityError(404)
    const original = await readings.getReading(tx, actor, id)
    const version = original.reading.version
    const fork = await getFork(tx, id)
    return {
      version, confirmation: confirm(actor, id, version).toString('hex'),
      sourceId: fork?.source_id ?? id,
      sourceVersion: fork?.source_version ?? version,
      snapshot: { kind: 'tarot' as const, original },
    }
  }

  async function promote(tx: Tx, actor: Actor, id: string, version: number, proof: string, key: string) {
    await lockActor(tx, actor)
    if (!key || Buffer.byteLength(key) > 255) throw new SessionError(422)
    const fork = await getFork(tx, id)
    const sourceId = fork?.source_id ?? id
    // Acquire the source lock before the copy, as on branch creation.
    await assertOwner(tx, actor, { kind: 'reading', id: sourceId })
    await assertOwner(tx, actor, { kind: 'reading', id })
    const token = Buffer.from(proof, 'hex')
    if (token.length !== 32 || !timingSafeEqual(token, confirm(actor, id, version))) throw new SessionError(409)
    const original = await readings.getReading(tx, actor, id)
    if (original.reading.version !== version) throw new SessionError(409)
    const expectedVersion: number = fork?.source_version ?? version
    const accountFork = actor.kind === 'account' && fork
    const promotedVersion = accountFork ? Math.max(expectedVersion + 1, version) : version
    const resultId = accountFork ? sourceId : id
    return once<Receipt | SaveResult>(tx, {
      actor: actor.id, action: 'history.promote', key,
      digest: commandDigest(commandKey, { id, version }),
      reference: () => ({ id: resultId, version: promotedVersion }),
      replay: async (_tx, _actor, result) => {
        if (result.id !== resultId || result.version !== promotedVersion) return
        if (actor.kind === 'guest') {
          if (fork) await assertReadingVersion(tx, sourceId, expectedVersion)
          return issueReceipt(tx, actor, id)
        }
        const { snapshot } = await getSaved(tx, actor, sourceId)
        if (snapshot.kind !== 'tarot' || snapshot.original.reading.version !== result.version) return
        return { saved: true } as const
      },
    }, async () => {
      if (!await isPrivate(tx, actor, id)) throw new IdentityError(404)
      if (fork) await assertReadingVersion(tx, sourceId, expectedVersion)
      if (actor.kind === 'guest') {
        if (fork) await tx.execute('UPDATE history_temporary SET guest_confirmed = TRUE WHERE reading_id = ?', [id])
        await tx.execute('DELETE FROM history_private WHERE reading_id = ?', [id])
        return issueReceipt(tx, actor, id)
      }
      if (accountFork) {
        // The copy advances the cards, while the saved source owns the shuffle and working session.
        const { continuation } = await getSaved(tx, actor, sourceId)
        if (!continuation) throw new IdentityError(404)
        const [[live]] = await tx.execute<RowDataPacket[]>(
          'SELECT id FROM table_readings WHERE id = ? FOR UPDATE', [sourceId])
        const promoted = { ...original, reading: { ...original.reading, id: sourceId, version: promotedVersion } }
        await updateResource(tx, actor, { kind: 'reading', id: sourceId, version: expectedVersion }, { version: promotedVersion })
        await disposeSupersededJobs(tx, actor, { kind: 'reading', id: sourceId }, expectedVersion)
        if (live) {
          // Keep the live session, locked cards and daily claim reference.
          await tx.execute(`
            UPDATE table_readings SET shown = ?, revision = ?, current_turn = ?,
              final_requested = JSON_LENGTH(snapshot, '$.cards') = ?,
              snapshot = IF(?, JSON_SET(snapshot, '$.interpretations', CAST(? AS JSON)), snapshot)
            WHERE id = ?
          `, [promoted.reading.shown, promotedVersion, promoted.reading.turn, promoted.reading.shown,
            Boolean(promoted.interpretations), JSON.stringify(promoted.interpretations ?? []), sourceId])
          await tx.execute('DELETE FROM table_reading_turns WHERE reading_id = ?', [sourceId])
          await restoreAnswers(tx, promoted)
        } else {
          const timestamp = now()
          await restoreTemporary(tx, promoted, continuation, timestamp)
        }
        const result = await saveSnapshot(tx, actor, { kind: 'tarot', original: promoted }, continuation)
        if (!result.saved) throw new SessionError(409)
        return result
      }
      const continuation = await getContinuation(tx, id, resolveChoices)
      const result = await saveSnapshot(tx, actor, { kind: 'tarot', original }, continuation)
      if (!result.saved) throw new SessionError(409)
      await tx.execute('DELETE FROM history_private WHERE reading_id = ?', [id])
      return result
    })
  }

  return { privateCopy, preview, promote }
}

export interface InitialReading {
  text: string
  generatedAt: string
  modelVersion: string
  promptVersion: string
}

const retryInitialNotice = '上次初读未留存，重新解读可能不同，且会使用新额度。'

// D06 supplies the actual chart and interpretation runner.
export function resolveInitial(
  saved: InitialReading | null,
  temporary: { initial: InitialReading; expiresAt: number } | null,
  hadExpiredInitial: boolean,
  now: Date,
) {
  if (saved) return { state: 'saved' as const, initial: saved }
  if (temporary && temporary.expiresAt > now.getTime()) {
    return { state: 'temporary' as const, initial: temporary.initial }
  }
  return {
    state: 'unread' as const,
    initial: null,
    notice: hadExpiredInitial || temporary ? retryInitialNotice : null,
  }
}

export function promoteInitial(
  source: { version: number; initial: InitialReading | null } | null,
  expectedSourceVersion: number,
  temporary: { initial: InitialReading; expiresAt: number },
  now: Date,
) {
  if (now.getTime() >= temporary.expiresAt) return { status: 410 as const }
  if (!source) return { status: 404 as const }
  if (source.version !== expectedSourceVersion || source.initial) return { status: 409 as const }
  return { status: 200 as const, version: source.version + 1, initial: temporary.initial }
}
