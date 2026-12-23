/**
 * 大尺寸牌图（756px）的读取鉴权。
 *
 * 只允许查看指定版本中已翻开的牌。实时牌局不满足条件时，账号还可凭已保存的快照匹配。
 */

import type { RowDataPacket } from 'mysql2/promise'
import type { Tx } from '../../db/client.js'
import { getSaved } from '../history/snapshots.js'
import { assertOwner, IdentityError, lockActor } from '../identity/guard.js'
import type { Actor } from '../identity/session.js'
import { SessionError } from '../table/errors.js'
import { loadReading } from '../table/turn.js'

export async function canViewLargeCard(
  tx: Tx, actor: Actor, readingId: string, version: string, id: string, now: () => number,
): Promise<boolean> {
  await lockActor(tx, actor)
  const reading = await loadReading(tx, actor, readingId, now).catch(error => {
    if ((error instanceof SessionError && error.statusCode === 410) ||
        (error instanceof IdentityError && error.statusCode === 404)) return undefined
    throw error
  })
  if (reading) {
    const [[session]] = await tx.execute<RowDataPacket[]>(`
      SELECT s.image_manifest_version FROM table_readings r JOIN table_sessions s ON s.id = r.session_id
      WHERE r.id = ?
    `, [readingId])
    if (session?.image_manifest_version === version &&
        reading.snapshot.cards.slice(0, reading.shown).some(card => card.id === id)) return true
  }

  if (actor.kind !== 'account') return false
  const saved = await (async () => {
    await assertOwner(tx, actor, { kind: 'reading', id: readingId })
    return getSaved(tx, actor, readingId)
  })().catch(error => {
    if (error instanceof IdentityError && error.statusCode === 404) return undefined
    throw error
  })
  return saved?.snapshot.kind === 'tarot' && saved.continuation?.imageManifestVersion === version &&
    saved.snapshot.original.reading.cards.some(card => card.id === id)
}
