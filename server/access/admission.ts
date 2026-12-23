/**
 * 解读额度准入：预占（reserve）与派发（dispatch）。
 *
 * 调用方必须已在同一事务中校验资源与阶段；这里加锁 grant/policy、检查预算和限流、写 hold 与 attempt。
 */

import { randomUUID } from 'node:crypto'
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { GrantView } from '../../contracts/grants.js'
import type { Tx } from '../../db/client.js'
import type { Actor } from '../identity/session.js'
import { lockEligibleGrant } from './grants.js'
import {
  AdmissionError, closeHold, findAttempt, findHold, holdView, lockPolicy, opaqueId, raiseWarning, totals,
  type Bucket, type CostPolicy, type Hold, type HoldRow,
} from './ledger.js'

/** 调用方在事务内校验资源和阶段，reserve 会重新锁定可用授权并比对其 ID。 */
export interface CostRequest {
  actor: Actor
  grant: GrantView
  resource: { kind: 'reading' | 'chart', id: string }
  bucket: Bucket
  purpose: string
  remainingCalls: number
  sourceKey: string
}

export type { Hold } from './ledger.js'

async function pendingAttempt(tx: Tx, holdId: string) {
  const [[row]] = await tx.execute<RowDataPacket[]>(`
    SELECT 1 FROM model_cost_attempts WHERE hold_id = ? AND status IN ('dispatched', 'unknown') LIMIT 1
  `, [holdId])
  return Boolean(row)
}

/**
 * 为一次解读预占额度（base 或 followUp bucket）。
 *
 * 锁定授权和策略，优先复用符合条件的预占记录。新建记录前检查剩余次数和预算。
 * 派发前由 dispatch 检查速率和并发上限，再写入计费尝试。
 */
export async function reserve(tx: Tx, request: CostRequest): Promise<Hold> {
  const { actor, resource, bucket, purpose, remainingCalls, sourceKey } = request
  if (!opaqueId.test(resource.id) || !opaqueId.test(purpose) || !/^[0-9a-f]{64}$/.test(sourceKey) ||
      !Number.isInteger(remainingCalls) || remainingCalls < 1 || remainingCalls > 0xffffffff ||
      (bucket === 'base' ? purpose !== 'base' : remainingCalls !== 1)) throw new TypeError('Invalid cost request')
  // The caller validated the requested resource and phase in this transaction.
  const grant = await lockEligibleGrant(tx, actor)
  if (!grant || grant.id !== request.grant.id) throw new AdmissionError(410)
  const policy = await lockPolicy(tx)
  const [[live]] = await tx.execute<RowDataPacket[]>(
    'SELECT 1 FROM model_grants WHERE id = ? AND expires_at > UTC_TIMESTAMP(6)', [grant.id])
  if (!live) throw new AdmissionError(410)
  const identity = [resource.kind, resource.id, bucket, purpose]
  const key = Buffer.from(sourceKey, 'hex')
  const [matches] = await tx.execute<HoldRow[]>(`
    SELECT h.*, (h.idle_until <= UTC_TIMESTAMP(6) OR h.grant_until <= UTC_TIMESTAMP(6)
      OR g.disabled_at IS NOT NULL) AS expired
    FROM model_credit_holds h JOIN model_grants g ON g.id = h.grant_id
    WHERE h.resource_kind = ? AND h.resource_id = ? AND h.bucket = ? AND h.purpose = ?
      AND (h.state <> 'released' OR EXISTS (SELECT 1 FROM model_cost_attempts a
        WHERE a.hold_id = h.id AND a.status IN ('dispatched', 'unknown')))
  `, identity)
  for (const existing of matches) {
    if (existing.state === 'completed') return holdView(existing)
    if (existing.state === 'open' && existing.expired) {
      if (await pendingAttempt(tx, existing.id)) throw new AdmissionError(409)
      await closeHold(tx, existing.id)
    }
    if (existing.state === 'open' && !existing.expired) {
      if (existing.grant_id !== grant.id) throw new AdmissionError(409)
      if (!policy.enabled) throw new AdmissionError(429)
      const pending = await pendingAttempt(tx, existing.id)
      if (remainingCalls > existing.slots + Number(pending)) throw new AdmissionError(409)
      await tx.execute(`
        UPDATE model_credit_holds SET idle_until = UTC_TIMESTAMP(6) + INTERVAL ? SECOND, source_key = ?
        WHERE id = ?
      `, [policy.idle_seconds, key, existing.id])
      return holdView(existing)
    }
    if (await pendingAttempt(tx, existing.id)) throw new AdmissionError(409)
  }

  const quote = BigInt(bucket === 'base' ? policy.base_quote : policy.follow_up_quote)
  if (!policy.enabled || policy.halted || quote === 0n) throw new AdmissionError(429)
  const [[used]] = await tx.execute<RowDataPacket[]>(`
    SELECT COUNT(*) AS reserved FROM model_credit_holds WHERE grant_id = ? AND bucket = ? AND state = 'open'
  `, [grant.id, bucket])
  const quota = bucket === 'base' ? grant.remaining : grant.followUpRemaining
  if (Number(used!.reserved) >= quota) throw new AdmissionError(429)
  const { actual, held } = await totals(tx)
  const exposure = actual + held + quote * BigInt(remainingCalls)
  if (exposure > BigInt(policy.budget)) throw new AdmissionError(429)

  const id = randomUUID()
  const [reserved] = await tx.execute<ResultSetHeader>(`
    INSERT INTO model_credit_holds
      (id, grant_id, resource_kind, resource_id, bucket, purpose, source_key, state, slots, quote, idle_until, grant_until)
    SELECT ?, id, ?, ?, ?, ?, ?, 'open', ?, ?, UTC_TIMESTAMP(6) + INTERVAL ? SECOND, expires_at
    FROM model_grants WHERE id = ? AND expires_at > UTC_TIMESTAMP(6)
  `, [id, ...identity, key, remainingCalls, quote.toString(), policy.idle_seconds, grant.id])
  if (reserved.affectedRows !== 1) throw new AdmissionError(410)
  await raiseWarning(tx, policy, exposure)
  return { id, grantId: grant.id, bucket, state: 'open' }
}

