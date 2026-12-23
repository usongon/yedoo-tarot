/**
 * 解读任务的释放与作废。
 *
 * 牌局推进、关闭或资源被删除时，清理相关任务内容与事件。已派发的调用仍可能需要结算。
 */

import type { RowDataPacket } from 'mysql2/promise'
import type { Tx } from '../../db/client.js'
import { makeActor, type Actor } from '../identity/session.js'
import { lockActor } from '../identity/guard.js'
import { settle, release, trim } from '../access/ledger.js'
import type { ResourceRef } from './queue.js'

// Acquire every grant before entering the ledger mutex. A guest's grant can
// transfer, so lock by the immutable hold reference, not today's grant owner.
async function lockGrants(tx: Tx, rows: RowDataPacket[]) {
  const ids = [...new Set(rows.map(row => row.hold_id as string))].sort()
  if (!ids.length) return
  const [grants] = await tx.query<RowDataPacket[]>(
    'SELECT DISTINCT grant_id FROM model_credit_holds WHERE id IN (?) ORDER BY grant_id', [ids])
  for (const grant of grants) {
    await tx.execute('SELECT id FROM model_grants WHERE id = ? FOR UPDATE', [grant.grant_id])
  }
}

async function lockActorJobGrants(tx: Tx, actor: Actor) {
  const [holds] = await tx.execute<RowDataPacket[]>(
    'SELECT DISTINCT hold_id FROM interpretation_jobs WHERE actor_id = ? AND NOT disposed', [actor.id])
  await lockGrants(tx, holds)
}

export async function disposeRow(tx: Tx, row: RowDataPacket, releaseCredit: boolean, awaitShortInvoice = false) {
  // The old answer is revoked immediately. Its in-flight invoice can still settle.
  const awaitingInvoice = Boolean(awaitShortInvoice && row.purpose === 'group' &&
    row.status === 'running' && row.attempt_id && row.lease_token)
  if (!awaitingInvoice && row.attempt_id && (row.status === 'running' || row.status === 'reconciling')) {
    await settle(tx, { holdId: row.hold_id, attemptId: row.attempt_id, status: 'unknown' })
  }
  if (releaseCredit) await release(tx, row.hold_id)
  await tx.execute(`UPDATE interpretation_jobs SET input_body = NULL, authorized_refs = NULL, result = NULL, resource_link = NULL,
    disposed = TRUE, durable = FALSE, lease_token = NULL, worker_id = NULL,
    lease_until = IF(?, lease_until, UTC_TIMESTAMP(6)),
    status = IF(attempt_id IS NOT NULL AND status IN ('running','reconciling'), 'reconciling', 'cancelled')
    WHERE id = ?`, [awaitingInvoice, row.id])
  await tx.execute('DELETE FROM interpretation_events WHERE job_id = ?', [row.id])
}

export async function disposePendingJobs(tx: Tx, actor: Actor) {
  await lockActor(tx, actor)
  const [rows] = await tx.execute<RowDataPacket[]>(`SELECT * FROM interpretation_jobs
    WHERE actor_id = ? AND NOT disposed AND status IN ('queued','running','reconciling') ORDER BY id FOR UPDATE`, [actor.id])
  await lockGrants(tx, rows)
  for (const row of rows) await disposeRow(tx, row, true)
}

export async function disposeJobs(tx: Tx, actor: Actor, resource: ResourceRef) {
  await lockActor(tx, actor)
  const [rows] = await tx.execute<RowDataPacket[]>(`SELECT * FROM interpretation_jobs
    WHERE actor_id = ? AND resource_kind = ? AND resource_id = ? AND NOT disposed ORDER BY id FOR UPDATE`,
    [actor.id, resource.kind, resource.id])
  await lockActorJobGrants(tx, actor)
  for (const row of rows) await disposeRow(tx, row, true)
}

export async function closeReadingJobs(tx: Tx, actor: Actor, readingId: string) {
  const [rows] = await tx.execute<RowDataPacket[]>(`SELECT * FROM interpretation_jobs
    WHERE actor_id = ? AND resource_kind = 'reading' AND resource_id = ? AND NOT disposed
    AND status <> 'complete' ORDER BY id FOR UPDATE`, [actor.id, readingId])
  const [holds] = await tx.execute<RowDataPacket[]>(`SELECT id AS hold_id FROM model_credit_holds
    WHERE resource_kind = 'reading' AND resource_id = ? AND state = 'open'`, [readingId])
  await lockGrants(tx, [...rows, ...holds])
  for (const row of rows) await disposeRow(tx, row, false)
  for (const hold of holds) await release(tx, hold.hold_id)
}

/**
 * 当资源推进到新版本时，作废旧版本尚未完成的任务。
 *
 * 保留已完成的任务。作废其他任务时清除内容与事件，释放追问预占，按剩余调用次数缩减基础预占。
 * awaitShortInvoice 为已派发的分组任务保留结算时间，实际等待由合读入队流程处理。
 */
export async function disposeSupersededJobs(tx: Tx, actor: Actor, resource: ResourceRef, version: number, remainingCalls?: number, awaitShortInvoice = false) {
  await lockActor(tx, actor)
  const [rows] = await tx.execute<RowDataPacket[]>(`SELECT * FROM interpretation_jobs
    WHERE actor_id = ? AND resource_kind = ? AND resource_id = ? AND resource_version = ?
      AND NOT disposed AND status <> 'complete' ORDER BY id FOR UPDATE`,
    [actor.id, resource.kind, resource.id, version])
  const [holds] = remainingCalls === undefined ? [[]] : await tx.execute<RowDataPacket[]>(`
    SELECT id AS hold_id FROM model_credit_holds WHERE resource_kind = ? AND resource_id = ?
      AND bucket = 'base' AND state = 'open' AND slots > ?
  `, [resource.kind, resource.id, remainingCalls])
  if (!rows.length && !holds.length) return
  await lockGrants(tx, [...rows, ...holds])
  for (const row of rows) await disposeRow(tx, row, row.purpose === 'follow_up', awaitShortInvoice)
  for (const hold of holds) await trim(tx, hold.hold_id, remainingCalls!)
}

export async function disposeExpiredJobs(tx: Tx, now: Date) {
  const [actors] = await tx.execute<RowDataPacket[]>(`SELECT DISTINCT a.id, a.kind FROM actors a
    JOIN interpretation_jobs j ON j.actor_id = a.id WHERE j.expires_ms <= ? ORDER BY a.id`, [now.getTime()])
  for (const candidate of actors) await lockActor(tx, makeActor(candidate.id, candidate.kind))
  const expired: RowDataPacket[] = []
  for (const candidate of actors) {
    const [rows] = await tx.execute<RowDataPacket[]>(`SELECT * FROM interpretation_jobs WHERE actor_id = ?
      AND expires_ms <= ? ORDER BY id FOR UPDATE`, [candidate.id, now.getTime()])
    expired.push(...rows)
  }
  await lockGrants(tx, expired)
  for (const row of expired) {
    await tx.execute('DELETE FROM interpretation_deliveries WHERE job_id = ? AND NOT official', [row.id])
    if (row.durable && row.status === 'complete') {
      await tx.execute('DELETE FROM interpretation_events WHERE job_id = ?', [row.id])
      await tx.execute(`UPDATE interpretation_jobs SET input_body = NULL, authorized_refs = NULL,
        expires_ms = NULL WHERE id = ?`, [row.id])
    } else {
      await disposeRow(tx, row, row.status !== 'complete' || row.purpose === 'group')
      await tx.execute('UPDATE interpretation_jobs SET expires_ms = NULL WHERE id = ?', [row.id])
    }
  }
}
