/**
 * 成本策略与额度账本。
 *
 * 汇总实际费用与预占成本，记录预警，处理调用结算、预占释放和剩余调用次数调整。
 */

import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { Tx } from '../../db/client.js'

export type Bucket = 'base' | 'followUp'
export interface Hold {
  id: string
  grantId: string
  bucket: Bucket
  state: 'open' | 'released' | 'completed'
}

export interface HoldRow extends RowDataPacket {
  id: string
  grant_id: string
  resource_kind: 'reading' | 'chart'
  resource_id: string
  bucket: Bucket
  state: Hold['state']
  quote: string
  slots: number
  source_key: Buffer
  result_id: string | null
}

export interface AttemptRow extends RowDataPacket {
  id: string
  hold_id: string
  status: 'dispatched' | Outcome['status']
  quote: string
  actual: string | null
  result_id: string | null
}

export interface CostPolicy extends RowDataPacket {
  enabled: number
  halted: number
  budget: string
  warning: string
  base_quote: string
  follow_up_quote: string
  idle_seconds: number
  rate_seconds: number
  actor_limit: number
  source_limit: number
  batch_limit: number
  site_limit: number
  in_flight_limit: number
}

/** 准入/结算被策略拒绝的错误；409/410/429 分别表示竞争、授权失效、限流或额度不足。 */
export class AdmissionError extends Error {
  constructor(readonly statusCode: 409 | 410 | 429) {
    super(statusCode === 429 ? 'Model capacity unavailable' : 'Model request unavailable')
  }
}

export const opaqueId = /^[A-Za-z0-9_-]{1,128}$/
const maxAttemptCost = 10n ** 30n - 1n

// Callers lock request identity and resource first. The grant precedes the policy
// mutex whenever both are needed. Hold and attempt transitions use that mutex.
export async function lockPolicy(tx: Tx): Promise<CostPolicy> {
  const [[policy]] = await tx.execute<CostPolicy[]>('SELECT * FROM model_cost_policy WHERE id = 1 FOR UPDATE')
  if (!policy) throw new Error('Missing model cost policy')
  return policy
}

export async function findHold(tx: Tx, id: string): Promise<HoldRow | undefined> {
  const [[row]] = await tx.execute<HoldRow[]>('SELECT * FROM model_credit_holds WHERE id = ?', [id])
  return row
}

export async function findAttempt(tx: Tx, id: string): Promise<AttemptRow | undefined> {
  const [[row]] = await tx.execute<AttemptRow[]>('SELECT * FROM model_cost_attempts WHERE id = ?', [id])
  return row
}

export function holdView({ id, grant_id, bucket, state }: HoldRow): Hold {
  return { id, grantId: grant_id, bucket, state }
}

export async function totals(tx: Tx) {
  const [[row]] = await tx.execute<RowDataPacket[]>(`
    SELECT CAST(COALESCE(SUM(actual), 0) AS CHAR) AS actual,
      CAST(COALESCE(SUM(IF(actual IS NULL, quote, 0)), 0) +
        (SELECT COALESCE(SUM(slots * quote), 0) FROM model_credit_holds WHERE state = 'open') AS CHAR) AS held
    FROM model_cost_attempts
  `)
  return { actual: BigInt(row!.actual), held: BigInt(row!.held) }
}

export async function raiseWarning(tx: Tx, policy: CostPolicy, exposure: bigint) {
  if (BigInt(policy.warning) > 0n && exposure >= BigInt(policy.warning)) {
    await tx.execute('INSERT IGNORE INTO model_cost_warnings VALUES (?, UTC_TIMESTAMP(6))', [policy.warning])
  }
}

export async function readBudget(tx: Tx) {
  const policy = await lockPolicy(tx)
  const { actual, held } = await totals(tx)
  const [[row]] = await tx.execute<RowDataPacket[]>(
    'SELECT 1 FROM model_cost_warnings WHERE threshold = ?', [policy.warning])
  return { actual, held, budget: BigInt(policy.budget), warning: Boolean(row),
    exceeded: actual + held > BigInt(policy.budget), halted: Boolean(policy.halted) }
}

function boundedLimit(limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('Invalid ledger batch size')
  return limit
}

export async function listUncertain(tx: Tx, limit: number, afterId = '') {
  const [attempts] = await tx.execute<AttemptRow[]>(`
    SELECT id, hold_id, quote FROM model_cost_attempts WHERE status = 'unknown' AND id > ?
    ORDER BY id LIMIT ?
  `, [afterId, boundedLimit(limit)])
  return attempts.map(row => ({ attemptId: row.id, holdId: row.hold_id, quote: BigInt(row.quote) }))
}

export async function expireHolds(tx: Tx, limit: number) {
  await lockPolicy(tx)
  const [rows] = await tx.execute<RowDataPacket[]>(`
    SELECT h.id FROM model_credit_holds h JOIN model_grants g ON h.grant_id = g.id
    WHERE h.state = 'open' AND (h.idle_until <= UTC_TIMESTAMP(6) OR h.grant_until <= UTC_TIMESTAMP(6)
      OR g.disabled_at IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM model_cost_attempts a WHERE a.hold_id = h.id AND a.status = 'dispatched')
    ORDER BY h.id LIMIT ?
  `, [boundedLimit(limit)])
  for (const row of rows) await closeHold(tx, row.id)
  return rows.length
}

export async function closeHold(tx: Tx, holdId: string) {
  await tx.execute("UPDATE model_credit_holds SET state = 'released', slots = 0 WHERE id = ? AND state = 'open'", [holdId])
}