interface DispatchRequest {
  actor: Actor
  holdId: string
  attemptId: string
}

async function enforceRates(tx: Tx, policy: CostPolicy, actorId: string, hold: HoldRow) {
  const [[counts]] = await tx.execute<RowDataPacket[]>(`
    SELECT COUNT(*) AS site, COUNT(IF(a.actor_id = ?, 1, NULL)) AS actor,
      COUNT(IF(a.source_key = ?, 1, NULL)) AS source,
      COUNT(IF(a.batch_id <=> g.batch_id, 1, NULL)) AS batch,
      (SELECT COUNT(*) FROM model_cost_attempts WHERE status IN ('dispatched', 'unknown')) AS in_flight
    FROM model_grants g JOIN model_cost_attempts a ON a.dispatched_at > UTC_TIMESTAMP(6) - INTERVAL ? SECOND
    WHERE g.id = ?
  `, [actorId, hold.source_key, policy.rate_seconds, hold.grant_id])
  if (Number(counts!.site) >= policy.site_limit || Number(counts!.actor) >= policy.actor_limit ||
      Number(counts!.source) >= policy.source_limit || Number(counts!.batch) >= policy.batch_limit ||
      Number(counts!.in_flight) >= policy.in_flight_limit) throw new AdmissionError(429)
}

/**
 * Worker prepare 阶段生成计费尝试并再次检查额度/策略/并发限制。
 *
 * 重复的 attemptId 若属于同一笔预占，返回 dispatched: false，调用方不能再次发送。
 * 预占已失效、有未结算的尝试或触发限流时抛出 AdmissionError。
 */
export async function dispatch(tx: Tx, { actor, holdId, attemptId }: DispatchRequest) {
  if (!opaqueId.test(attemptId)) throw new TypeError('Invalid attempt identifier')
  const grant = await lockEligibleGrant(tx, actor)
  if (!grant) throw new AdmissionError(410)
  const policy = await lockPolicy(tx)
  const hold = await findHold(tx, holdId)
  if (!hold || hold.grant_id !== grant.id) throw new AdmissionError(409)
  const previous = await findAttempt(tx, attemptId)
  if (previous) {
    if (previous.hold_id !== holdId) throw new AdmissionError(409)
    return { dispatched: false, quote: BigInt(previous.quote) }
  }
  const [[time]] = await tx.execute<RowDataPacket[]>(`
    SELECT (idle_until <= UTC_TIMESTAMP(6) OR grant_until <= UTC_TIMESTAMP(6)) AS expired
    FROM model_credit_holds WHERE id = ?
  `, [holdId])
  if (time!.expired || hold.state !== 'open' || hold.slots < 1 || await pendingAttempt(tx, holdId)) {
    throw new AdmissionError(409)
  }
  if (!policy.enabled) throw new AdmissionError(429)
  await enforceRates(tx, policy, actor.id, hold)
  const [started] = await tx.execute<ResultSetHeader>(`
    INSERT INTO model_cost_attempts (id, hold_id, actor_id, source_key, batch_id, dispatched_at, status, quote)
    SELECT ?, h.id, ?, h.source_key, g.batch_id, UTC_TIMESTAMP(6), 'dispatched', h.quote
    FROM model_credit_holds h JOIN model_grants g ON g.id = h.grant_id
    WHERE h.id = ? AND h.idle_until > UTC_TIMESTAMP(6) AND g.expires_at > UTC_TIMESTAMP(6)
  `, [attemptId, actor.id, holdId])
  if (started.affectedRows !== 1) throw new AdmissionError(410)
  await tx.execute(`
    UPDATE model_credit_holds SET slots = slots - 1, idle_until = UTC_TIMESTAMP(6) + INTERVAL ? SECOND WHERE id = ?
  `, [policy.idle_seconds, holdId])
  return { dispatched: true, quote: BigInt(hold.quote) }
}
