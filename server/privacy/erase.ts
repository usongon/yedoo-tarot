/**
 * 擦除编排。
 *
 * 计算目标资源及其关联数据的删除范围。apply 写入删除标记、清理关联数据并生成回执。
 */

import type { RowDataPacket } from 'mysql2/promise'
import type { DeletionScope, EraseChoice, EraseReceipt, EraseRef } from '../../contracts/erasure.js'
import { commandDigest, type Tx } from '../../db/client.js'
import { assertOwner, IdentityError, type ResourceRef } from '../identity/guard.js'
import type { Actor } from '../identity/session.js'
import { disposeJobs } from '../jobs/disposal.js'
import { SessionError } from '../table/errors.js'
import { invalidateQuotes, lockPrivacy, sourceRow } from './journal.js'

type Marker = EraseReceipt['tombstones'][number]
type Scope = Omit<DeletionScope, 'proof'>

function isTable(ref: EraseRef): ref is EraseRef & { kind: 'session' | 'reading' | 'chart' } {
  return ref.kind === 'session' || ref.kind === 'reading' || ref.kind === 'chart'
}

/**
 * 导入和 Worker 写入时，在同一写事务内先锁定身份，再验证目标资源。
 *
 * assertOwner 会拒绝已删除、归属不符或与指定版本不一致的资源。
 */
export async function assertDeletionBarrier(tx: Tx, actor: Actor, ref: ResourceRef) {
  await lockPrivacy(tx, actor)
  await assertOwner(tx, actor, ref)
}

async function versionOf(tx: Tx, actor: Actor, ref: EraseRef) {
  if (!isTable(ref)) {
    const row = await sourceRow(tx, actor, ref.kind as 'journal' | 'memory', ref.id)
    if (!row?.body) throw new IdentityError(404)
    return row.version
  }
  const [[row]] = await tx.execute<(RowDataPacket & { version: number })[]>(
    'SELECT version FROM actor_resources WHERE kind = ? AND id = ? AND actor_id = ? AND NOT deleted', [ref.kind, ref.id, actor.id])
  if (!row) throw new IdentityError(404)
  return row.version
}

