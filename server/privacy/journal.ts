import { randomUUID } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import { validTrigger, type Journal, type JournalView, type Memory, type MemoryView, type TurnTarget } from '../../contracts/privacy.js'
import type { Tx } from '../../db/client.js'
import { isPrivate } from '../history/temporary.js'
import { assertOwner, IdentityError, lockActor } from '../identity/guard.js'
import type { Actor } from '../identity/session.js'
import { SessionError } from '../table/errors.js'
import { loadReading } from '../table/turn.js'

export type SourceKind = 'journal' | 'memory' | 'local-journal'
type Bodies = { journal: Journal; memory: Memory }
type Views = { journal: JournalView; memory: MemoryView }
export interface SourceRow extends RowDataPacket {
  id: string
  version: number
  body: Journal | Memory | null
  consumed: number
}

export const lockPrivacy = lockActor

export async function activeTarget(tx: Tx, actor: Actor, { target, turn }: TurnTarget, now: () => number) {
  if (target.kind === 'chart') {
    await assertOwner(tx, actor, target)
    const [[row]] = await tx.execute<(RowDataPacket & { expires_ms: number | null; initial: number; turn_id: string; fork_id: string | null; fork_version: number | null })[]>(`
      SELECT c.expires_ms, c.turn_id, c.fork_id, c.fork_version, JSON_TYPE(JSON_EXTRACT(c.body, '$.initial')) = 'OBJECT' AS initial
      FROM chart_records c WHERE c.id = ? AND c.body IS NOT NULL
    `, [target.id])
    if (!row || (row.expires_ms !== null && row.expires_ms <= now())) throw new IdentityError(404)
    if (!row.initial || row.turn_id !== turn) throw new SessionError(409)
    if (row.fork_id && row.fork_version !== null) {
      await assertOwner(tx, actor, { kind: 'chart', id: row.fork_id, version: row.fork_version })
    }
    return { expires_ms: row.expires_ms ?? now() + 86_400_000, revision: target.version,
      snapshot: { question: null }, private: row.fork_id !== null }
  }
  const row = await loadReading(tx, actor, target.id, now)
  if (row.revision !== target.version || row.current_turn !== turn) throw new SessionError(409)
  if (await isPrivate(tx, actor, target.id)) throw new IdentityError(404)
  return { ...row, private: false }
}

export async function scopeAllowed(tx: Tx, actor: Actor, scope: Journal['scope'] | Memory['scope'], now = Date.now) {
  if (scope.kind !== 'personal') {
    await assertOwner(tx, actor, scope)
    if (scope.kind === 'reading' && await isPrivate(tx, actor, scope.id)) throw new IdentityError(404)
    if (scope.kind === 'chart') {
      const [[row]] = await tx.execute<RowDataPacket[]>(
        `SELECT 1 FROM chart_records WHERE id = ? AND actor_id = ? AND fork_id IS NULL AND body IS NOT NULL
         AND IF(? = 'account', expires_ms IS NULL, expires_ms > ?)`, [scope.id, actor.id, actor.kind, now()])
      if (!row) throw new IdentityError(404)
    }
  }
}

export async function sourceRow(tx: Tx, actor: Actor, kind: SourceKind, id: string) {
  const [[row]] = await tx.execute<SourceRow[]>(`
    SELECT CONVERT(id USING ascii) AS id, version, body, consumed
    FROM privacy_sources WHERE actor_id = ? AND kind = ? AND id = ?
  `, [actor.id, kind, id])
  return row
}

export async function invalidateQuotes(tx: Tx, actor: Actor, id: string, local: boolean) {
  // The revision and grant cover the entire approved set.
  await tx.execute(`
    UPDATE privacy_turns t JOIN actor_resources a ON a.kind IN ('reading', 'chart') AND a.id = t.reading_id
    SET t.quotes = JSON_ARRAY(), t.grant_id = NULL, t.grant_revision = t.grant_revision + 1
    WHERE a.actor_id = ? AND JSON_CONTAINS(t.quotes,
      IF(?, JSON_OBJECT('id', ?, 'local', TRUE), JSON_OBJECT('id', ?)))
  `, [actor.id, local, id, id])
}

