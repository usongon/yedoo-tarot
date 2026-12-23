/**
 * 身份/所有权守卫。
 *
 * `lockActor` 统一锁定 actor；`assertOwner` 检查 actor_resources 与 erasure_markers；注册/更新资源版本，防止跨身份或删除后复用。
 */

import type { RowDataPacket } from 'mysql2/promise'
import type { Tx } from '../../db/client.js'
import type { Actor } from './session.js'

/** 身份/所有权错误的 HTTP 语义（401/403/404/409/422/429/503）；由 API 统一翻译。 */
export class IdentityError extends Error {
  constructor(readonly statusCode: 401 | 403 | 404 | 409 | 422 | 429 | 503) {
    super('Identity check failed')
  }
}

/** 被授权/被锁定的资源引用；kind + id 是 actor_resources 的定位键。 */
export interface ResourceRef {
  kind: 'session' | 'reading' | 'job' | 'chart'
  id: string
  version?: number
}

type VersionedResource = ResourceRef & { version: number }

/**
 * 锁定身份行，并核对数据库中的身份类型。
 *
 * 同一身份下需要串行执行的操作应在事务内获取此锁。
 */
export async function lockActor(tx: Tx, actor: Actor): Promise<void> {
  const [[row]] = await tx.execute<RowDataPacket[]>('SELECT kind FROM actors WHERE id = ? FOR UPDATE', [actor.id])
  if (row?.kind !== actor.kind) throw new IdentityError(404)
}

/**
 * 验证 actor 对资源的所有权与删除状态。
 *
 * 锁定有效的所有权记录，若指定了版本则一并核对。牌局、会话和命盘还会检查删除标记。
 * 临时牌局需要递归验证来源牌局的归属。
 */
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
/** 登记初始版本与归属。创建会话、牌局和命盘前还要排除已被擦除的 ID。 */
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

/** 锁定并核对当前版本后更新资源，要求新版本严格递增。 */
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