async function scopeFor(tx: Tx, actor: Actor, ref: EraseRef): Promise<Scope> {
  const resource = { ...ref, version: await versionOf(tx, actor, ref) }
  if (!isTable(ref)) return { resource, related: [], retainableJournalIds: [] }
  if (ref.kind === 'chart') {
    const [rows] = await tx.execute<(RowDataPacket & Marker & { correction: number })[]>(`
      WITH RECURSIVE family AS (
        SELECT id, version, 0 AS correction FROM actor_resources
        WHERE actor_id = ? AND kind = 'chart' AND NOT deleted AND id = ?
        UNION ALL
        SELECT a.id, a.version, c.fork_id IS NULL FROM family f
        JOIN chart_records c ON (c.fork_id = f.id OR (c.fork_id IS NULL AND c.correction_id = f.id)) AND c.actor_id = ?
        JOIN actor_resources a ON a.id = c.id AND a.kind = 'chart' AND a.actor_id = c.actor_id AND NOT a.deleted
      )
      SELECT 'chart' AS kind, CONVERT(id USING ascii) AS id, version, correction FROM family WHERE id <> ?
      UNION ALL
      SELECT kind, CONVERT(id USING ascii) AS id, version, 0 AS correction FROM privacy_sources
      WHERE actor_id = ? AND kind IN ('journal', 'memory') AND
        JSON_UNQUOTE(JSON_EXTRACT(body, '$.scope.kind')) = 'chart' AND
        JSON_UNQUOTE(JSON_EXTRACT(body, '$.scope.id')) IN (SELECT CONVERT(id USING ascii) FROM family)
      ORDER BY kind, id
    `, [actor.id, ref.id, actor.id, ref.id, actor.id])
    const related = rows.map(({ kind, id, version }) => ({ kind, id, version }))
    return { resource, related,
      retainableJournalIds: related.filter(row => row.kind === 'journal').map(row => row.id),
      retainableChartIds: rows.filter(row => row.correction).map(row => row.id) }
  }

  const [rows] = await tx.execute<(RowDataPacket & Marker)[]>(`
    WITH RECURSIVE selected AS (
      SELECT CONVERT(id USING ascii) AS reading_id FROM actor_resources
      WHERE actor_id = ? AND kind = 'reading' AND ? = 'reading' AND id = ?
      UNION DISTINCT
      SELECT id AS reading_id FROM table_readings
      WHERE IF(? = 'reading', id = ?, session_id = ?)
      UNION DISTINCT
      SELECT reading_id FROM erasure_reading_sessions
      WHERE IF(? = 'reading', reading_id = ?, session_id = ?)
      UNION DISTINCT
      SELECT CONVERT(id USING ascii) AS reading_id FROM history_snapshots
      WHERE actor_id = ? AND kind = 'reading' AND ? = 'session'
        AND COALESCE(continuation->>'$.workingSessionId', continuation->>'$.sessionId') = ?
    ), family AS (
      SELECT reading_id FROM selected
      UNION DISTINCT
      SELECT h.reading_id FROM history_temporary h JOIN family f ON h.source_id = f.reading_id
    ), related_sessions AS (
      SELECT r.session_id FROM table_readings r JOIN family f ON f.reading_id = r.id
      UNION DISTINCT
      SELECT r.session_id FROM erasure_reading_sessions r JOIN family f ON f.reading_id = r.reading_id
    )
    SELECT a.kind, CONVERT(a.id USING ascii) AS id, a.version
      FROM actor_resources a WHERE a.actor_id = ? AND NOT a.deleted AND
      ((a.kind = 'reading' AND (a.id IN (SELECT reading_id FROM family) OR (? = 'reading' AND a.id = ?)))
      OR (a.kind = 'session' AND a.id IN (SELECT session_id FROM related_sessions)))
    UNION DISTINCT
    SELECT p.kind, CONVERT(p.id USING ascii) AS id, p.version FROM privacy_sources p WHERE p.actor_id = ?
      AND p.kind IN ('journal', 'memory') AND JSON_UNQUOTE(JSON_EXTRACT(p.body, '$.scope.kind')) = 'reading'
      AND (JSON_UNQUOTE(JSON_EXTRACT(p.body, '$.scope.id')) IN (SELECT reading_id FROM family)
        OR (? = 'reading' AND JSON_UNQUOTE(JSON_EXTRACT(p.body, '$.scope.id')) = ?))
    ORDER BY kind, id
  `, [actor.id, ref.kind, ref.id, ref.kind, ref.id, ref.id, ref.kind, ref.id, ref.id, actor.id, ref.kind, ref.id, actor.id, ref.kind, ref.id, actor.id, ref.kind, ref.id])
  const related = rows.filter(row => row.kind !== ref.kind || row.id !== ref.id)
    .map(({ kind, id, version }) => ({ kind, id, version }))
  return { resource, related, retainableJournalIds: related.filter(row => row.kind === 'journal').map(row => row.id) }
}

async function recordMarker(tx: Tx, actor: Actor, marker: Marker, detached: boolean) {
  await tx.execute(`
    INSERT INTO erasure_markers (actor_id, kind, id, version, detached) VALUES (?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE version = ?, detached = ?
  `, [actor.id, marker.kind, marker.id, marker.version, detached, marker.version, detached])
}

async function eraseSource(tx: Tx, actor: Actor, marker: Marker, detached: boolean) {
  await tx.execute(`
    UPDATE privacy_sources SET version = ?, body = IF(?, JSON_SET(body, '$.scope', JSON_OBJECT('kind', 'personal')), NULL)
    WHERE actor_id = ? AND kind = ? AND id = ?
  `, [marker.version, detached, actor.id, marker.kind, marker.id])
  if (!detached) await retireCommands(tx, actor, marker.id, ['privacy.create.' + marker.kind])
  if (marker.kind === 'memory') {
    await tx.execute('DELETE FROM privacy_events WHERE actor_id = ? AND memory_id = ?', [actor.id, marker.id])
  } else {
    await invalidateQuotes(tx, actor, marker.id, false)
  }
}

