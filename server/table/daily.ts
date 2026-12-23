/**
 * 每日一牌服务。
 *
 * 按 Asia/Shanghai 日期锁定每日 claim，重复领取返回已有结果；首次领取内部创建单张会话并 direct reveal，撤回走 erasure。
 */

import { randomUUID } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import type { Catalog } from '../../contracts/catalog.js'
import type { DailyView } from '../../contracts/models.js'
import { commandDigest, type Tx } from '../../db/client.js'
import { eraseDailyReading } from '../privacy/erase.js'
import { IdentityError } from '../identity/guard.js'
import type { Actor } from '../identity/session.js'
import { SessionError } from './errors.js'
import type { createReadingService } from './reveal.js'
import type { createSessionService } from './session.js'

const dayFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', calendar: 'iso8601', numberingSystem: 'latn',
})

/** 把时间格式化为上海日的 ISO 日期（YYYY-MM-DD）；每日一牌的所有跨日判断都以此为准。 */
export function shanghaiDay(now: Date): string {
  return dayFormatter.format(now)
}

export class DailyDayConflict extends SessionError {
  constructor(readonly shanghaiDay: string) {
    super(409)
  }
}

interface ClaimRow extends RowDataPacket {
  reading_id: string | null
  face: Extract<DailyView, { face: object }>['face'] | null
}

/** 删除早于今天的 daily_claims；由 Worker 的周期清理调用，不写用户擦除墓碑。 */
export async function cleanupDaily(tx: Tx, now: Date): Promise<void> {
  await tx.execute('DELETE FROM daily_claims WHERE shanghai_day < ?', [shanghaiDay(now)])
}

/**
 * 创建每日一牌服务。
 *
 * 同一 actor 的领取按上海日串行化；首次领取先预留 daily_claims，再复用单张牌阵与 direct reveal。
 * clearDaily 擦除关联牌局，但保留当天已领取的记录。keepFace 决定是否另存牌面。
 */
