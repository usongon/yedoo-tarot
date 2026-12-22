import type { RowDataPacket } from 'mysql2/promise'
import type { Tx } from '../../db/client.js'
import type { Actor } from './session.js'

export class IdentityError extends Error {
  constructor(readonly statusCode: 401 | 403 | 404 | 409 | 422 | 429 | 503) {
    super('Identity check failed')
  }
}

export interface ResourceRef {
  kind: 'session' | 'reading' | 'job' | 'chart'
  id: string
  version?: number
}

type VersionedResource = ResourceRef & { version: number }

export async function lockActor(tx: Tx, actor: Actor): Promise<void> {
  const [[row]] = await tx.execute<RowDataPacket[]>('SELECT kind FROM actors WHERE id = ? FOR UPDATE', [actor.id])
  if (row?.kind !== actor.kind) throw new IdentityError(404)
}

export async function assertOwner(tx: Tx, actor: Actor, ref: ResourceRef): Promise<void> {
  if (ref.kind === 'session' || ref.kind === 'reading' || ref.kind === 'chart') {
    const [[erased]] = await tx.execute<RowDataPacket[]>(
      'SELECT 1 FROM erasure_markers WHERE actor_id = ? AND kind = ? AND id = ? AND NOT detached',
      [actor.id, ref.kind, ref.id])
    if (erased) throw new IdentityError(404)
  }
  if (ref.kind === 'reading') {
    const [[fork]] = await tx.execute<(RowDataPacket & { source_id: string })[]>(
      'SELECT source_id FROM history_temporary WHERE reading_id = ?', [ref.id])
    if (fork) await assertOwner(tx, actor, { kind: 'reading', id: fork.source_id })
  }
  const [[row]] = await tx.execute<RowDataPacket[]>(`
    SELECT version FROM actor_resources
    WHERE kind = ? AND id = ? AND actor_id = ? AND NOT deleted FOR UPDATE
  `, [ref.kind, ref.id, actor.id])
  if (!row || (ref.version !== undefined && ref.version !== row.version)) throw new IdentityError(404)
}

// Call in the same transaction as the corresponding resource write.
export async function registerResource(tx: Tx, actor: Actor, ref: VersionedResource): Promise<void> {
  await lockActor(tx, actor)
  if (ref.kind === 'session' || ref.kind === 'reading' || ref.kind === 'chart') {
    const [[erased]] = await tx.execute<RowDataPacket[]>(
      'SELECT 1 FROM erasure_markers WHERE actor_id = ? AND kind = ? AND id = ?',
      [actor.id, ref.kind, ref.id])
    if (erased) throw new IdentityError(404)
  }
  await tx.execute('INSERT INTO actor_resources (kind, id, actor_id, version) VALUES (?, ?, ?, ?)',
    [ref.kind, ref.id, actor.id, ref.version])
}

export async function updateResource(tx: Tx, actor: Actor, ref: VersionedResource, next: {
  version: number
  deleted?: boolean
}): Promise<void> {
  await lockActor(tx, actor)
  await assertOwner(tx, actor, ref)
  if (next.version <= ref.version) throw new RangeError('Resource version must increase')
  await tx.execute('UPDATE actor_resources SET version = ?, deleted = ? WHERE kind = ? AND id = ?',
    [next.version, next.deleted ?? false, ref.kind, ref.id])
}
