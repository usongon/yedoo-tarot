/**
 * 取消/取代短任务的结算栅栏。
 *
 * final 合读前等待被取代的 group 任务结束计费；通过 short 状态与 hold 结算避免重复扣费或并发抢跑。
 */

import { setTimeout as delay } from 'node:timers/promises'
import type { RowDataPacket } from 'mysql2/promise'
import type { Tx } from '../../db/client.js'
import { AdmissionError } from '../access/ledger.js'
import type { IdentityDeps } from '../identity/session.js'
import { SessionError } from '../table/errors.js'

export interface ShortSettlementTarget {
  actorId: string
  readingId: string
  version: number
}

export class SupersededShortPending extends SessionError {
  constructor(readonly target: ShortSettlementTarget) { super(409) }
}

export async function supersededShortStatus(tx: Tx, target: ShortSettlementTarget) {
  const [attempts] = await tx.execute<RowDataPacket[]>(`
    SELECT a.status, j.lease_until > UTC_TIMESTAMP(6) AS active
    FROM interpretation_jobs j JOIN model_cost_attempts a ON a.id = j.attempt_id
    WHERE j.actor_id = ? AND j.resource_kind = 'reading' AND j.resource_id = ?
      AND j.resource_version < ? AND j.purpose = 'group' AND j.disposed
      AND a.status IN ('dispatched', 'unknown')
  `, [target.actorId, target.readingId, target.version])
  if (attempts.some(attempt => attempt.status === 'unknown' || !attempt.active)) return 'unknown'
  return attempts.length ? 'dispatched' : 'settled'
}

/**
 * final 入队前等待被取代的 short/group 任务完成结算。
 *
 * 每 500ms 复查一次。费用未知或租约已失效时返回 429，超时和断开连接由调用方通过信号中止。
 */
export async function waitForShortSettlement(
  run: IdentityDeps['transaction'], target: ShortSettlementTarget, signal: AbortSignal,
) {
  signal.throwIfAborted()
  let rejectAbort!: (reason: unknown) => void
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject })
  const abort = () => rejectAbort(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    while (true) {
      const status = await Promise.race([run(tx => supersededShortStatus(tx, target)), aborted])
      signal.throwIfAborted()
      if (status === 'settled') return
      if (status === 'unknown') throw new AdmissionError(429)
      await delay(500, undefined, { signal })
    }
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
