/**
 * 解读结果可见性判断。
 *
 * 恢复临时解读时，根据授权来源判断输出能否再次展示。
 */

import type { RowDataPacket } from 'mysql2/promise'
import type { Tx } from '../../db/client.js'
import type { Actor } from '../identity/session.js'
import { createPrivacyService, type PrivacyRef } from '../privacy/memory.js'

// Durable history holds the published owner copy. Working results with private
// sources retain their original grant/turn binding, even after a version bump.
/**
 * 检查恢复结果所需的额外隐私条件，调用方另行校验资源归属。
 *
 * 查不到任务或结果已持久化时直接放行。其余任务若已作废则拒绝。
 * 带授权来源的临时结果还要根据输入、回合和来源重新检查可见性。
 */
export async function canReadJobResult(tx: Tx, actor: Actor, jobId: string, now: () => number): Promise<boolean> {
  const [[job]] = await tx.execute<RowDataPacket[]>(`SELECT status, disposed, durable, authorized_refs,
    resource_kind, resource_id, resource_version, input_body FROM interpretation_jobs WHERE actor_id = ? AND id = ?`,
    [actor.id, jobId])
  if (!job || job.durable) return true
  if (job.disposed) return false
  const lines: { source: PrivacyRef; eventId?: string }[] = job.authorized_refs ?? []
  if (!lines.length) return true
  const input = job.input_body
  if (!input) return false
  let turn = input.turn
  if (!turn) {
    const [[ref]] = await tx.execute<RowDataPacket[]>(`SELECT turn_id FROM privacy_turns WHERE reading_id = ?
      AND grant_id = ? LIMIT 1`, [job.resource_id, lines.find(line => line.source.grantId)?.source.grantId ?? ''])
    turn = ref?.turn_id ?? ''
  }
  return createPrivacyService(tx, now).canRecoverOutput(actor, {
    target: { kind: job.resource_kind, id: job.resource_id, version: job.resource_version }, turn,
  }, lines)
}
