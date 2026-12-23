/** 验证洗牌结果可复现、选牌标识不暴露牌面，以及会话替换和过期行为。 */

import { expect, test } from 'vitest'
import { buildApi } from '../apps/api.js'
import { createCatalog } from '../contracts/catalog.js'
import type { ReadingView } from '../contracts/models.js'
import { transactionOn } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { updateResource } from '../server/identity/guard.js'
import { cardIdentities } from '../deck/schema.js'
import { deriveChoices } from '../server/table/shuffle.js'
import { createSessionService } from '../server/table/session.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

const secret = Buffer.alloc(32, 5)
const versions = { deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }
const startInput = { spread: { id: 'three', version: '1' }, question: '今夜坐哪班船？' }

test('C02 privately derives all canonical identities with reproducible, independent choices', () => {
  const deck = deriveChoices(secret, 'v1', 'session-1')
  expect(deck).toEqual(deriveChoices(secret, 'v1', 'session-1'))
  expect(deck).not.toEqual(deriveChoices(secret, 'v2', 'session-1'))
  expect(deck).not.toEqual(deriveChoices(secret, 'v1', 'session-2'))
  expect(deck.map(choice => choice.cardId))
    .not.toEqual(deriveChoices(secret, 'v1', 'session-2').map(choice => choice.cardId))
  expect(deck).toHaveLength(78)
  expect(new Set(deck.map(choice => choice.cardId))).toEqual(new Set(cardIdentities.map(card => card.id)))
  expect(new Set(deck.map(choice => choice.orientation))).toEqual(new Set(['upright', 'reversed']))
  expect(new Set(deck.map(choice => choice.selectionId)).size).toBe(78)
})

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('C02 session routes protect private choices and replace or expire sessions atomically', async () =>
  withTestDatabase(async config => {
    await migrate(config)
    const transaction = <T>(work: Parameters<typeof transactionOn<T>>[1]) => transactionOn(config, work)
    const origin = 'https://night-ferry.example'
    const catalog = createCatalog(versions)
    const initial = Date.UTC(2026, 11, 17)
    let time = initial
    const deps = { keyVersion: 'v1', commandKey: Buffer.alloc(32, 6), keys: { v1: secret }, now: () => time }
    const service = createSessionService(catalog, deps)
    const readingContent = () =>
      cardIdentities.map(card => ({ ...card, cues: [{ id: 'cue', text: 'Cue for ' + card.id }] }))
    const api = buildApi({ catalog, identity: { origin, transaction }, sessions: deps, readingContent })
    try {
      const login = async () => {
        const response = await api.inject({ method: 'POST', url: '/api/v1/auth/guest', headers: { origin } })
        expect(response.statusCode).toBe(201)
        return { actor: response.json(), cookie: String(response.headers['set-cookie']).split(';')[0]! }
      }
      const owner = await login()
      const foreign = await login()
      const base = '/api/v1/sessions'
      const noActor = await api.inject({ url: base + '/missing' })
      expect(noActor.statusCode).toBe(401)
      expect(noActor.headers['cache-control']).toBe('no-store')
      const post = (url: string, key: string, payload: object = {}) => api.inject({
        method: 'POST', url, payload, headers: { origin, cookie: owner.cookie, 'idempotency-key': key },
      })
      const get = (id: string, cookie = owner.cookie) =>
        api.inject({ url: base + '/' + id, headers: { cookie } })
      expect((await post(base, 'seed', { ...startInput, seed: 1 })).statusCode).toBe(422)
      const first = await post(base, 'first', startInput)
      expect(first.statusCode).toBe(201)
      expect(first.headers['cache-control']).toBe('no-store')
      const a = first.json()
      expect(Object.keys(a).sort()).toEqual(['expiresAt', 'selectionIds', 'sessionId'])
      expect(a.selectionIds).toHaveLength(78)
      expect(new Set(a.selectionIds).size).toBe(78)
      expect((await get(a.sessionId)).json()).toEqual(a)
      expect((await get(a.sessionId, foreign.cookie)).statusCode).toBe(404)
      expect((await post(base, 'first', startInput)).json()).toEqual(a)
      expect((await post(base, 'first', { ...startInput, question: 'changed' })).statusCode).toBe(409)

      const updatedApi = buildApi({
        catalog: { ...catalog, spreads: catalog.spreads.map(spread =>
          spread.id === 'three' ? { ...spread, version: '2' } : spread) },
        identity: { origin, transaction },
        sessions: deps,
      })
      try {
        const retryWithUpdatedCatalog = (key: string) => updatedApi.inject({
          method: 'POST', url: base, payload: startInput,
          headers: { origin, cookie: owner.cookie, 'idempotency-key': key },
        })
        const replay = await retryWithUpdatedCatalog('first')
        expect(replay.statusCode).toBe(201)
        expect(replay.json()).toEqual(a)
        expect((await retryWithUpdatedCatalog('new-obsolete')).statusCode).toBe(422)
      } finally {
        await updatedApi.close()
      }

      const select = (id: string, selectionId: string) =>
        transaction(tx => service.validateSelections(tx, owner.actor, id, [selectionId]))
      const mapped = await transaction(tx => service.validateSelections(tx, owner.actor, a.sessionId, a.selectionIds))
      expect(new Set(mapped.map(choice => choice.cardId))).toEqual(new Set(cardIdentities.map(card => card.id)))
      const reshuffle = () => post(base + '/' + a.sessionId + '/reshuffle', 'replace')
      const replacement = await reshuffle()
      expect(replacement.statusCode).toBe(201)
      const b = replacement.json()
      expect(b.sessionId).not.toBe(a.sessionId)
      expect((await reshuffle()).json()).toEqual(b)
      const oldView = await get(a.sessionId)
      expect(oldView.statusCode).toBe(410)
      expect(oldView.headers['cache-control']).toBe('no-store')
      expect((await get(a.sessionId, foreign.cookie)).statusCode).toBe(404)
      expect((await post(base, 'first', startInput)).statusCode).toBe(410)
      await expect(select(a.sessionId, a.selectionIds[0])).rejects.toMatchObject({ statusCode: 410 })
      await expect(select(b.sessionId, a.selectionIds[0])).rejects.toMatchObject({ statusCode: 422 })
      await expect(select(b.sessionId, b.selectionIds[0] + 'x')).rejects.toMatchObject({ statusCode: 422 })
      const replacementOrder = await transaction(tx =>
        service.validateSelections(tx, owner.actor, b.sessionId, b.selectionIds))
      expect(replacementOrder.map(choice => choice.cardId)).not.toEqual(mapped.map(choice => choice.cardId))
      const positions = [77, 0, 39]
      const manual = positions.map(position => b.selectionIds[position])
      const reveal = (id: string, key: string, selectionIds: string[]) =>
        post(base + '/' + id + '/reveal', key, { selectionIds, mode: 'direct' })
      const obsolete = await reveal(a.sessionId, 'old-deck', positions.map(position => a.selectionIds[position]))
      expect(obsolete.statusCode).toBe(410)
      const staleSelection = await reveal(b.sessionId, 'old-selection', [a.selectionIds[77], ...manual.slice(1)])
      expect(staleSelection.statusCode).toBe(422)
      const revealed = await reveal(b.sessionId, 'new-selection', manual)
      expect(revealed.statusCode).toBe(200)
      const reading = revealed.json<ReadingView>()
      expect(reading).toMatchObject({ question: startInput.question, shown: positions.length })
      expect(reading.cards.map(card => ({ cardId: card.id, orientation: card.orientation }))).toEqual(
        positions.map(position => {
          const { cardId, orientation } = replacementOrder[position]!
          return { cardId, orientation }
        }),
      )
      const concurrent = await Promise.all([post(base, 'concurrent', startInput), post(base, 'concurrent', startInput)])
      expect(concurrent.map(response => response.statusCode)).toEqual([201, 201])
      expect(concurrent[0]!.json()).toEqual(concurrent[1]!.json())
      const concurrentId = concurrent[0]!.json().sessionId
      const ref = { id: concurrentId, kind: 'session' as const, version: 1 }
      await transaction(tx => updateResource(tx, owner.actor, ref, { version: 2 }))
      expect((await post(base, 'concurrent', startInput)).statusCode).toBe(409)
      await transaction(tx => updateResource(tx, owner.actor, { ...ref, version: 2 }, { version: 3, deleted: true }))
      expect((await post(base, 'concurrent', startInput)).statusCode).toBe(404)

      const expiring = await post(base, 'expiring', startInput)
      expect(expiring.statusCode).toBe(201)
      const { sessionId, selectionIds } = expiring.json()
      time = initial + 30 * 60 * 1000
      expect((await get(sessionId)).statusCode).toBe(410)
      await expect(select(sessionId, selectionIds[0])).rejects.toMatchObject({ statusCode: 410 })
    } finally {
      await api.close()
    }
  }))