async function retireCommands(tx: Tx, actor: Actor, id: string, actions: string[]) {
  const filters = `actor = ? AND result_id = ? AND action IN (${actions.map(() => '?').join(', ')})`
  const args = [Buffer.from(actor.id), id, ...actions]
  await tx.execute(`INSERT INTO erased_command_keys SELECT actor, action, UNHEX(SHA2(command_key, 256)) FROM commands WHERE ${filters}`, args)
  await tx.execute(`DELETE FROM commands WHERE ${filters}`, args)
}

async function eraseTable(tx: Tx, actor: Actor, marker: Marker) {
  const { kind, id } = marker
  if (kind === 'reading' || kind === 'chart') await disposeJobs(tx, actor, { kind, id })
  if (kind === 'chart') {
    await tx.execute('DELETE FROM privacy_turns WHERE reading_id = ?', [id])
    await tx.execute('DELETE FROM privacy_events WHERE actor_id = ? AND reading_id = ?', [actor.id, id])
    await retireCommands(tx, actor, id, ['chart.create.v2', 'chart.promote'])
    await tx.execute("DELETE FROM history_snapshots WHERE actor_id = ? AND kind = 'chart' AND id = ?", [actor.id, id])
    await tx.execute('DELETE FROM chart_records WHERE actor_id = ? AND id = ?', [actor.id, id])
    await tx.execute("DELETE FROM actor_resources WHERE actor_id = ? AND kind = 'chart' AND id = ?", [actor.id, id])
    await tx.execute(`
      UPDATE privacy_sources SET version = version + 1, body = NULL
      WHERE actor_id = ? AND kind = 'local-journal'
      AND JSON_UNQUOTE(JSON_EXTRACT(body, '$.scope.kind')) = 'chart'
      AND JSON_UNQUOTE(JSON_EXTRACT(body, '$.scope.id')) = ?
    `, [actor.id, id])
    return
  }
  const actions = kind === 'session'
    ? ['session.start', 'session.reshuffle']
    : ['reading.reveal', 'reading.reveal.original', 'reading.turn', 'history.resume', 'history.promote']
  await retireCommands(tx, actor, id, actions)
  await tx.execute('DELETE FROM actor_resources WHERE actor_id = ? AND kind = ? AND id = ?', [actor.id, kind, id])
  if (kind === 'session') {
    await tx.execute('DELETE FROM table_sessions WHERE id = ?', [id])
    return
  }
  const [[live]] = await tx.execute<(RowDataPacket & { session_id: string })[]>('SELECT session_id FROM table_readings WHERE id = ?', [id])
  await tx.execute("DELETE FROM history_snapshots WHERE actor_id = ? AND kind = 'reading' AND id = ?", [actor.id, id])
  await tx.execute(`
    UPDATE privacy_sources p JOIN privacy_events e ON e.actor_id = p.actor_id
      AND e.memory_id = p.id AND e.source_version = p.version
    SET p.consumed = TRUE
    WHERE p.actor_id = ? AND p.kind = 'memory' AND e.reading_id = ?
      AND e.visible AND JSON_UNQUOTE(JSON_EXTRACT(p.body, '$.mode')) = 'once'
  `, [actor.id, id])
  await tx.execute('DELETE FROM privacy_events WHERE actor_id = ? AND reading_id = ?', [actor.id, id])
  const [localSources] = await tx.execute<(RowDataPacket & { id: string })[]>(`
    SELECT CONVERT(id USING ascii) COLLATE ascii_bin AS id FROM privacy_sources
    WHERE actor_id = ? AND kind = 'local-journal' AND JSON_UNQUOTE(JSON_EXTRACT(body, '$.scope.id')) = ?
    UNION DISTINCT
    SELECT CONVERT(q.id USING ascii) COLLATE ascii_bin FROM privacy_turns t
      JOIN JSON_TABLE(t.quotes, '$[*]' COLUMNS(id VARCHAR(128) PATH '$.id', is_local BOOLEAN PATH '$.local')) q
    WHERE t.reading_id = ? AND q.is_local
  `, [actor.id, id, id])
  for (const source of localSources) {
    await invalidateQuotes(tx, actor, source.id, true)
    await tx.execute(`
      UPDATE privacy_sources SET version = version + 1, body = NULL
      WHERE actor_id = ? AND kind = 'local-journal' AND id = ? AND body IS NOT NULL
    `, [actor.id, source.id])
  }
  await tx.execute('DELETE FROM privacy_turns WHERE reading_id = ?', [id])
  await tx.execute('DELETE FROM erasure_daily_readings WHERE actor_id = ? AND reading_id = ?', [actor.id, id])
  await tx.execute('DELETE FROM history_private WHERE reading_id = ?', [id])
  await tx.execute('DELETE FROM table_readings WHERE id = ?', [id])
  if (live) await tx.execute('DELETE FROM table_sessions WHERE id = ?', [live.session_id])
  await tx.execute('DELETE FROM history_temporary WHERE reading_id = ?', [id])
  await tx.execute('DELETE FROM erasure_reading_sessions WHERE reading_id = ?', [id])
}

