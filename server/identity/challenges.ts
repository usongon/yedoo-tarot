/**
 * 登录/绑定验证码挑战。
 *
 * 规范化邮箱或手机号，在冷却期和配额检查通过后生成验证码，保存摘要供验证，并在投递失败时停用挑战。
 */

import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import type { Tx } from '../../db/client.js'
import { productionPort } from './aliyun.js'
import { normalizeDestination, type ChallengeOptions, type Channel } from './channels.js'
import { IdentityError } from './guard.js'
import { reserveEmailDelivery } from './email-delivery-limits.js'
import { makeActor, type Actor, type IdentityDeps } from './session.js'

type Purpose = 'login' | 'bind-current' | 'bind-new'
export interface ChallengeInput {
  channel: Channel
  destination: string
  purpose: Purpose
}
export interface ChallengeView {
  id: string
  expiresAt: string
}
export interface Verification {
  id: string
  code: string
}

interface Destination {
  channel: Channel
  destination: Buffer
}
interface DestinationRow extends RowDataPacket {
  account_id: string | null
  next_send_at: number
}
interface ChallengeRow extends RowDataPacket, Destination {
  id: string
  purpose: Purpose
  actor_id: string | null
  digest: Buffer
  inactive: number
  attempts: number
  expires_at: number
}

declare const proofBrand: unique symbol
export interface VerifiedIdentity {
  readonly [proofBrand]: true
}

interface ProofInput extends Verification {
  purpose: Purpose
  actorId: string | null
  current?: VerifiedIdentity
}

interface ProofState {
  challenge: ChallengeRow
  destination: DestinationRow
  current?: ProofState
}

interface VerificationScope {
  verify(input: ProofInput): Promise<VerifiedIdentity>
  authenticate(identity: VerifiedIdentity): Promise<Actor>
  bind(actor: Actor, identity: VerifiedIdentity): Promise<Actor>
}

class ProofFailure extends IdentityError {
  constructor(status: 401 | 429) {
    super(status)
  }
}

const ttl = 5 * 60_000
const cooldown = 60_000
const maxAttempts = 5

function accountOnly(current?: Actor): Actor {
  if (current?.kind !== 'account') throw new IdentityError(401)
  return current
}

function coordinate(target: Destination): string {
  return target.channel + ':' + target.destination.toString('ascii')
}

async function lockDestination(tx: Tx, target: Destination): Promise<DestinationRow> {
  const [[row]] = await tx.execute<DestinationRow[]>(`
    SELECT account_id, next_send_at FROM identity_destinations
    WHERE channel = ? AND destination = ? FOR UPDATE
  `, [target.channel, target.destination])
  if (!row) throw new Error('Identity destination missing')
  return row
}

