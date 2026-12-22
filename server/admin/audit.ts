import type { Tx } from '../../db/client.js'
import type { Actor } from '../identity/session.js'
export async function audit(tx: Tx, actor: Actor, action: 'issue' | 'disable' | 'budget', target: string, changes: object) {
  await tx.execute('INSERT INTO admin_audit(actor_id,action,target,changes,occurred_at) VALUES (?,?,?,?,UTC_TIMESTAMP(6))',
    [actor.id, action, target, JSON.stringify(changes)])
}