async function committedChartReceipts(tx: Tx, actor: Actor, tombstones: Marker[]) {
  const branches = new Set(tombstones.filter(marker => marker.kind === 'chart').map(marker => marker.id))
  if (actor.kind !== 'guest' || !branches.size) return {}
  const [rows] = await tx.execute<(RowDataPacket & {
    id: string; version: number; receipt: string; branchId: string
  })[]>(`
    SELECT c.id, a.version, LOWER(HEX(c.receipt_digest)) AS receipt,
      JSON_UNQUOTE(JSON_EXTRACT(c.receipt_claim, '$.id')) AS branchId
    FROM chart_records c JOIN actor_resources a ON a.kind = 'chart' AND a.id = c.id AND a.actor_id = c.actor_id
    WHERE c.actor_id = ? AND NOT a.deleted AND c.receipt_claim IS NOT NULL
  `, [actor.id])
  const committedChartReceipts = rows.filter(row => branches.has(row.branchId))
    .map(({ id, version, receipt, branchId }) => ({ id, version, receipt, branchId }))
  return committedChartReceipts.length ? { committedChartReceipts } : {}
}

async function apply(tx: Tx, actor: Actor, scope: Scope, retainJournalIds: string[], retainChartIds: string[] = []): Promise<EraseReceipt> {
  if (retainJournalIds.some(id => !scope.retainableJournalIds.includes(id)) ||
      retainChartIds.some(id => !scope.retainableChartIds?.includes(id))) throw new SessionError(409)
  const tombstones: Marker[] = []
  const detachedJournals: EraseReceipt['detachedJournals'] = []
  const resources = [scope.resource, ...scope.related]
  for (const entry of resources.filter(isTable)
    .sort((left, right) => Number(right.kind === 'session') - Number(left.kind === 'session'))) {
    if (isTable(entry)) await assertOwner(tx, actor, entry)
  }
  for (const entry of resources) {
    if (entry.kind === 'chart' && retainChartIds.includes(entry.id)) continue
    const marker = { ...entry, version: entry.version + 1 }
    const detached = marker.kind === 'journal' && retainJournalIds.includes(marker.id)
    await recordMarker(tx, actor, marker, detached)
    if (detached) detachedJournals.push({ id: marker.id, version: marker.version })
    else tombstones.push(marker)
  }
  for (const note of detachedJournals) await eraseSource(tx, actor, { ...note, kind: 'journal' }, true)
  // Delete rows under the session foreign key before deleting the session.
  for (const kind of ['journal', 'memory', 'chart', 'reading', 'session'] as const) {
    for (const marker of tombstones.filter(item => item.kind === kind)) {
      if (isTable(marker)) await eraseTable(tx, actor, marker)
      else await eraseSource(tx, actor, marker, false)
    }
  }
  return { tombstones, detachedJournals, ...await committedChartReceipts(tx, actor, tombstones) }
}

