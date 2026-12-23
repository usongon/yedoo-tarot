/**
 * 会话与身份路由。
 *
 * 解析 __Host-nf_session，校验写请求的来源，并处理登录、账号绑定、游客内容领取与登出。
 */

import { createHash, createHmac, timingSafeEqual, randomBytes, randomUUID } from 'node:crypto'
import type { Static } from '@sinclair/typebox'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { RowDataPacket } from 'mysql2/promise'
import { commandDigest, type Tx } from '../../db/client.js'
import { apiPrefix, routes } from '../../contracts/routes.js'
import { createChallengeService } from './challenges.js'
import type { ChallengeOptions } from './channels.js'
import { shanghaiDay } from '../table/daily.js'
import { transferGrant } from '../access/grants.js'
import { claimState, confirmClaim, preflightChoice, previewClaim, type ClaimServices } from './claim.js'
import { IdentityError } from './guard.js'

/** 当前请求关联的身份，可能是游客或账号。 */
export interface Actor {
  readonly id: string
  readonly kind: 'guest' | 'account'
  readonly roles: readonly ('account')[]
}

/** 配置允许的站点来源、事务入口和可选的登录方式。 */
export interface IdentityDeps {
  origin: string
  legacyOrigin?: string
  localLoopback?: true
  challenges?: ChallengeOptions
  transaction: <T>(work: (tx: Tx) => Promise<T>) => Promise<T>
}

// 用请求对象关联已验证的身份，供后续处理函数读取。
const actors = new WeakMap<FastifyRequest, Actor>()
const cookieName = '__Host-nf_session'
const attributes = 'Path=/; Secure; HttpOnly; SameSite=Strict'
const expiredCookie = cookieName + '=; ' + attributes + '; Max-Age=0'
const maxAge = 30 * 24 * 60 * 60

function hash(token: string): Buffer {
  return createHash('sha256').update(token).digest()
}

function sessionCookies(request: FastifyRequest): string[] {
  return request.headers.cookie?.split(';').map(part => part.trim())
    .filter(part => part.startsWith(cookieName + '=')) ?? []
}

function requestDigest(request: FastifyRequest): Buffer | undefined {
  const values = sessionCookies(request)
  if (values.length !== 1) return undefined
  const token = values[0]!.slice(cookieName.length + 1)
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? hash(token) : undefined
}

/** 按身份类型构造只读对象。游客的角色列表为空，账号只带 account 角色。 */
export function makeActor(id: string, kind: Actor['kind']): Actor {
  return Object.freeze({ id, kind, roles: Object.freeze(kind === 'account' ? ['account'] as const : []) })
}

/** 取 onRequest 已解析的 actor；缺失即 401，handler 不应自行重新读 cookie。 */
export function requireActor(request: FastifyRequest): Actor {
  const verified = actors.get(request)
  if (!verified) throw new IdentityError(401)
  return verified
}

/**
 * 在写事务中锁定并重新验证当前请求会话。
 *
 * 以 cookie 摘要锁定会话，获得锁后复查归属和过期时间。
 * 调用方应在同一事务中完成资源写入，使会话锁一直持有到事务结束。
 */
export async function lockRequestActor(tx: Tx, request: FastifyRequest): Promise<Actor> {
  const actor = requireActor(request)
  const [[session]] = await tx.execute<RowDataPacket[]>(`
    SELECT actor_id FROM actor_sessions WHERE digest = ? FOR UPDATE
  `, [requestDigest(request)!])
  if (session?.actor_id !== actor.id) throw new IdentityError(401)
  const [[active]] = await tx.execute<RowDataPacket[]>(`
    SELECT 1 FROM actor_sessions WHERE digest = ? AND expires_at > UTC_TIMESTAMP(6)
  `, [requestDigest(request)!])
  if (!active) throw new IdentityError(401)
  return actor
}

function authContext(request: FastifyRequest, reply: FastifyReply): Actor | undefined {
  const current = actors.get(request)
  if (current) return current
  const cookies = sessionCookies(request)
  if (cookies.length === 1) reply.header('Set-Cookie', expiredCookie)
  if (cookies.length > 0) throw new IdentityError(401)
  return undefined
}

interface ActorRow extends RowDataPacket {
  id: string
  kind: Actor['kind']
}

async function loadActor(tx: Tx, digest: Buffer): Promise<Actor | undefined> {
  const [[row]] = await tx.execute<ActorRow[]>(`
    SELECT a.id, a.kind FROM actor_sessions s JOIN actors a ON a.id = s.actor_id
    WHERE s.digest = ? AND s.expires_at > UTC_TIMESTAMP(6)
  `, [digest])
  return row && makeActor(row.id, row.kind)
}