export function createSourceStore(tx: Tx, now: () => number) {
  function account(actor: Actor) {
    if (actor.kind !== 'account') throw new IdentityError(404)
    return lockPrivacy(tx, actor)
  }

  function view<K extends keyof Bodies>(kind: K, row: SourceRow): Views[K] {
    const body = row.body!
    const projected = { ...body, id: row.id, version: row.version }
    return (kind === 'memory' ? { ...projected, consumed: Boolean(row.consumed) } : projected) as Views[K]
  }

  async function get<K extends keyof Bodies>(actor: Actor, kind: K, id: string) {
    await account(actor)
    const row = await sourceRow(tx, actor, kind, id)
    if (!row?.body) throw new IdentityError(404)
    await scopeAllowed(tx, actor, row.body.scope, now)
    return view(kind, row)
  }

  async function list<K extends keyof Bodies>(actor: Actor, kind: K) {
    await account(actor)
    const [rows] = await tx.execute<SourceRow[]>(`
      SELECT CONVERT(id USING ascii) AS id, version, body, consumed FROM privacy_sources
      WHERE actor_id = ? AND kind = ? AND body IS NOT NULL ORDER BY id
    `, [actor.id, kind])
    const visible: Views[K][] = []
    for (const row of rows) {
      try {
        await scopeAllowed(tx, actor, row.body!.scope, now)
        visible.push(view(kind, row))
      } catch (error) {
        if (!(error instanceof IdentityError) || error.statusCode !== 404) throw error
      }
    }
    return visible
  }

  async function write<K extends keyof Bodies>(actor: Actor, kind: K, body: Bodies[K], id = randomUUID() as string, expectedVersion = 0) {
    await account(actor)
    if (!body.text.trim() || ('trigger' in body && (!validTrigger(body.trigger) || !validExpiry(body.expiresAt, now())))) throw new SessionError(422)
    const row = await sourceRow(tx, actor, kind, id)
    if (expectedVersion) {
      if (!row?.body) throw new IdentityError(404)
      await scopeAllowed(tx, actor, row.body.scope, now)
      if (row.version !== expectedVersion) throw new SessionError(409)
      if (Boolean(row.consumed) && 'mode' in body && body.mode === 'once') throw new SessionError(409)
    }
    await scopeAllowed(tx, actor, body.scope, now)
    const revision = expectedVersion + 1
    if (expectedVersion) {
      await tx.execute('UPDATE privacy_sources SET body = ?, version = ?, consumed = FALSE WHERE actor_id = ? AND kind = ? AND id = ?',
        [JSON.stringify(body), revision, actor.id, kind, id])
    } else {
      await tx.execute('INSERT INTO privacy_sources (actor_id, kind, id, version, body) VALUES (?, ?, ?, ?, ?)',
        [actor.id, kind, id, revision, JSON.stringify(body)])
    }
    return view(kind, { id, version: revision, body, consumed: 0 } as SourceRow)
  }

  async function remove(actor: Actor, kind: keyof Bodies, id: string, expectedVersion?: number) {
    await account(actor)
    const row = await sourceRow(tx, actor, kind, id)
    if (!row) throw new IdentityError(404)
    if (expectedVersion !== undefined && row.version !== expectedVersion) throw new SessionError(409)
    if (row.body) {
      await tx.execute('UPDATE privacy_sources SET version = version + 1, body = NULL WHERE actor_id = ? AND kind = ? AND id = ?',
        [actor.id, kind, id])
    }
  }

  return { get, list, write, remove }
}

function validExpiry(value: string, now: number) {
  const timestamp = Date.parse(value)
  return timestamp > now && new Date(timestamp).toISOString() === (value.includes('.') ? value : value.replace('Z', '.000Z'))
}