export function createDailyService(
  catalog: Catalog,
  sessions: ReturnType<typeof createSessionService>,
  readings: ReturnType<typeof createReadingService>,
  options: { commandKey: Buffer; now?: () => number },
) {
  const now = options.now ?? Date.now
  const currentDay = () => shanghaiDay(new Date(now()))
  const commandKey = Buffer.from(options.commandKey)
  const single = catalog.spreads.find(spread => spread.id === 'single')!

  // Lock the actor even before a daily row exists, so all devices serialize
  // through the same record before checking the requested Shanghai day.
  async function lockActor(tx: Tx, actor: Actor) {
    const [[owner]] = await tx.execute<RowDataPacket[]>('SELECT id FROM actors WHERE id = ? FOR UPDATE', [actor.id])
    if (!owner) throw new IdentityError(401)
  }

  async function findClaim(tx: Tx, actor: Actor, day: string, checkDay: () => void) {
    const query = 'SELECT reading_id, face FROM daily_claims WHERE actor_id = ? AND shanghai_day = ?'
    // Probe first so unrelated actors can insert missing rows without gap locks.
    const [[seen]] = await tx.execute<ClaimRow[]>(query, [actor.id, day])
    if (!seen) {
      checkDay()
      return undefined
    }
    const [[locked]] = await tx.execute<ClaimRow[]>(query + ' FOR UPDATE', [actor.id, day])
    checkDay()
    if (!locked) throw new IdentityError(404)
    return locked
  }

  async function recordClaim(tx: Tx, actor: Actor, day: string, key: string, save: boolean) {
    const keyDigest = commandDigest(commandKey, { action: 'daily.claim', key })
    const digest = commandDigest(commandKey, { day, save })
    const [[row]] = await tx.execute<(RowDataPacket & { request_digest: Buffer })[]>(`
      SELECT request_digest FROM daily_claim_commands WHERE actor_id = ? AND shanghai_day = ? AND key_digest = ?
    `, [actor.id, day, keyDigest])
    if (row) {
      if (!row.request_digest.equals(digest)) throw new SessionError(409)
    } else {
      await tx.execute('INSERT INTO daily_claim_commands VALUES (?, ?, ?, ?)', [actor.id, day, keyDigest, digest])
    }
  }

  async function claimDaily(tx: Tx, actor: Actor, day: string, key: string, save = true): Promise<DailyView> {
    if (!key || Buffer.byteLength(key) > 255) throw new SessionError(422)
    await lockActor(tx, actor)
    const checkDay = () => {
      const current = currentDay()
      if (current !== day) throw new DailyDayConflict(current)
    }
    checkDay()
    const existing = await findClaim(tx, actor, day, checkDay)
    if (existing) await recordClaim(tx, actor, day, key, save)
    if (existing?.reading_id) {
      const { reading } = await readings.getReading(tx, actor, existing.reading_id)
      checkDay()
      return { shanghaiDay: day, reading }
    }
    if (existing?.face) {
      const { id, name, orientation } = existing.face
      return { shanghaiDay: day, face: { id, name, orientation } }
    }
    if (existing) return { shanghaiDay: day, claimed: true }

    // Reserve the row before creating the reading so midnight cleanup either
    // finishes before the reservation or waits for this transaction.
    await tx.execute('INSERT INTO daily_claims (actor_id, shanghai_day) VALUES (?, ?)', [actor.id, day])
    await recordClaim(tx, actor, day, key, save)
    checkDay()
    const session = await sessions.insert(tx, actor, { spread: { id: single.id, version: single.version } })
    // This internal reveal has no client-visible session or replay key.
    const reading = await readings.reveal(tx, actor, {
      sessionId: session.sessionId, selectionIds: [], fill: true, mode: 'direct', save, key: randomUUID(),
    })
    await tx.execute('UPDATE daily_claims SET reading_id = ? WHERE actor_id = ? AND shanghai_day = ?',
      [reading.id, actor.id, day])
    await tx.execute('INSERT INTO erasure_daily_readings VALUES (?, ?, ?)', [actor.id, day, reading.id])
    checkDay()
    return { shanghaiDay: day, reading }
  }

  async function clearDaily(tx: Tx, actor: Actor, day: string, keepFace: boolean, key: string): Promise<void> {
    if (!key || Buffer.byteLength(key) > 255) throw new SessionError(422)
    await lockActor(tx, actor)
    const checkDay = () => {
      if (currentDay() !== day) throw new IdentityError(404)
    }
    checkDay()
    const existing = await findClaim(tx, actor, day, checkDay)
    if (!existing) throw new IdentityError(404)
    const keyDigest = commandDigest(commandKey, { action: 'daily.clear', key })
    const requestDigest = commandDigest(commandKey, { day, keepFace })
    const [[command]] = await tx.execute<(RowDataPacket & { request_digest: Buffer })[]>(`
      SELECT request_digest FROM daily_clear_commands WHERE actor_id = ? AND shanghai_day = ? AND key_digest = ?
    `, [actor.id, day, keyDigest])
    if (command) {
      if (!command.request_digest.equals(requestDigest)) throw new SessionError(409)
      return
    }
    await tx.execute('INSERT INTO daily_clear_commands VALUES (?, ?, ?, ?)', [actor.id, day, keyDigest, requestDigest])
    if (!existing.reading_id) {
      const [[stored]] = await tx.execute<(RowDataPacket & { reading_id: string })[]>(
        'SELECT reading_id FROM erasure_daily_readings WHERE actor_id = ? AND shanghai_day = ?', [actor.id, day])
      if (stored) {
        await eraseDailyReading(tx, actor, stored.reading_id)
        await tx.execute('DELETE FROM erasure_daily_readings WHERE actor_id = ? AND shanghai_day = ?', [actor.id, day])
      }
      if (!keepFace && existing.face) {
        await tx.execute('UPDATE daily_claims SET face = NULL WHERE actor_id = ? AND shanghai_day = ?', [actor.id, day])
      }
      checkDay()
      return
    }

    const [[reading]] = await tx.execute<(RowDataPacket & { snapshot: { cards: { id: string; name: string; orientation: string }[] } })[]>(
      'SELECT snapshot FROM table_readings WHERE id = ?', [existing.reading_id])
    const card = reading?.snapshot.cards[0]
    if (!card) throw new IdentityError(404)
    const face = keepFace ? JSON.stringify({ id: card.id, name: card.name, orientation: card.orientation }) : null
    await tx.execute('UPDATE daily_claims SET reading_id = NULL, face = ? WHERE actor_id = ? AND shanghai_day = ?',
      [face, actor.id, day])
    await eraseDailyReading(tx, actor, existing.reading_id)
    await tx.execute('DELETE FROM erasure_daily_readings WHERE actor_id = ? AND shanghai_day = ?', [actor.id, day])
    checkDay()
  }

  return { claimDaily, clearDaily }
}