async function issue(tx: Tx, actorId: string, token = randomBytes(32).toString('base64url')): Promise<string> {
  await tx.execute(`
    INSERT INTO actor_sessions (digest, actor_id, expires_at)
    VALUES (?, ?, TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(6)))
  `, [hash(token), actorId, maxAge])
  return cookieName + '=' + token + '; ' + attributes + '; Max-Age=' + maxAge
}

/**
 * 验证目标账号后，在调用方事务内撤销原会话，执行可选回调，再签发账号会话。
 *
 * 事务提交后才能发送返回的 Set-Cookie，以免浏览器收到已经回滚的会话令牌。
 */
export async function rotateToAccount(
  tx: Tx, request: FastifyRequest, verifiedAccountId: string, afterRevocation?: () => Promise<void>,
): Promise<string> {
  const digest = requestDigest(request)
  if (sessionCookies(request).length && !digest) throw new IdentityError(401)
  if (digest) {
    const [[session]] = await tx.execute<RowDataPacket[]>(`
      SELECT actor_id FROM actor_sessions WHERE digest = ? AND expires_at > UTC_TIMESTAMP(6) FOR UPDATE
    `, [digest])
    if (!session) throw new IdentityError(401)
    await tx.execute('DELETE FROM actor_sessions WHERE digest = ?', [digest])
  }
  await afterRevocation?.()
  const [[account]] = await tx.execute<ActorRow[]>(
    "SELECT id FROM actors WHERE id = ? AND kind = 'account' FOR SHARE", [verifiedAccountId])
  if (!account) throw new IdentityError(401)
  return issue(tx, account.id)
}

function privateResponse(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store')
}

/**
 * 安装身份相关路由与 onRequest 守卫。
 *
 * 为写请求校验来源，并为携带会话 cookie 的请求解析身份。
 * 调用方必须保证 `origin` 是 HTTPS（仅本地预览允许明确指定的 127.0.0.1 HTTP）。
 */