export async function release(tx: Tx, holdId: string) {
  await lockPolicy(tx)
  await closeHold(tx, holdId)
}

export async function trim(tx: Tx, holdId: string, remainingCalls: number) {
  if (!Number.isInteger(remainingCalls) || remainingCalls < 0 || remainingCalls > 0xffffffff) {
    throw new RangeError('Invalid number of calls')
  }
  await lockPolicy(tx)
  await tx.execute("UPDATE model_credit_holds SET slots = LEAST(slots, ?) WHERE id = ? AND state = 'open'",
    [remainingCalls, holdId])
}

/** 费用未知时不能传 actual，成功或失败时必须传实际费用。只有成功时才能附带可扣次的 resultId。 */
export interface Outcome {
  holdId: string
  attemptId: string
  status: 'unknown' | 'failed' | 'succeeded'
  usage?: {input:number,output:number,cached?:number} | undefined
  actual?: bigint
  // The caller saves an immutable result in this transaction before supplying its ID.
  resultId?: string
}

/** userCompleted 表示这笔预占是否已为对应结果扣次，模型调用本身的费用单独记账。 */
export interface LedgerResult {
  userCompleted: boolean
  resultId?: string
}

function ledgerResult(resultId: string | null): LedgerResult {
  return resultId === null ? { userCompleted: false } : { userCompleted: true, resultId }
}

/**
 * 结算一次 attempt 并推进额度账本。
 *
 * 按 attemptId 查找已有结算，重复提交必须与原状态、费用和结果一致。
 * 同一资源的同一结果最多扣一次额度。费用未知时保留待核对状态，实际费用超报价时暂停策略。
 */
export async function settle(tx: Tx, outcome: Outcome): Promise<LedgerResult> {
  const { holdId, attemptId, status, actual, resultId } = outcome
  if (status === 'unknown' ? actual !== undefined : typeof actual !== 'bigint' || actual < 0n || actual > maxAttemptCost) {
    throw new TypeError('Invalid settlement amount')
  }
  if (resultId !== undefined && (status !== 'succeeded' || !opaqueId.test(resultId))) {
    throw new TypeError('Invalid settlement result')
  }
  const identity = await findHold(tx, holdId)
  if (!identity) throw new AdmissionError(409)
  await tx.execute('SELECT id FROM model_grants WHERE id = ? FOR UPDATE', [identity.grant_id])
  const policy = await lockPolicy(tx)
  const hold = (await findHold(tx, holdId))!
  const attempt = await findAttempt(tx, attemptId)
  if (!attempt || attempt.hold_id !== holdId) throw new AdmissionError(409)

  if (attempt.actual !== null) {
    if (status !== attempt.status || String(actual) !== attempt.actual ||
        (resultId ?? null) !== attempt.result_id) throw new AdmissionError(409)
    return ledgerResult(attempt.result_id === hold.result_id ? hold.result_id : null)
  }
  if (outcome.usage) {
    const { input, output, cached } = outcome.usage
    await tx.execute(`UPDATE attempt_metering SET input_tokens=COALESCE(input_tokens,?),
      output_tokens=COALESCE(output_tokens,?), cached_tokens=COALESCE(cached_tokens,?) WHERE attempt_id=?`,
      [input, output, cached ?? null, attemptId])
  }
  if (status === 'unknown') {
    await tx.execute("UPDATE model_cost_attempts SET status = 'unknown' WHERE id = ?", [attemptId])
    return ledgerResult(null)
  }

  let finished: string | null = null
  if (hold.state === 'open' && resultId !== undefined) {
    const quota = hold.bucket === 'base' ? 'remaining' : 'follow_up_remaining'
    // The policy mutex serializes cross-hold checks, and hold_accounted_result guards the invariant.
    const [charged] = await tx.execute<ResultSetHeader>(`
      UPDATE model_grants SET ${quota} = ${quota} - 1 WHERE id = ? AND ${quota} > 0
      AND NOT EXISTS (
        SELECT 1 FROM model_credit_holds WHERE resource_kind = ? AND resource_id = ? AND result_id = ?
      )
    `, [hold.grant_id, hold.resource_kind, hold.resource_id, resultId])
    if (charged.affectedRows === 1) {
      finished = resultId
      await tx.execute("UPDATE model_credit_holds SET state = 'completed', result_id = ?, slots = 0 WHERE id = ?",
        [finished, hold.id])
    } else {
      await closeHold(tx, hold.id)
    }
  } else if (status === 'failed') {
    await closeHold(tx, hold.id)
  } else if (hold.state === 'open') {
    await tx.execute('UPDATE model_credit_holds SET idle_until = UTC_TIMESTAMP(6) + INTERVAL ? SECOND WHERE id = ?',
      [policy.idle_seconds, hold.id])
  }
  await tx.execute('UPDATE model_cost_attempts SET status = ?, actual = ?, result_id = ? WHERE id = ?',
    [status, String(actual), resultId ?? null, attemptId])

  await tx.execute('UPDATE attempt_metering SET finished_at=UTC_TIMESTAMP(6) WHERE attempt_id=?', [attemptId])
  if (actual! > BigInt(attempt.quote)) {
    await tx.execute('UPDATE model_cost_policy SET halted = TRUE WHERE id = 1')
  }
  const usage = await totals(tx)
  await raiseWarning(tx, policy, usage.actual + usage.held)
  return ledgerResult(finished)
}
