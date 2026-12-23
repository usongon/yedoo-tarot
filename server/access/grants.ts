/**
 * 授权码（model_grants）服务。
 *
 * 负责授予、兑换、转让、管理员禁用及余额读取；按既定顺序锁定 actor / grant / FK 父行，避免死锁与错绑。
 */

import { audit } from '../admin/audit.js'
import { randomUUID } from 'node:crypto'
import type { RowDataPacket, ResultSetHeader } from 'mysql2/promise'
import type { GrantView } from '../../contracts/grants.js'
import { CommandConflict, commandDigest, once, type Tx } from '../../db/client.js'
import { IdentityError, lockActor } from '../identity/guard.js'
import type { Actor, IdentityDeps } from '../identity/session.js'
import { digestGrantCode, newGrantCode } from './codes.js'

export type TransferResult = { status: 'transferred' | 'conflict' | 'none' }

export class GrantError extends Error {
  readonly statusCode = 410
  constructor() { super('Grant unavailable') }
}

interface GrantRow extends RowDataPacket {
  id: string
  actor_id: string | null
  expiresAt: string
  remaining: number
  followUpRemaining: number
  disabled: number
}

const columns = `id, actor_id, DATE_FORMAT(expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS expiresAt,
  remaining, follow_up_remaining AS followUpRemaining, disabled_at IS NOT NULL AS disabled`

function grantView({ id, expiresAt, remaining, followUpRemaining }: GrantRow): GrantView {
  return { id, expiresAt, remaining, followUpRemaining }
}

async function isExpired(tx: Tx, id: string): Promise<boolean> {
  const [[row]] = await tx.execute<RowDataPacket[]>(
    'SELECT expires_at <= UTC_TIMESTAMP(6) AS expired FROM model_grants WHERE id = ?', [id])
  return Boolean(row!.expired)
}

type BalanceRequirement = { withBalance: true }

async function currentGrant(tx: Tx, actor: Actor, requirement?: BalanceRequirement): Promise<GrantRow | undefined> {
  // Assignment holds the actor lock. Discover through the owner index, then lock
  // the primary row in the same order as administrative disable.
  const [[candidate]] = await tx.execute<RowDataPacket[]>(`
    SELECT id FROM model_grants WHERE actor_id = ? AND disabled_at IS NULL AND expires_at > UTC_TIMESTAMP(6)
    ORDER BY (remaining > 0 OR follow_up_remaining > 0) DESC, redeemed_at DESC, id DESC
    LIMIT 1
  `, [actor.id])
  if (!candidate) return undefined
  const [[row]] = await tx.execute<GrantRow[]>(`
    SELECT ${columns} FROM model_grants FORCE INDEX (PRIMARY)
    WHERE id = ? AND actor_id = ? AND disabled_at IS NULL AND expires_at > UTC_TIMESTAMP(6) FOR UPDATE
  `, [candidate.id, actor.id])
  if (!row || (requirement && row.remaining === 0 && row.followUpRemaining === 0)) return
  return !(await isExpired(tx, row.id)) ? row : undefined
}

// For HTTP mutations, lock and validate the request session before calling this.
export async function lockEligibleGrant(tx: Tx, actor: Actor, requirement?: BalanceRequirement): Promise<GrantView | undefined> {
  await lockActor(tx, actor)
  const row = await currentGrant(tx, actor, requirement)
  return row && grantView(row)
}

// Call inside the confirmed identity switch, after locking and revoking the old session.
export async function transferGrant(tx: Tx, source: Actor, target: Actor): Promise<TransferResult> {
  if (source.kind !== 'guest' || target.kind !== 'account' || source.id === target.id) throw new IdentityError(422)
  await lockActor(tx, source.id < target.id ? source : target)
  await lockActor(tx, source.id < target.id ? target : source)
  const grant = await currentGrant(tx, source, { withBalance: true })
  if (!grant) return { status: 'none' }
  if (await currentGrant(tx, target, { withBalance: true })) return { status: 'conflict' }
  const [result] = await tx.execute<ResultSetHeader>(`
    UPDATE model_grants SET actor_id = ? WHERE id = ? AND expires_at > UTC_TIMESTAMP(6)
  `, [target.id, grant.id])
  return { status: result.affectedRows === 1 ? 'transferred' : 'none' }
}

export async function assertGrantAdmin(tx: Tx, actor: Actor): Promise<void> {
  if (actor.kind !== 'account') throw new IdentityError(403)
  const [[account]] = await tx.execute<RowDataPacket[]>(`
    SELECT id FROM actors WHERE id = ? AND kind = 'account' FOR SHARE
  `, [actor.id])
  if (!account) throw new IdentityError(403)
  const [[row]] = await tx.execute<RowDataPacket[]>(`
    SELECT actor_id FROM grant_admins WHERE actor_id = ? FOR SHARE
  `, [actor.id])
  if (!row) throw new IdentityError(403)
}

interface IssueInput {
  expiresAt: Date
  limit: number
  followUpLimit: number
  batchId?: string
}

function validLimit(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff
}

const action = 'grants.redeem'

