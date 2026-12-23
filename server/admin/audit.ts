/**
 * 管理员动作审计写入。
 *
 * 与具体管理操作在同一事务中调用，记录 actor、action、target 与变更摘要。
 */

import type { Tx } from '../../db/client.js'
import type { Actor } from '../identity/session.js'
export async function audit(tx: Tx, actor: Actor, action: 'issue' | 'disable' | 'budget', target: string, changes: object) {
  await tx.execute('INSERT INTO admin_audit(actor_id,action,target,changes,occurred_at) VALUES (?,?,?,?,UTC_TIMESTAMP(6))',
    [actor.id, action, target, JSON.stringify(changes)])
}