export function installIdentity(api: FastifyInstance, { origin, legacyOrigin, transaction, challenges, localLoopback }: IdentityDeps, claimServices?: ClaimServices): void {
  const configured = new URL(origin)
  const loopback = localLoopback && configured.protocol === 'http:' && configured.hostname === '127.0.0.1'
  if ((configured.protocol !== 'https:' && !loopback) || configured.origin !== origin) throw new TypeError('Invalid HTTPS origin')

  const legacy = legacyOrigin === undefined ? undefined : new URL(legacyOrigin)
  if (legacy && (configured.protocol !== 'https:' || legacy.protocol !== 'https:' ||
      legacy.origin !== legacyOrigin || [configured, legacy].some(url => url.hostname.includes('*')))) {
    throw new TypeError('Invalid legacy HTTPS origin')
  }

  api.addHook('onRequest', async (request) => {
    const supplied = request.headers.origin
    const writes = !['GET', 'HEAD', 'OPTIONS'].includes(request.method)
    if (writes || (legacy && supplied !== undefined)) {
      let expected: string | undefined = origin
      if (legacy) {
        expected = request.host === configured.host ? origin : request.host === legacy.host ? legacyOrigin : undefined
        if (request.headers.host !== request.host) throw new IdentityError(403)
      }
      if (expected === undefined || supplied !== expected) throw new IdentityError(403)
    }
    const path = request.routeOptions.url
    if (path === apiPrefix + routes.catalog.path ||
        (path?.startsWith('/published/') && !path.includes('/readings/'))) return
    const digest = requestDigest(request)
    if (!digest) return
    const verified = await transaction(tx => loadActor(tx, digest))
    if (verified) actors.set(request, verified)
  })

  api.post(apiPrefix + routes.guestLogin.path, { schema: routes.guestLogin.schema }, async (request, reply) => {
    privateResponse(reply)
    const current = actors.get(request)
    if (current) return reply.code(200).send(current)
    const { guest, cookie } = await transaction(async tx => {
      const guest = makeActor(randomUUID(), 'guest')
      await tx.execute("INSERT INTO actors (id, kind) VALUES (?, 'guest')", [guest.id])
      return { guest, cookie: await issue(tx, guest.id) }
    })
    return reply.header('Set-Cookie', cookie).code(201).send(guest)
  })

  api.get(apiPrefix + routes.actorSession.path, { schema: routes.actorSession.schema }, (request, reply) => {
    privateResponse(reply)
    return requireActor(request)
  })

  function credential(request: FastifyRequest, name: string) {
    const values = (request.headers.cookie ?? '').split(';').map(part => part.trim())
      .filter(part => part.startsWith(name + '='))
    const token = values[0]?.slice(name.length + 1)
    if (values.length !== 1 || !token || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new IdentityError(401)
    return token
  }

  api.post<{ Body: Static<typeof routes.previewClaim.schema.body> }>(apiPrefix + routes.previewClaim.path, { schema: routes.previewClaim.schema }, async request => {
    const proof = credential(request, '__Host-nf_claim')
    return transaction(async tx => {
      const guest = await lockRequestActor(tx, request)
      const [[row]] = await tx.execute<RowDataPacket[]>(`SELECT account_id, preview_digest FROM identity_claims
        WHERE proof_digest = ? AND session_digest = ? AND guest_id = ? AND command_digest IS NULL
          AND expires_at > UTC_TIMESTAMP(6) FOR UPDATE`, [hash(proof), requestDigest(request)!, guest.id])
      if (!row || guest.kind !== 'guest') throw new IdentityError(401)
      const account = makeActor(row.account_id, 'account')
      const state = await claimState(tx, guest, account, claimServices?.now ?? Date.now)
      if (!row.preview_digest.equals(state.digest)) throw new IdentityError(409)
      const nonce = randomBytes(32)
      const view = await preflightChoice(tx, guest, account, proof, state.digest, nonce, request.body, claimServices)
      await tx.execute(`INSERT INTO identity_claim_reviews (proof_digest, review_nonce) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE review_nonce = ?`, [hash(proof), nonce, nonce])
      return { accountId: account.id, ...view }
    })
  })
  api.post<{ Body: Static<typeof routes.confirmClaim.schema.body> }>(apiPrefix + routes.confirmClaim.path, { schema: routes.confirmClaim.schema }, async (request, reply) => {
    const session = credential(request, cookieName)
    const proof = credential(request, '__Host-nf_claim')
    const key = request.headers['idempotency-key']
    if (typeof key !== 'string' || !key || Buffer.byteLength(key) > 255) throw new IdentityError(422)
    const command = commandDigest(Buffer.from(proof, 'base64url'), [key, request.body]).toString('hex')
    const derived = (purpose: string) => createHmac('sha256', proof)
      .update(JSON.stringify([purpose, session, command])).digest('base64url')
    const token = derived('claim-account')
    const switchToken = derived('claim-switch')
    const result = await transaction(async tx => {
      const [[live]] = await tx.execute<RowDataPacket[]>(`SELECT actor_id FROM actor_sessions
        WHERE digest = ? AND expires_at > UTC_TIMESTAMP(6) FOR UPDATE`, [hash(session)])
      const [[claim]] = await tx.execute<RowDataPacket[]>(`
        SELECT * FROM identity_claims WHERE proof_digest = ? AND session_digest = ?
        AND expires_at > UTC_TIMESTAMP(6) FOR UPDATE
      `, [hash(proof), hash(session)])
      if (!claim) throw new IdentityError(401)
      const account = makeActor(claim.account_id, 'account')
      let conflict: boolean
      if (claim.command_digest) {
        if (!claim.command_digest.equals(hash(command)) || (await loadActor(tx, hash(token)))?.id !== account.id)
          throw new IdentityError(401)
        conflict = claim.grant_result === 'conflict'
      } else {
        if (live?.actor_id !== claim.guest_id) throw new IdentityError(401)
        const current = makeActor(claim.guest_id, 'guest')
        const state = await claimState(tx, current, account, claimServices?.now ?? Date.now)
        if (!claim.preview_digest.equals(state.digest)) throw new IdentityError(409)
        const { confirmation, ...choice } = request.body
        const [[review]] = await tx.execute<RowDataPacket[]>('SELECT review_nonce FROM identity_claim_reviews WHERE proof_digest = ? FOR UPDATE', [hash(proof)])
        if (!review) throw new IdentityError(409)
        const reviewed = await preflightChoice(tx, current, account, proof, state.digest, review.review_nonce, choice, claimServices)
        if (!timingSafeEqual(Buffer.from(confirmation, 'hex'), Buffer.from(reviewed.confirmation, 'hex'))) throw new IdentityError(409)
        const grant = await transferGrant(tx, current, account)
        const expectedGrant = state.view.guestGrant ? (state.view.accountGrant ? 'conflict' : 'transferred') : 'none'
        if (grant.status !== expectedGrant) throw new IdentityError(409)
        await confirmClaim(tx, current, account, choice, claimServices)
        if (state.view.shanghaiDay !== shanghaiDay(new Date((claimServices?.now ?? Date.now)()))) throw new IdentityError(409)
        await tx.execute('DELETE FROM actor_sessions WHERE digest = ?', [hash(session)])
        await issue(tx, account.id, token)
        await tx.execute('DELETE FROM identity_claim_reviews WHERE proof_digest = ?', [hash(proof)])
        conflict = grant.status === 'conflict'
        await tx.execute(`UPDATE identity_claims SET command_digest = ?, account_session = ?,
          switch_digest = ?, grant_result = ? WHERE proof_digest = ?`,
          [hash(command), hash(token), conflict ? hash(switchToken) : null, grant.status, hash(proof)])
      }
      const cookies = [cookieName + '=' + token + '; ' + attributes + '; Max-Age=' + maxAge]
      if (conflict) cookies.push('__Host-nf_switch=' + switchToken + '; ' + attributes + '; Max-Age=' + maxAge)
      return { account, cookies }
    })
    return reply.header('Set-Cookie', result.cookies).send(result.account)
  })
  api.post(apiPrefix + routes.switchGuest.path, { schema: routes.switchGuest.schema }, async (request, reply) => {
    const proof = credential(request, '__Host-nf_switch')
    const accountToken = credential(request, cookieName)
    const session = hash(accountToken)
    const guestToken = createHmac('sha256', proof).update('switch-back/v1/' + accountToken).digest('base64url')
    const result = await transaction(async tx => {
      // Lock before inspecting revocation so concurrent retries observe the committed switch.
      const [[live]] = await tx.execute<RowDataPacket[]>(`SELECT actor_id FROM actor_sessions
        WHERE digest = ? AND expires_at > UTC_TIMESTAMP(6) FOR UPDATE`, [session])
      const [[claim]] = await tx.execute<RowDataPacket[]>(`
        SELECT account_id, guest_id, switch_retry_until, switch_retry_until > UTC_TIMESTAMP(6) AS replayable
        FROM identity_claims WHERE switch_digest = ? AND account_session = ? FOR UPDATE
      `, [hash(proof), session])
      if (!claim) throw new IdentityError(401)
      const guest = makeActor(claim.guest_id, 'guest')
      if (claim.switch_retry_until) {
        if (!claim.replayable || (await loadActor(tx, hash(guestToken)))?.id !== guest.id) throw new IdentityError(401)
      } else {
        if (live?.actor_id !== claim.account_id) throw new IdentityError(401)
        await tx.execute('DELETE FROM actor_sessions WHERE digest = ?', [session])
        await tx.execute('UPDATE identity_claims SET switch_retry_until = UTC_TIMESTAMP(6) + INTERVAL 10 MINUTE WHERE switch_digest = ?', [hash(proof)])
        await issue(tx, guest.id, guestToken)
      }
      return { guest, cookie: cookieName + '=' + guestToken + '; ' + attributes + '; Max-Age=' + maxAge }
    })
    return reply.header('Set-Cookie', [result.cookie, '__Host-nf_switch=; ' + attributes + '; Max-Age=0']).send(result.guest)
  })
  const service = createChallengeService(transaction, challenges)
  api.post<{ Body: Static<typeof routes.sendChallenge.schema.body> }>(
    apiPrefix + routes.sendChallenge.path, { schema: routes.sendChallenge.schema }, async (request, reply) => {
      privateResponse(reply)
      const view = await service.sendChallenge(request.body, authContext(request, reply), request.ip)
      return reply.code(201).send(view)
    })
  api.post<{ Body: Static<typeof routes.verify.schema.body> }>(
    apiPrefix + routes.verify.path, { schema: routes.verify.schema }, async (request, reply) => {
      privateResponse(reply)
      const current = authContext(request, reply)
      const { view, cookie } = await service.withVerification([request.body.id], async (tx, service) => {
        const identity = await service.verify({ ...request.body, purpose: 'login', actorId: current?.id ?? null })
        const account = await service.authenticate(identity)
        if (current?.kind === 'guest') {
          await lockRequestActor(tx, request)
          return previewClaim(tx, current, account, requestDigest(request)!, claimServices?.now ?? Date.now)
        }
        const cookie = await rotateToAccount(tx, request, account.id)
        return { view: account, cookie }
      })
      return reply.header('Set-Cookie', cookie).send(view)
    })
  api.post<{ Body: Static<typeof routes.bind.schema.body> }>(
    apiPrefix + routes.bind.path, { schema: routes.bind.schema }, async (request, reply) => {
      privateResponse(reply)
      const account = requireActor(request)
      if (account.kind !== 'account') throw new IdentityError(401)
      const { current, added } = request.body
      return service.withVerification([current.id, added.id], async (_tx, service) => {
        const proof = await service.verify({ ...current, purpose: 'bind-current', actorId: account.id })
        const identity = await service.verify({ ...added, purpose: 'bind-new', actorId: account.id, current: proof })
        return service.bind(account, identity)
      })
    })

  api.post(apiPrefix + routes.logout.path, { schema: routes.logout.schema }, async (request, reply) => {
    privateResponse(reply)
    requireActor(request)
    await transaction(async tx => {
      await tx.execute('DELETE FROM actor_sessions WHERE digest = ?', [requestDigest(request)!])
    })
    return reply.header('Set-Cookie', expiredCookie).code(204).send()
  })
}