export function createGrantService(transaction: IdentityDeps['transaction'], grantCodeKey: Buffer) {
  if (!Buffer.isBuffer(grantCodeKey) || grantCodeKey.length < 32) throw new TypeError('Invalid grant code key')
  const secret = Buffer.from(grantCodeKey)

  async function redeemInTransaction(tx: Tx, actor: Actor, code: string, key: unknown): Promise<GrantView> {
    if (typeof key !== 'string' || !key.trim() || Buffer.byteLength(key) > 255) throw new IdentityError(422)
    const digest = digestGrantCode(secret, code)
    await lockActor(tx, actor)
    const [[row]] = await tx.execute<GrantRow[]>(`
      SELECT ${columns} FROM model_grants WHERE code_digest = ? FOR UPDATE
    `, [digest])
    if (row?.actor_id && row.actor_id !== actor.id) throw new IdentityError(404)
    if (row && (row.disabled || await isExpired(tx, row.id))) throw new GrantError()
    return once(tx, {
      actor: actor.id, action,
      key: commandDigest(secret, { actor: actor.id, action, key }).toString('hex'),
      digest: commandDigest(secret, { codeDigest: digest.toString('hex') }),
      reference: result => ({ id: result.id, version: 1 }),
      replay: async (_tx, _actor, ref) => {
        if (!row) throw new IdentityError(404)
        return row.actor_id === actor.id && row.id === ref.id && ref.version === 1 ? grantView(row) : undefined
      },
    }, async () => {
      if (!row) throw new IdentityError(404)
      if (!row.actor_id) {
        if (await currentGrant(tx, actor, { withBalance: true })) {
          throw new CommandConflict('Actor already holds a grant')
        }
        // Keep exhausted grants bound so existing redeems, holds and invoices retain their original identity.
        const [result] = await tx.execute<ResultSetHeader>(`
          UPDATE model_grants SET actor_id = ?, redeemed_at = UTC_TIMESTAMP(6)
          WHERE id = ? AND expires_at > UTC_TIMESTAMP(6)
        `, [actor.id, row.id])
        if (result.affectedRows !== 1) throw new GrantError()
      }
      return grantView(row)
    })
  }

  async function issueInTransaction(tx: Tx, { expiresAt, limit, followUpLimit, batchId }: IssueInput, admin: Actor) {
    await assertGrantAdmin(tx, admin)
    if (!(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime()) ||
        !validLimit(limit) || limit === 0 || !validLimit(followUpLimit) ||
        (batchId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(batchId))) throw new IdentityError(422)
    const expires = expiresAt.toISOString().slice(0, -1).replace('T', ' ')
    const id = randomUUID()
    const code = newGrantCode()
    const [result] = await tx.execute<ResultSetHeader>(`
      INSERT INTO model_grants (id, code_digest, code_tail, batch_id, issued_by, issued_at,
        expires_at, call_limit, remaining, follow_up_limit, follow_up_remaining)
      SELECT ?, ?, ?, ?, ?, UTC_TIMESTAMP(6), ?, ?, ?, ?, ?
      WHERE ? > UTC_TIMESTAMP(6)
    `, [id, digestGrantCode(secret, code), code.slice(-6), batchId ?? null, admin.id, expires,
      limit, limit, followUpLimit, followUpLimit, expires])
    if (result.affectedRows !== 1) throw new IdentityError(422)
    return { id, code }
  }

  return {
    redeemInTransaction,
    redeem: (actor: Actor, code: string, key: string) =>
      transaction(tx => redeemInTransaction(tx, actor, code, key)),
    issueInTransaction,
    issueCode: (input: IssueInput, admin: Actor) => transaction(async tx => {
      const result = await issueInTransaction(tx,input,admin)
      await audit(tx, admin, 'issue', result.id, {size:1,limit:input.limit,followUpLimit:input.followUpLimit,expiresAt:input.expiresAt})
      return result
    }),
    async disableGrant(id: string, admin: Actor, validate?: (tx: Tx) => Promise<Actor>) {
      if (admin.kind !== 'account') throw new IdentityError(403)
      // Ownership can advance twice, from unassigned to guest to account.
      for (let discovery = 0; discovery < 3; discovery++) {
        const finished = await transaction(async tx => {
          if (validate && (await validate(tx)).id !== admin.id) throw new IdentityError(403)
          const [[seen]] = await tx.execute<RowDataPacket[]>('SELECT actor_id FROM model_grants WHERE id = ?', [id])
          // Changing disabled_at rewrites the grant_owner FK index as well. Acquire both
          // parent rows before the grant, in the same order as transferGrant.
          const parents = new Set<string>([admin.id])
          if (seen?.actor_id) parents.add(seen.actor_id)
          for (const parent of [...parents].sort()) {
            await tx.execute('SELECT id FROM actors WHERE id = ? FOR SHARE', [parent])
          }
          await assertGrantAdmin(tx, admin)
          const [[row]] = await tx.execute<RowDataPacket[]>(
            'SELECT actor_id, disabled_at FROM model_grants WHERE id = ? FOR UPDATE', [id])
          if (!row) throw new IdentityError(404)
          if (row.disabled_at !== null) return true
          // Redemption or transfer may have committed after discovery. Release all locks
          // and start a fresh transaction to acquire the new owner in order.
          if (row.actor_id && !parents.has(row.actor_id)) return false
          await tx.execute('UPDATE model_grants SET disabled_at = UTC_TIMESTAMP(6), disabled_by = ? WHERE id = ?', [admin.id, id])
          await audit(tx, admin, 'disable', id, {disabled:true})
          return true
        })
        if (finished) return
      }
      throw new IdentityError(409)
    },
  }
}