/** 每日一牌撤回的内部入口：按 reading 家族走通用 scope/apply，不要求客户端持有 proof。 */
export async function eraseDailyReading(tx: Tx, actor: Actor, id: string) {
  await lockPrivacy(tx, actor)
  return apply(tx, actor, await scopeFor(tx, actor, { kind: 'reading', id }), [])
}

/** 删除手记或记忆前比对预期版本，防止误删预览后更新的内容。 */
export async function erasePrivateSource(tx: Tx, actor: Actor, ref: EraseRef, expectedVersion: number) {
  await lockPrivacy(tx, actor)
  const scope = await scopeFor(tx, actor, ref)
  if (scope.resource.version !== expectedVersion) throw new SessionError(409)
  return apply(tx, actor, scope, [])
}

/**
 * 构造某个事务内的擦除服务（preview / erase / feed）。
 *
 * proof 绑定 actor 与完整删除范围；erase 会重新计算 scope 并核对 version+proof，成功后把同一
 * 回执与请求摘要保存到 erasure_commands，保证同幂等键重试可以安全回放。
 */
export function createErasure(tx: Tx, secret: Buffer) {
  const proofFor = (actor: Actor, scope: Scope) => commandDigest(secret, { actor: actor.id, ...scope }).toString('hex')

  async function deletionPreview(actor: Actor, ref: EraseRef): Promise<DeletionScope> {
    await lockPrivacy(tx, actor)
    const scope = await scopeFor(tx, actor, ref)
    return { ...scope, proof: proofFor(actor, scope) }
  }

  async function erase(actor: Actor, { ref, key, version, proof, retainJournalIds, retainChartIds = [] }: EraseChoice): Promise<EraseReceipt> {
    if (!key || Buffer.byteLength(key) > 255) throw new SessionError(422)
    await lockPrivacy(tx, actor)
    const keyDigest = commandDigest(secret, { action: 'erase', key })
    const retained = [...retainJournalIds].sort()
    const retainedCharts = [...retainChartIds].sort()
    const requestDigest = commandDigest(secret, { ref, version, proof, retainJournalIds: retained,
      ...(retainedCharts.length && { retainChartIds: retainedCharts }) })
    const [[prior]] = await tx.execute<(RowDataPacket & { request_digest: Buffer; receipt: EraseReceipt })[]>(
      'SELECT request_digest, receipt FROM erasure_commands WHERE actor_id = ? AND key_digest = ?', [actor.id, keyDigest])
    if (prior) {
      if (!prior.request_digest.equals(requestDigest)) throw new SessionError(409)
      return prior.receipt
    }
    const scope = await scopeFor(tx, actor, ref)
    if (scope.resource.version !== version || proofFor(actor, scope) !== proof) throw new SessionError(409)
    const receipt = await apply(tx, actor, scope, retained, retainedCharts)
    await tx.execute('INSERT INTO erasure_commands VALUES (?, ?, ?, ?)',
      [actor.id, keyDigest, requestDigest, JSON.stringify(receipt)])
    return receipt
  }

  async function feed(actor: Actor): Promise<EraseReceipt> {
    const [rows] = await tx.execute<(RowDataPacket & Marker & { detached: number })[]>(`
      SELECT kind, CONVERT(id USING ascii) AS id, version, detached
      FROM erasure_markers WHERE actor_id = ? ORDER BY kind, id
    `, [actor.id])
    const tombstones = rows.filter(row => !row.detached).map(({ kind, id, version }) => ({ kind, id, version }))
    return {
      tombstones, ...await committedChartReceipts(tx, actor, tombstones),
      detachedJournals: rows.filter(row => row.detached).map(({ id, version }) => ({ id, version })),
    }
  }

  return { deletionPreview, erase, feed }
}
