/** 验证兑换码归属、到期检查以及停用时对权限和归属变化的复核。 */

import { expect, test } from 'vitest'
import { buildApi } from '../apps/api.js'
import { createCatalog } from '../contracts/catalog.js'
import { transactionOn, type Tx } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { newGrantCode } from '../server/access/codes.js'
import { createGrantService, lockEligibleGrant, transferGrant } from '../server/access/grants.js'
import { makeActor, requireActor } from '../server/identity/session.js'
import type { RowDataPacket } from 'mysql2/promise'
import { randomUUID } from 'node:crypto'
import { cardIdentities } from '../deck/schema.js'
import { createMailbox } from './mailbox.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('E01 grants have one owner and require a live session', () =>
  withTestDatabase(async config => {
    await migrate(config)
    expect(await migrate(config)).toBe(0)
    const transaction = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(config, work)
    const admin = makeActor(randomUUID(), 'account')
    await transaction(async tx => {
      await tx.execute("INSERT INTO actors VALUES (?, 'account')", [admin.id])
      await tx.execute('INSERT INTO grant_admins (actor_id) VALUES (?)', [admin.id])
    })
    const origin = 'https://night-ferry.example'
    const grantCodeKey = Buffer.alloc(32, 8)
    const service = createGrantService(transaction, grantCodeKey)
    const mailbox = createMailbox()
    const reachedHandler = gate()
    const continueHandler = gate()
    const api = buildApi({
      catalog: createCatalog({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }),
      identity: {
        origin, transaction,
        challenges: { key: Buffer.alloc(32, 2), environment: 'test', email: mailbox.port },
      },
      sessions: { keyVersion: 'test', keys: { test: Buffer.alloc(32, 3) }, commandKey: Buffer.alloc(32, 4) },
      readingContent: () => cardIdentities.map(card => ({ ...card, cues: [{ id: 'cue', text: card.id }] })),
      grantCodeKey,
    })
    api.addHook('preHandler', async request => {
      if (request.headers['idempotency-key'] !== 'paused') return
      requireActor(request)
      reachedHandler.resolve()
      await continueHandler.promise
    })
    async function guest() {
      const response = await api.inject({ method: 'POST', url: '/api/v1/auth/guest', headers: { origin } })
      expect(response.statusCode).toBe(201)
      return { actor: makeActor(response.json().id, 'guest'), cookie: String(response.headers['set-cookie']).split(';')[0]! }
    }
    const redeem = (code: string, cookie: string, key: string) => api.inject({
      method: 'POST', url: '/api/v1/grants/redeem', headers: { origin, cookie, 'idempotency-key': key },
      payload: { code },
    })
    const issue = () => service.issueCode({ expiresAt: new Date(Date.now() + 60_000), limit: 9, followUpLimit: 3 }, admin)
    try {
      const [first, second] = await Promise.all([guest(), guest()])
      const issued = await issue()
      const results = await Promise.all([first, second].map(({ cookie }) => redeem(issued.code, cookie, 'first')))
      expect(results.map(result => result.statusCode).sort()).toEqual([200, 404])
      const winner = results[0]!.statusCode === 200 ? first : second
      const expected = { id: issued.id, remaining: 9, followUpRemaining: 3, expiresAt: expect.any(String) }
      expect((await redeem(issued.code, winner.cookie, 'again')).json()).toEqual(expected)
      const codeAsKey = await redeem(issued.code, winner.cookie, issued.code)
      expect(codeAsKey.statusCode).toBe(200)
      const [[stored]] = await transaction(tx => tx.execute<RowDataPacket[]>(`
        SELECT COUNT(*) AS matching FROM commands WHERE command_key = ?
      `, [issued.code]))
      expect(stored?.matching).toBe(0)
      expect((await redeem((await issue()).code, winner.cookie, 'first')).statusCode).toBe(409)
      const unissued = newGrantCode()
      expect((await redeem(unissued, winner.cookie, 'first')).statusCode).toBe(409)
      expect((await redeem(unissued, winner.cookie, 'unused')).statusCode).toBe(404)

      const paused = redeem(issued.code, winner.cookie, 'paused')
      await reachedHandler.promise
      const headers = { origin, cookie: winner.cookie }
      const challenge = await api.inject({ method: 'POST', url: '/api/v1/auth/challenges', headers,
        payload: { channel: 'email', purpose: 'login', destination: 'e01@example.invalid' } })
      expect(challenge.statusCode).toBe(201)
      const preview = await api.inject({ method: 'POST', url: '/api/v1/auth/verify', headers,
        payload: { id: challenge.json().id, code: mailbox.messages[0]!.code } })
      expect(preview.json().status).toBe('confirmation-required')
      const claimCookie = winner.cookie + '; ' + String(preview.headers['set-cookie']).split(';')[0]
      const reviewed = await api.inject({ method: 'POST', url: '/api/v1/auth/claim/preview', headers: { origin, cookie: claimCookie }, payload: {} })
      expect(reviewed.statusCode).toBe(200)
      const verified = await api.inject({ method: 'POST', url: '/api/v1/auth/claim/confirm',
        headers: { origin, cookie: claimCookie, 'idempotency-key': 'confirm' }, payload: { confirmation: reviewed.json().confirmation } })
      expect(verified.statusCode).toBe(200)
      const target = makeActor(verified.json().id, 'account')
      continueHandler.resolve()
      expect((await paused).statusCode).toBe(401)
      await expect(service.disableGrant(issued.id, target)).rejects.toMatchObject({ statusCode: 403 })
      await expect(service.redeem(winner.actor, issued.code, 'first')).rejects.toMatchObject({ statusCode: 404 })
      expect((await redeem(issued.code, winner.cookie, 'first')).statusCode).toBe(401)
      expect(await transaction(tx => lockEligibleGrant(tx, target))).toEqual(expected)
      const targetCookie = String(verified.headers['set-cookie']).split(';')[0]!
      expect((await redeem(issued.code, targetCookie, 'new-owner')).statusCode).toBe(200)
      const table = (url: string, payload: object, key: string) => api.inject({
        method: 'POST', url: '/api/v1' + url, payload,
        headers: { origin, cookie: targetCookie, 'idempotency-key': key },
      })
      const started = await table('/sessions', { spread: { id: 'three', version: '1' } }, 'table')
      expect(started.statusCode).toBe(201)
      const { sessionId, selectionIds } = started.json()
      const revealed = await table('/sessions/' + sessionId + '/reveal', { selectionIds: selectionIds.slice(0, 3) }, 'reveal')
      expect(revealed.statusCode).toBe(200)
      const { id, version } = revealed.json()
      const historyPath = '/history/' + id
      expect((await table(historyPath + '/save', { version }, 'save')).json()).toEqual({ saved: true })
      await service.disableGrant(issued.id, admin)
      expect(await transaction(tx => lockEligibleGrant(tx, target))).toBeUndefined()
      expect((await redeem(issued.code, targetCookie, 'new-owner')).statusCode).toBe(410)
      const history = await api.inject({ method: 'GET', url: '/api/v1' + historyPath, headers: { cookie: targetCookie } })
      expect(history.statusCode).toBe(200)
      expect((await table('/sessions', { spread: { id: 'three', version: '1' } }, 'after-disable')).statusCode).toBe(201)
      const expired = await issue()
      const leftover = winner === first ? second : first
      expect((await redeem(expired.code, leftover.cookie, 'expired')).statusCode).toBe(200)
      const another = await issue()
      expect((await redeem(another.code, targetCookie, 'another')).statusCode).toBe(200)
      expect((await redeem(another.code, leftover.cookie, 'expired')).statusCode).toBe(404)
      expect(await transaction(tx => transferGrant(tx, leftover.actor, target))).toEqual({ status: 'conflict' })
      expect((await transaction(tx => lockEligibleGrant(tx, leftover.actor)))?.id).toBe(expired.id)
      expect((await transaction(tx => lockEligibleGrant(tx, target)))?.id).toBe(another.id)
      await transaction(async tx => { await tx.execute(
        'UPDATE model_grants SET expires_at = UTC_TIMESTAMP(6) WHERE id = ?', [expired.id]) })
      const gone = await redeem(expired.code, leftover.cookie, 'expired')
      expect(gone.statusCode).toBe(410)
      const notRedeemed = await issue()
      await service.disableGrant(notRedeemed.id, admin)
      expect((await redeem(notRedeemed.code, leftover.cookie, 'expired')).statusCode).toBe(410)
      await transaction(async tx => { await tx.execute('DELETE FROM model_grants WHERE id = ?', [expired.id]) })
      expect((await redeem(expired.code, leftover.cookie, 'expired')).statusCode).toBe(404)
      expect(gone.headers['cache-control']).toBe('no-store')
      const login = await api.inject({ method: 'POST', url: '/api/v1/auth/verify',
        headers: { origin }, payload: { id: randomUUID(), code: issued.code } })
      expect(login.statusCode).toBe(422)
      expect(login.headers['set-cookie']).toBeUndefined()
    } finally {
      continueHandler.resolve()
      await api.close()
    }
  }))

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('E01 checks expiry at the final ownership write', () =>
  withTestDatabase(async config => {
    await migrate(config)
    const transaction = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(config, work)
    const admin = makeActor(randomUUID(), 'account')
    const source = makeActor(randomUUID(), 'guest')
    const target = makeActor(randomUUID(), 'account')
    await transaction(async tx => {
      await tx.execute("INSERT INTO actors VALUES (?, 'account'), (?, 'guest'), (?, 'account')",
        [admin.id, source.id, target.id])
      await tx.execute('INSERT INTO grant_admins (actor_id) VALUES (?)', [admin.id])
    })
    const service = createGrantService(transaction, Buffer.alloc(32, 6))
    const expiresAt = new Date(Date.now() + 60_000)
    const candidate = await service.issueCode({ expiresAt, limit: 1, followUpLimit: 0 }, admin)

    // Advance only this MySQL connection's clock during the next owner lookup.
    // This models time passing after the candidate lock without wall-clock sleeps.
    function advanceAtLookup(tx: Tx, owner: string): Tx {
      return {
        query: tx.query.bind(tx),
        execute: (async (sql, values) => {
          if (typeof sql === 'string' && sql.includes('WHERE actor_id = ? AND disabled_at IS NULL') &&
              Array.isArray(values) && values[0] === owner) {
            await tx.query('SET timestamp = ?', [Math.ceil(expiresAt.getTime() / 1000) + 1])
          }
          return typeof sql === 'string' ? tx.execute(sql, values) : tx.execute(sql, values)
        }) as Tx['execute'],
      }
    }
    await expect(transaction(tx => service.redeemInTransaction(advanceAtLookup(tx, source.id),
      source, candidate.code, 'crosses-expiry'))).rejects.toMatchObject({ statusCode: 410 })
    expect(await transaction(tx => lockEligibleGrant(tx, source))).toBeUndefined()

    await service.redeem(source, candidate.code, 'crosses-expiry')
    expect(await transaction(tx => transferGrant(advanceAtLookup(tx, target.id), source, target)))
      .toEqual({ status: 'none' })
    expect((await transaction(tx => lockEligibleGrant(tx, source)))?.id).toBe(candidate.id)
    expect(await transaction(tx => lockEligibleGrant(tx, target))).toBeUndefined()
  }))

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('disable rechecks changing grant ownership and administrator membership', () =>
  withTestDatabase(async config => {
    await migrate(config)
    const transaction = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(config, work)
    const admin = makeActor(randomUUID(), 'account')
    const guest = makeActor(randomUUID(), 'guest')
    const account = makeActor(randomUUID(), 'account')
    await transaction(async tx => {
      for (const actor of [admin, guest, account]) await tx.execute('INSERT INTO actors VALUES (?, ?)', [actor.id, actor.kind])
      await tx.execute('INSERT INTO grant_admins VALUES (?)', [admin.id])
    })
    const secret = Buffer.alloc(32, 5)
    const grants = createGrantService(transaction, secret)
    const issue = () => grants.issueCode({ expiresAt: new Date(Date.now() + 60_000), limit: 4, followUpLimit: 1 }, admin)
    const candidate = await issue()
    const pending: (() => Promise<unknown>)[] = [
      () => grants.redeem(guest, candidate.code, 'guest'),
      () => transaction(tx => transferGrant(tx, guest, account)),
    ]
    let discoveries = 0
    const racing = createGrantService(work => transaction(tx => work({
      query: tx.query.bind(tx),
      execute: (async (sql, args) => {
        const result = await Reflect.apply(tx.execute, tx, [sql, args])
        if (sql === 'SELECT actor_id FROM model_grants WHERE id = ?') {
          discoveries++
          await pending.shift()?.()
        }
        return result
      }) as Tx['execute'],
    })), secret)
    await racing.disableGrant(candidate.id, admin)
    expect(discoveries).toBe(3)
    const [[closed]] = await transaction(tx => tx.execute<RowDataPacket[]>('SELECT actor_id, disabled_by FROM model_grants WHERE id = ?', [candidate.id]))
    expect(closed).toMatchObject({ actor_id: account.id, disabled_by: admin.id })
    const other = await issue()
    pending.push(() => transaction(tx => tx.execute('DELETE FROM grant_admins WHERE actor_id = ?', [admin.id])))
    await expect(racing.disableGrant(other.id, admin)).rejects.toMatchObject({ statusCode: 403 })
    const [[open]] = await transaction(tx => tx.execute<RowDataPacket[]>('SELECT disabled_at FROM model_grants WHERE id = ?', [other.id]))
    expect(open?.disabled_at).toBeNull()
  }))
