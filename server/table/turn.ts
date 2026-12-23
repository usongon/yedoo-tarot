/**
 * reading 的回合推进与读取。
 *
 * 根据回合标识和版本检查并发操作，记录翻牌进度、回答和更正关系。
 */

import { lockActor } from '../identity/guard.js'
import { randomUUID } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import type { ReadingInterpretation, TurnCommand as TurnInput } from '../../contracts/models.js'
import { commandDigest, once, type Tx } from '../../db/client.js'
import { assertOwner, IdentityError, updateResource } from '../identity/guard.js'
import type { Actor } from '../identity/session.js'
import { canReadJobResult } from '../jobs/visibility.js'
import { disposeSupersededJobs } from '../jobs/disposal.js'
import { SessionError } from './errors.js'
import { publicReading, type PrivateReading } from './view.js'

/** 存入 table_readings.snapshot 的完整牌面与可选解读记录，对外展示时再筛选可见内容。 */
export type ReadingSnapshot = Omit<PrivateReading, 'id' | 'version' | 'turn' | 'currentJobId' | 'ownerId'> & {
  interpretations?: ReadingInterpretation[]
}

export interface ReadingRow extends RowDataPacket {
  id: string
  snapshot: ReadingSnapshot
  group_ends: number[]
  shown: number
  revision: number
  current_turn: string
  final_requested: number
  expires_ms: number
}

interface TurnRow extends RowDataPacket {
  answer: string | null
}

interface AnswerRow extends RowDataPacket {
  revision: number
  corrects: string | null
  shown: number | null
  turn: string
  answer: string
}

export type TurnCommand = Omit<TurnInput, 'turn'> & {
  readonly readingId: string
  readonly expectedTurn: string
  readonly key: string
}

function project(row: ReadingRow, actor: Actor) {
  return publicReading({
    ...row.snapshot,
    id: row.id,
    version: row.revision,
    turn: row.current_turn,
    ownerId: actor.id,
    currentJobId: null,
  }, row.shown)
}

/**
 * 锁定并读取当前 actor 的 reading。
 *
 * 所有权检查先于行锁；过期 reading 统一 410，读取后由调用方按需要验证 revision/current_turn。
 */
export async function loadReading(tx: Tx, actor: Actor, id: string, now: () => number): Promise<ReadingRow> {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new IdentityError(404)
  await assertOwner(tx, actor, { kind: 'reading', id })
  const [[row]] = await tx.execute<ReadingRow[]>('SELECT * FROM table_readings WHERE id = ? FOR UPDATE', [id])
  if (!row) throw new IdentityError(404)
  if (now() >= row.expires_ms) throw new SessionError(410)
  return row
}

/**
 * 创建回合服务。
 *
 * advance 在同一事务内检查幂等性、递增版本、更新回合标识、保存回答及更正关系，并作废旧任务。
 * `getReading` 负责把公开 reading 与当前可见的 answers/interpretations 组合起来。
 */
export function createTurnService(commandKey: Buffer, now: () => number) {
  async function getReading(tx: Tx, actor: Actor, id: string) {
    await lockActor(tx, actor)
    const row = await loadReading(tx, actor, id, now)
    const [rows] = await tx.execute<AnswerRow[]>(`
      SELECT COALESCE(reply_to, expected_turn) AS turn, answer, revision, corrects, shown
      FROM table_reading_turns LEFT JOIN table_answer_context USING (reading_id, revision) WHERE reading_id = ? AND answer IS NOT NULL
      ORDER BY revision
    `, [id])
    const interpretations: ReadingInterpretation[] = []
    for (const item of row.snapshot.interpretations ?? []) {
      if (!item.contextRestricted || await canReadJobResult(tx, actor, item.id, now)) interpretations.push(item)
    }
    return {
      reading: project(row, actor),
      answers: rows.filter(row => row.answer.trim()).map(({ turn, answer, revision, shown, corrects }) => ({ turn, answer, revision, ...(shown !== null && { shown }), ...(corrects && { corrects }) })),
      ...(row.snapshot.interpretations && { interpretations }),
    }
  }

  async function advance(tx: Tx, actor: Actor, command: TurnCommand) {
    await lockActor(tx, actor)
    const { readingId, expectedTurn, action, save = true, key } = command
    const answer = command.answer?.trim() ? command.answer : undefined
    const replyTo = command.answer !== undefined && !answer ? undefined : command.replyTo
    const row = await loadReading(tx, actor, readingId, now)
    if (!key || Buffer.byteLength(key) > 255 || (replyTo !== undefined && answer === undefined)) {
      throw new SessionError(422)
    }
    const saveOnly = action === 'stay' && row.final_requested && row.snapshot.interpretations?.some(item => item.purpose === 'final')
    const result = (current: ReadingRow, committedAnswer: string | null) => ({
      reading: project(current, actor),
      answer: committedAnswer,
      interpretation: current.final_requested && !saveOnly ? 'pending' as const : 'not_requested' as const,
    })
    return once(tx, {
      actor: actor.id, action: 'reading.turn', key,
      digest: commandDigest(commandKey, { readingId, expectedTurn, action, replyTo: replyTo ?? null, answer: answer ?? null, ...(command.corrects && { corrects: command.corrects }), ...(!save && { save }) }),
      reference: ({ reading }) => ({ id: reading.id, version: reading.version }),
      replay: async (_tx, _actor, ref) => {
        if (ref.id !== row.id || ref.version !== row.revision) return undefined
        const [[entry]] = await tx.execute<TurnRow[]>(
          'SELECT answer FROM table_reading_turns WHERE reading_id = ? AND revision = ?', [ref.id, ref.version])
        return entry && result(row, entry.answer)
      },
    }, async () => {
      if (row.current_turn !== expectedTurn || (row.final_requested && !(saveOnly && answer?.trim())) ||
          (replyTo !== undefined && replyTo !== expectedTurn)) throw new SessionError(409)
      if (command.corrects && (!answer?.trim() || !(await getReading(tx, actor, readingId)).interpretations?.some(item => item.id === command.corrects))) throw new SessionError(422)
      const total = row.snapshot.cards.length
      const shown = action === 'finish' ? total
        : action === 'next' ? row.shown + 1 : row.shown
      const revision = row.revision + 1
      const turn = randomUUID()
      const final = shown === total
      await updateResource(tx, actor, { kind: 'reading', id: readingId, version: row.revision }, { version: revision })
      await tx.execute(`
        INSERT INTO table_reading_turns (reading_id, revision, expected_turn, reply_to, answer)
        VALUES (?, ?, ?, ?, ?)
      `, [readingId, revision, expectedTurn, replyTo ?? null, answer ?? null])
      if (answer) await tx.execute('INSERT INTO table_answer_context VALUES (?, ?, ?, ?)',
        [readingId, revision, row.shown, command.corrects ?? null])
      await tx.execute(`
        UPDATE table_readings SET shown = ?, revision = ?, current_turn = ?, final_requested = ? WHERE id = ?
      `, [shown, revision, turn, final, readingId])
      await disposeSupersededJobs(tx, actor, { kind: 'reading', id: readingId }, row.revision,
        row.group_ends.filter(end => end >= shown).length, final)
      return result({ ...row, shown, revision, current_turn: turn, final_requested: Number(final) }, answer ?? null)
    })
  }

  return { getReading, advance, project }
}
