/**
 * 账号历史快照存取。
 *
 * 读取/写入 history_snapshots、列出每 id 最新版本、保存 continuation 与删除；对外只接受服务端可信投影。
 */

import { lockActor } from '../identity/guard.js'
import { Value } from '@sinclair/typebox/value'
import type { RowDataPacket } from 'mysql2/promise'
import type { CatalogVersions } from '../../contracts/catalog.js'
import { isSnapshot, unsaved, type SaveResult, type Snapshot } from '../../contracts/history.js'
import type { Tx } from '../../db/client.js'
import { assertOwner, IdentityError } from '../identity/guard.js'
import type { createSessionService } from '../table/session.js'
import type { ReadingSnapshot } from '../table/turn.js'
import type { Actor } from '../identity/session.js'

export interface Continuation extends CatalogVersions {
  sessionId: string
  workingSessionId?: string
  keyVersion: string
  positions: number[]
}

interface SavedRow extends RowDataPacket {
  snapshot: Snapshot
  continuation: Continuation | null
}

interface SourceRow extends RowDataPacket {
  session_id: string
  shuffle_session_id: string | null
  is_fork: number
  key_version: Buffer
  deck_version: string
  meaning_version: string
  image_manifest_version: string
  positions: number[] | null
  cards: ReadingSnapshot['cards']
}

export async function getContinuation(
  tx: Tx, id: string, resolveChoices: ReturnType<typeof createSessionService>['resolveChoices'],
): Promise<Continuation> {
  const [[row]] = await tx.execute<SourceRow[]>(`
    SELECT r.session_id, a.shuffle_session_id, f.reading_id IS NOT NULL AS is_fork, s.key_version, s.deck_version, s.meaning_version, s.image_manifest_version, p.positions,
      JSON_EXTRACT(r.snapshot, '$.cards') AS cards
    FROM table_readings r JOIN table_sessions s ON s.id = r.session_id
    LEFT JOIN history_temporary f ON f.reading_id = r.id
    LEFT JOIN history_shuffle_alias a ON a.session_id = s.id
    LEFT JOIN reading_selections p ON p.reading_id = r.id WHERE r.id = ?
  `, [id])
  if (!row) throw new IdentityError(404)
  const keyVersion = row.key_version.toString()
  const sessionId = row.shuffle_session_id ?? row.session_id
  let positions = row.positions
  if (!positions) {
    // Earlier temporary rows stored the locked cards but not their positions.
    const deck = resolveChoices(keyVersion, sessionId)
    positions = row.cards.map(card =>
      deck?.findIndex(choice => choice.cardId === card.id && choice.orientation === card.orientation) ?? -1)
    if (positions.some(position => position < 0)) throw new IdentityError(404)
  }
  return {
    sessionId, ...(row.shuffle_session_id && !row.is_fork && { workingSessionId: row.session_id }), keyVersion,
    deckVersion: row.deck_version, meaningVersion: row.meaning_version,
    imageManifestVersion: row.image_manifest_version, positions,
  }
}

// This entry point takes a trusted server projection. Public callers provide a
// resource ID and expected version, never snapshot contents for account writes.
export async function saveSnapshot(tx: Tx, owner: Actor, item: Snapshot, continuation?: Continuation): Promise<SaveResult> {
  await lockActor(tx, owner)
  if (owner.kind !== 'account') throw new IdentityError(404)
  if (!isSnapshot(item) || (item.kind === 'tarot' && item.receipt)) throw new TypeError('Invalid server snapshot')
  const ref = item.kind === 'tarot'
    ? { kind: 'reading' as const, id: item.original.reading.id, version: item.original.reading.version }
    : { kind: 'chart' as const, id: item.chart.chartId, version: item.version }
  await assertOwner(tx, owner, ref)
  await tx.execute(`
    INSERT INTO history_snapshots (kind, id, actor_id, version, snapshot, continuation)
    VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE version = history_snapshots.version
  `, [ref.kind, ref.id, owner.id, ref.version, JSON.stringify(item), continuation ? JSON.stringify(continuation) : null])
  const [[saved]] = await tx.execute<SavedRow[]>(`
    SELECT snapshot, continuation FROM history_snapshots
    WHERE kind = ? AND id = ? AND version = ? AND actor_id = ? FOR UPDATE
  `, [ref.kind, ref.id, ref.version, owner.id])
  return saved && Value.Equal(saved.snapshot, item) && Value.Equal(saved.continuation, continuation ?? null)
    ? { saved: true } : unsaved
}

export async function getSaved(tx: Tx, owner: Actor, id: string): Promise<SavedRow> {
  if (owner.kind !== 'account') throw new IdentityError(404)
  const [[row]] = await tx.execute<SavedRow[]>(`
    SELECT h.snapshot, h.continuation FROM history_snapshots h
    JOIN actor_resources r ON r.kind = h.kind AND r.id = h.id AND r.actor_id = h.actor_id AND NOT r.deleted
    WHERE h.actor_id = ? AND h.id = ? ORDER BY h.version DESC LIMIT 1 FOR UPDATE
  `, [owner.id, id])
  if (!row) throw new IdentityError(404)
  return row
}

export async function hasSavedReading(tx: Tx, actor: Actor, id: string): Promise<boolean> {
  const [[row]] = await tx.execute<RowDataPacket[]>(`
    SELECT 1 FROM history_snapshots
    WHERE kind = 'reading' AND id = ? AND actor_id = ? LIMIT 1 FOR UPDATE
  `, [id, actor.id])
  return Boolean(row)
}

export async function listSaved(tx: Tx, owner: Actor): Promise<Snapshot[]> {
  if (owner.kind !== 'account') throw new IdentityError(404)
  const [rows] = await tx.execute<SavedRow[]>(`
    SELECT h.snapshot FROM history_snapshots h
    JOIN actor_resources r ON r.kind = h.kind AND r.id = h.id AND r.actor_id = h.actor_id AND NOT r.deleted
    WHERE h.actor_id = ? AND h.version = (
      SELECT MAX(v.version) FROM history_snapshots v WHERE v.kind = h.kind AND v.id = h.id
    ) ORDER BY h.id, h.kind
  `, [owner.id])
  return rows.map(row => row.snapshot)
}

export async function removeSavedReading(tx: Tx, owner: Actor, id: string): Promise<void> {
  await tx.execute("DELETE FROM history_snapshots WHERE kind = 'reading' AND id = ? AND actor_id = ?", [id, owner.id])
}