export function createChallengeService(transaction: IdentityDeps['transaction'], config?: ChallengeOptions) {
  if (config && config.key.length < 32) throw new TypeError('Invalid challenge key')
  const key = config && Buffer.from(config.key)
  const production = process.env.NODE_ENV === 'production' || config?.environment === 'production'
  const now = production ? Date.now : config?.now ?? Date.now
  const digest = (id: string, code: string) => {
    if (!key) throw new IdentityError(503)
    return createHmac('sha256', key).update(id + ':' + code).digest()
  }

  async function sendChallenge(input: ChallengeInput, current?: Actor, sourceIp?: string): Promise<ChallengeView> {
    const { channel, purpose } = input
    const destination = normalizeDestination(channel, input.destination)
    if (!destination) throw new IdentityError(422)
    const delivery = config?.[channel]
    if (!key || !delivery || (production && !productionPort(delivery))) {
      throw new IdentityError(503)
    }
    const actorId = purpose === 'login' ? current?.id ?? null : accountOnly(current).id
    const id = randomUUID()
    const code = randomInt(1_000_000).toString().padStart(6, '0')
    const expiresAt = await transaction(async tx => {
      const target = { channel, destination: Buffer.from(destination, 'ascii') }
      await tx.execute(`
        INSERT INTO identity_destinations (channel, destination) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE next_send_at = next_send_at
      `, [channel, target.destination])
      const row = await lockDestination(tx, target)
      const requestedAt = now()
      if (row.next_send_at > requestedAt) throw new IdentityError(429)
      const issuedAt = channel === 'email' ? await reserveEmailDelivery(tx, key, destination, sourceIp, now) : requestedAt
      await tx.execute('UPDATE identity_destinations SET next_send_at = ? WHERE channel = ? AND destination = ?',
        [issuedAt + cooldown, channel, target.destination])
      await tx.execute(`
        UPDATE identity_challenges SET inactive = TRUE
        WHERE channel = ? AND destination = ? AND NOT inactive
      `, [channel, target.destination])
      const expiresAt = issuedAt + ttl
      await tx.execute(`
        INSERT INTO identity_challenges
          (id, channel, destination, purpose, actor_id, digest, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, [id, channel, target.destination, purpose, actorId, digest(id, code), expiresAt])
      return expiresAt
    })
    try {
      await delivery.send({ channel, destination, code })
    } catch {
      await transaction(async tx => {
        await tx.execute('UPDATE identity_challenges SET inactive = TRUE WHERE id = ?', [id])
      })
      throw new IdentityError(503)
    }
    return { id, expiresAt: new Date(expiresAt).toISOString() }
  }

  async function load(tx: Tx, id: string, lock = false): Promise<ChallengeRow | undefined> {
    const [[row]] = await tx.execute<ChallengeRow[]>(`
      SELECT * FROM identity_challenges WHERE id = ? ${lock ? 'FOR UPDATE' : ''}
    `, [id])
    return row
  }

  async function consume(tx: Tx, id: string): Promise<void> {
    await tx.execute('UPDATE identity_challenges SET inactive = TRUE WHERE id = ?', [id])
  }

  function verificationScope(tx: Tx, challenges: Map<string, ChallengeRow>, destinations: Map<string, DestinationRow>) {
    const verified = new WeakMap<VerifiedIdentity, ProofState>()
    let active = true
    let settling = false

    function get(identity: VerifiedIdentity): ProofState {
      const state = verified.get(identity)
      if (!active || settling || !state) throw new IdentityError(401)
      return state
    }

    async function verify(input: ProofInput): Promise<VerifiedIdentity> {
      if (!active || settling) throw new IdentityError(401)
      const target = challenges.get(input.id)
      const row = target && await load(tx, input.id, true)
      if (!row || row.inactive || row.expires_at <= now() || row.purpose !== input.purpose || row.actor_id !== input.actorId) {
        throw new ProofFailure(401)
      }
      if (row.attempts >= maxAttempts) throw new ProofFailure(429)
      if (!timingSafeEqual(row.digest, digest(row.id, input.code))) {
        await tx.execute('UPDATE identity_challenges SET attempts = attempts + 1 WHERE id = ?', [row.id])
        throw new ProofFailure(row.attempts + 1 >= maxAttempts ? 429 : 401)
      }
      const current = input.current && get(input.current)
      if (input.purpose === 'bind-new' && (!current || current.challenge.purpose !== 'bind-current' ||
          current.challenge.channel === row.channel || current.challenge.actor_id !== input.actorId ||
          current.destination.account_id !== input.actorId)) throw new ProofFailure(401)
      const identity = Object.freeze({}) as VerifiedIdentity
      verified.set(identity, { challenge: row, destination: destinations.get(coordinate(row))!, ...(current && { current }) })
      return identity
    }

    async function authenticate(identity: VerifiedIdentity): Promise<Actor> {
      const state = get(identity)
      const { id: challengeId, channel, destination } = state.challenge
      if (state.challenge.purpose !== 'login') throw new IdentityError(401)
      settling = true
      let id = state.destination.account_id
      if (!id) {
        id = randomUUID()
        await tx.execute("INSERT INTO actors (id, kind) VALUES (?, 'account')", [id])
        await tx.execute('UPDATE identity_destinations SET account_id = ? WHERE channel = ? AND destination = ?',
          [id, channel, destination])
      }
      await consume(tx, challengeId)
      return makeActor(id, 'account')
    }

    async function bind(current: Actor, identity: VerifiedIdentity): Promise<Actor> {
      const account = accountOnly(current)
      const added = get(identity)
      const existing = added.current
      if (added.challenge.purpose !== 'bind-new' || added.challenge.actor_id !== account.id ||
          existing?.destination.account_id !== account.id) throw new IdentityError(401)
      if (added.destination.account_id) throw new IdentityError(409)
      const { id, channel, destination } = added.challenge
      settling = true
      const [[owned]] = await tx.execute<RowDataPacket[]>(
        'SELECT destination FROM identity_destinations WHERE account_id = ? AND channel = ? FOR UPDATE',
        [account.id, channel])
      if (owned) throw new IdentityError(409)
      await tx.execute('UPDATE identity_destinations SET account_id = ? WHERE channel = ? AND destination = ?',
        [account.id, channel, destination])
      await consume(tx, existing.challenge.id)
      await consume(tx, id)
      return account
    }

    return {
      scope: { verify, authenticate, bind },
      canPersistFailedAttempts: () => !settling,
      close: () => { active = false },
    }
  }

  async function withVerification<T>(ids: readonly string[], work: (tx: Tx, scope: VerificationScope) => Promise<T>): Promise<T> {
    const result = await transaction(async tx => {
      const challenges = new Map<string, ChallengeRow>()
      const targets = new Map<string, Destination>()
      for (const id of ids) {
        const target = await load(tx, id)
        if (!target) return { ok: false as const, error: new IdentityError(401) }
        challenges.set(id, target)
        targets.set(coordinate(target), target)
      }
      const destinations = new Map<string, DestinationRow>()
      for (const coordinate of [...targets.keys()].sort()) {
        destinations.set(coordinate, await lockDestination(tx, targets.get(coordinate)!))
      }
      const { scope, canPersistFailedAttempts, close } = verificationScope(tx, challenges, destinations)
      try {
        return { ok: true as const, value: await work(tx, scope) }
      } catch (error) {
        if (error instanceof ProofFailure && canPersistFailedAttempts()) return { ok: false as const, error }
        throw error
      } finally {
        close()
      }
    })
    if (!result.ok) throw result.error
    return result.value
  }

  return { sendChallenge, withVerification }
}
