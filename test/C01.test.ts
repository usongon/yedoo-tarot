/** 验证游客会话独立签发和撤销，以及新旧站点的来源校验。 */

import { expect, test } from 'vitest'
import { buildApi } from '../apps/api.js'
import { createCatalog } from '../contracts/catalog.js'
import { commandDigest, once, transactionOn, type ResultReference } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { assertOwner, registerResource, updateResource } from '../server/identity/guard.js'
import { requireActor } from '../server/identity/session.js'
import { createMailbox } from './mailbox.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('C01 issues and revokes independent guest credentials', async () =>
  withTestDatabase(async config => {
    await migrate(config)
    const origin = 'https://night-ferry.example'
    const inbox = createMailbox()
    const logs: object[] = []
    const transaction = <T>(work: Parameters<typeof transactionOn<T>>[1]) => transactionOn(config, work)
    const api = buildApi({
      catalog: createCatalog({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }),
      identity: {
        origin, transaction,
        challenges: { environment: 'test', key: Buffer.alloc(32, 1), email: inbox.port },
      },
      log: entry => logs.push(entry),
    })
    const ref = { kind: 'reading', id: 'private-reading', version: 1 } as const
    const digest = commandDigest(Buffer.alloc(32, 1), ref)
    api.post('/create', request => transaction(async tx => {
      const owner = requireActor(request)
      await registerResource(tx, owner, ref)
      return {}
    }))
    api.get('/detail', request => transaction(async tx => {
      await assertOwner(tx, requireActor(request), ref)
      return {}
    }))
    api.get('/events', request => transaction(async tx => {
      await assertOwner(tx, requireActor(request), ref)
      return []
    }))
    api.delete('/delete', request => transaction(async tx => {
      await updateResource(tx, requireActor(request), ref, { version: 2, deleted: true })
      return {}
    }))
    api.post('/replay', request => transaction(async tx => {
      const owner = requireActor(request)
      return once<ResultReference>(tx, {
        actor: owner.id, action: 'replay', key: 'same-key', digest,
        reference: result => result,
        replay: async (tx, _actor, stored) => {
          await assertOwner(tx, owner, { ...ref, ...stored })
          return stored
        },
      }, async () => {
        await assertOwner(tx, owner, ref)
        return { id: ref.id, version: ref.version }
      })
    }))
    try {
      const login = () => api.inject({ method: 'POST', url: '/api/v1/auth/guest', headers: { origin } })
      expect((await api.inject({ method: 'POST', url: '/api/v1/auth/guest' })).statusCode).toBe(403)
      const first = await login()
      const second = await login()
      expect(first.statusCode).toBe(201)
      expect(second.statusCode).toBe(201)
      expect(first.json().id).not.toBe(second.json().id)
      const setCookie = String(first.headers['set-cookie'])
      expect(setCookie).toMatch(/Path=\/; Secure; HttpOnly; SameSite=Strict/)
      const cookie = setCookie.split(';')[0]!
      const session = () => api.inject({ url: '/api/v1/auth/session', headers: { cookie } })
      expect((await session()).json()).toEqual(first.json())
      expect((await api.inject({ url: '/api/v1/auth/session', headers: { cookie: cookie + '; ' + cookie } })).statusCode).toBe(401)
      expect((await api.inject({ url: '/api/v1/catalog', headers: { cookie } })).statusCode).toBe(200)
      const cookie2 = String(second.headers['set-cookie']).split(';')[0]!
      const send = (method: 'POST' | 'GET' | 'DELETE', url: string, credential: string) =>
        api.inject({ method, url, headers: {
          origin, cookie: credential, 'x-request-id': 'attacker-id', 'x-actor-id': first.json().id,
        } })
      const retry = await send('POST', '/api/v1/auth/guest', cookie)
      expect(retry.statusCode).toBe(200)
      expect(retry.json()).toEqual(first.json())
      expect(retry.headers['set-cookie']).toBeUndefined()
      expect((await send('POST', '/create', cookie)).statusCode).toBe(200)
      for (const [method, url] of [
        ['GET', '/detail'], ['GET', '/events'], ['POST', '/replay'], ['POST', '/replay'],
      ] as const) {
        expect((await send(method, url, cookie)).statusCode).toBe(200)
        const foreign = await send(method, url, cookie2)
        expect(foreign.statusCode).toBe(404)
        expect(foreign.json()).toEqual({ code: 'not_found', message: '资源不存在' })
      }
      expect((await send('DELETE', '/delete', cookie2)).statusCode).toBe(404)
      expect((await send('DELETE', '/delete', cookie)).statusCode).toBe(200)
      expect((await send('POST', '/replay', cookie)).statusCode).toBe(404)
      const anonymousChallenge = await api.inject({
        method: 'POST', url: '/api/v1/auth/challenges', headers: { origin },
        payload: { channel: 'email', destination: 'anonymous@example.invalid', purpose: 'login' },
      })
      expect(anonymousChallenge.statusCode).toBe(201)
      const duplicate = await api.inject({
        method: 'POST', url: '/api/v1/auth/verify', headers: { origin, cookie: cookie2 + '; ' + cookie2 },
        payload: { id: anonymousChallenge.json().id, code: inbox.messages.at(-1)!.code },
      })
      expect(duplicate.statusCode).toBe(401)
      expect(duplicate.headers['set-cookie']).toBeUndefined()
      const challenge = await api.inject({
        method: 'POST', url: '/api/v1/auth/challenges', headers: { origin, cookie: cookie2 },
        payload: { channel: 'email', destination: 'guest@example.invalid', purpose: 'login' },
      })
      expect(challenge.statusCode).toBe(201)
      const preview = await api.inject({
        method: 'POST', url: '/api/v1/auth/verify', headers: { origin, cookie: cookie2 },
        payload: { id: challenge.json().id, code: inbox.messages.at(-1)!.code },
      })
      expect(preview.json().status).toBe('confirmation-required')
      expect((await send('GET', '/api/v1/auth/session', cookie2)).json()).toEqual(second.json())
      const claimCookie = cookie2 + '; ' + String(preview.headers['set-cookie']).split(';')[0]
      const reviewed = await api.inject({ method: 'POST', url: '/api/v1/auth/claim/preview', headers: { origin, cookie: claimCookie }, payload: {} })
      expect(reviewed.statusCode).toBe(200)
      const rotated = await api.inject({ method: 'POST', url: '/api/v1/auth/claim/confirm',
        headers: { origin, cookie: claimCookie, 'idempotency-key': 'confirm' }, payload: { confirmation: reviewed.json().confirmation } })
      expect(rotated.statusCode).toBe(200)
      expect((await send('GET', '/api/v1/auth/session', cookie2)).statusCode).toBe(401)
      const accountCookie = String(rotated.headers['set-cookie']).split(';')[0]!
      const account = rotated.json().id
      expect((await send('GET', '/api/v1/auth/session', accountCookie)).json())
        .toEqual({ id: account, kind: 'account', roles: ['account'] })
      const logout = (source: string) => api.inject({
        method: 'POST', url: '/api/v1/auth/logout', headers: { origin: source, cookie },
      })
      expect((await logout('https://foreign.example')).statusCode).toBe(403)
      expect((await session()).statusCode).toBe(200)
      expect((await logout(origin)).statusCode).toBe(204)
      expect((await session()).statusCode).toBe(401)
      expect(logs.length).toBeGreaterThan(0)
      for (const entry of logs) {
        expect(Object.keys(entry).filter(key => !['requestId', 'version', 'durationMs', 'errorCode'].includes(key))).toEqual([])
        expect(entry).toMatchObject({ requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) })
      }
      const logged = JSON.stringify(logs)
      for (const forbidden of [origin, cookie, cookie2, accountCookie, first.json().id, account, ref.id]) {
        expect(logged).not.toContain(forbidden)
      }
    } finally {
      await api.close()
    }
  }))

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('accepts only host-matched origins while preserving legacy guest sessions', () =>
  withTestDatabase(async config => {
    await migrate(config)
    const origin = 'https://current.example'
    const legacyOrigin = 'https://legacy.example'
    const transaction = <T>(work: Parameters<typeof transactionOn<T>>[1]) => transactionOn(config, work)
    const catalog = createCatalog({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' })
    const options = { catalog, trustedProxyAddresses: ['127.0.0.1'] }
    const original = buildApi({ ...options, identity: { origin: legacyOrigin, transaction } })
    const api = buildApi({ ...options, identity: { origin, legacyOrigin, transaction } })
    const hostHeaders = (site: string, headers: Record<string, string> = {}) => ({
      host: new URL(site).host, 'x-forwarded-host': new URL(site).host, 'x-forwarded-proto': 'https', ...headers,
    })
    const guest = (site: string, headers: Record<string, string>) => api.inject({
      method: 'POST', url: '/api/v1/auth/guest', headers: hostHeaders(site, headers),
    })
    const session = (site: string, headers: Record<string, string>) => api.inject({
      url: '/api/v1/auth/session', headers: hostHeaders(site, headers),
    })
    try {
      const existing = await original.inject({
        method: 'POST', url: '/api/v1/auth/guest', headers: hostHeaders(legacyOrigin, { origin: legacyOrigin }),
      })
      expect(existing.statusCode).toBe(201)
      const oldCookie = String(existing.headers['set-cookie']).split(';')[0]!
      expect((await session(legacyOrigin, { cookie: oldCookie })).json()).toEqual(existing.json())
      expect((await session(legacyOrigin, { origin, cookie: oldCookie })).statusCode).toBe(403)
      expect((await guest(legacyOrigin, { origin: legacyOrigin, cookie: oldCookie })).json()).toEqual(existing.json())
      expect((await guest(legacyOrigin, { origin })).statusCode).toBe(403)
      expect((await guest(origin, { origin: legacyOrigin })).statusCode).toBe(403)
      expect((await guest(origin, {})).statusCode).toBe(403)
      expect((await guest('https://foreign.example', { origin })).statusCode).toBe(403)
      expect((await guest(origin, { origin: legacyOrigin, 'x-forwarded-host': new URL(legacyOrigin).host })).statusCode).toBe(403)
      const fresh = await guest(origin, { origin })
      expect(fresh.statusCode).toBe(201)
      expect(fresh.json().id).not.toBe(existing.json().id)
      expect(String(fresh.headers['set-cookie'])).toMatch(/^__Host-nf_session=.*; Path=\/; Secure; HttpOnly; SameSite=Strict/)
      expect(String(fresh.headers['set-cookie'])).not.toMatch(/; Domain=/i)
      expect((await session(origin, { cookie: String(fresh.headers['set-cookie']).split(';')[0]! })).json()).toEqual(fresh.json())
    } finally {
      await api.close()
      await original.close()
    }
  }))
