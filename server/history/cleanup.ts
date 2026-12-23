/**
 * 临时数据清理。
 *
 * 由 Worker 周期调用：处理过期任务/hold、邮件发送记录、每日 claim、过期 reading/chart、分支提案与孤儿隐私事件。
 * 过期清理不会写入用户主动删除时使用的擦除标记。
 */

import type { ResultSetHeader } from 'mysql2/promise'
import { transaction, type Tx } from '../../db/client.js'
import { expireHolds } from '../access/ledger.js'
import { disposeExpiredJobs } from '../jobs/disposal.js'
import { cleanupDaily } from '../table/daily.js'
import { cleanupEmailDeliveryAttempts } from '../identity/email-delivery-limits.js'

export interface CleanupCount {
  readings: number
  sessions: number
}

export async function cleanTemporary(now: Date, run = transaction): Promise<CleanupCount> {
  await run(tx => disposeExpiredJobs(tx, now))
  await run(tx => expireHolds(tx, 100))
  await run(tx => cleanupEmailDeliveryAttempts(tx, now.getTime()))
  return run((tx: Tx) => cleanExpired(tx, now))
}

async function cleanExpired(tx: Tx, now: Date): Promise<CleanupCount> {
  await cleanupDaily(tx, now)
  await tx.execute("UPDATE chart_records SET body = NULL WHERE expires_ms <= ? AND body IS NOT NULL", [now.getTime()])
  await tx.execute("DELETE FROM chart_branch_proposals WHERE expires_ms <= ?", [now.getTime()])
  const [readings] = await tx.execute<ResultSetHeader>('DELETE FROM table_readings WHERE expires_ms <= ?', [now.getTime()])
  await tx.execute(`
    DELETE e FROM privacy_events e LEFT JOIN table_readings r ON r.id = e.reading_id
    LEFT JOIN chart_records c ON c.id = e.reading_id AND c.body IS NOT NULL
    WHERE r.id IS NULL AND c.id IS NULL AND (NOT e.visible OR e.acknowledged)
      AND NOT EXISTS (SELECT 1 FROM interpretation_deliveries d JOIN interpretation_jobs j ON j.id = d.job_id
        WHERE d.event_id = e.id AND d.official AND j.status = 'complete' AND j.durable AND NOT e.acknowledged)
  `)
  await tx.execute(`
    UPDATE privacy_turns SET quotes = JSON_ARRAY(), grant_id = NULL
    WHERE expires_ms <= ? AND grant_id IS NOT NULL
  `, [now.getTime()])
  await tx.execute(`
    DELETE p FROM privacy_turns p LEFT JOIN table_readings r ON r.id = p.reading_id
    LEFT JOIN chart_records c ON c.id = p.reading_id AND c.body IS NOT NULL
    WHERE r.id IS NULL AND c.id IS NULL
  `)
  // Keep body-free fork lineage so later deletion can find expired descendants.
  const [sessions] = await tx.execute<ResultSetHeader>(`
    DELETE s FROM table_sessions s LEFT JOIN table_readings r ON r.session_id = s.id
    WHERE r.id IS NULL AND s.expires_ms <= ?
  `, [now.getTime()])
  return { readings: readings.affectedRows, sessions: sessions.affectedRows }
}
