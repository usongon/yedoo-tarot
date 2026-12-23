/** 验证首次翻牌锁定选择顺序，并能恢复已提交的回合进度。 */

import { expect, test } from 'vitest'
import { buildApi } from '../apps/api.js'
import { createCatalog } from '../contracts/catalog.js'
import { transactionOn } from '../db/client.js'
import { updateResource } from '../server/identity/guard.js'
import { migrate } from '../db/migrate.js'
import { cardIdentities } from '../deck/schema.js'
import { deriveChoices } from '../server/table/shuffle.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

const secret = Buffer.alloc(32, 5)
const versions = { deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('C03 locks a single ordered reading and recovers committed turns', async () =>
  withTestDatabase(async config => {
    await migrate(config)
    const transaction = <T>(work: Parameters<typeof transactionOn<T>>[1]) => transactionOn(config, work)
    const origin = 'https://night-ferry.example'
    const catalog = createCatalog(versions)
    const initial = Date.UTC(2026, 11, 17)
    let time = initial
    const sessions = { keyVersion: 'v1', commandKey: Buffer.alloc(32, 6), keys: { v1: secret }, now: () => time }
    const readingContent = (version: typeof versions) => {
      expect(version).toEqual(versions)
      return cardIdentities.map(card => ({ ...card, cues: [{ id: 'cue', text: 'Cue for ' + card.id }] }))
    }
    const options = { catalog, identity: { origin, transaction }, sessions, readingContent }
    const api = buildApi(options)
    try {
      const login = async () => {
        const response = await api.inject({ method: 'POST', url: '/api/v1/auth/guest', headers: { origin } })
        expect(response.statusCode).toBe(201)
        return { actor: response.json(), cookie: String(response.headers['set-cookie']).split(';')[0]! }
      }
      const { actor, cookie: owner } = await login()
      const { cookie: foreign } = await login()
      const post = (path: string, key: string, payload: object, cookie = owner) =>
        api.inject({ method: 'POST', url: '/api/v1' + path, payload, headers: { origin, cookie, 'idempotency-key': key } })
      const get = (path: string, cookie = owner) => api.inject({ url: '/api/v1' + path, headers: { cookie } })
      const start = async (id: string, key: string) => {
        const response = await post('/sessions', key, { spread: { id, version: '1' } })
        expect(response.statusCode).toBe(201)
        return response.json()
      }
      const a = await start('three', 'a')
      const b = await start('three', 'b')
      const revealPath = '/sessions/' + a.sessionId + '/reveal'
      const picked = a.selectionIds[10]
      const body = { selectionIds: [picked], fill: true }
      for (const invalid of [
        { selectionIds: [picked] },
        { selectionIds: [picked, picked], fill: true },
        { selectionIds: [b.selectionIds[0]], fill: true },
      ]) expect((await post(revealPath, 'reveal', invalid)).statusCode).toBe(422)
      const firstRace = await Promise.all([post(revealPath, 'reveal', body), post(revealPath, 'reveal', body)])
      expect(firstRace.map(response => response.statusCode)).toEqual([200, 200])
      expect(firstRace[1]!.json()).toEqual(firstRace[0]!.json())

      const locked = (await get('/sessions/' + a.sessionId)).json()
      expect(Object.keys(locked).sort()).toEqual(['readingId', 'sessionId'])
      const path = '/readings/' + locked.readingId
      const recovered = await get(path)
      expect(recovered.statusCode).toBe(200)
      expect(recovered.headers['cache-control']).toBe('no-store')
      const first = recovered.json().reading
      expect((await post(revealPath, 'reveal', body)).json()).toEqual(first)
      const changed = await post(revealPath, 'reveal', { ...body, selectionIds: [a.selectionIds[11]] })
      expect(changed.statusCode).toBe(409)
      expect(changed.json().progress).toEqual({ readingId: first.id, version: first.version, shown: first.shown })
      expect((await post(revealPath, 'second-key', body)).json()).toEqual(first)
      const conflict = await post(revealPath, 'different-mode', { ...body, mode: 'direct' })
      expect(conflict.statusCode).toBe(409)
      expect(conflict.json()).toMatchObject({
        code: 'conflict', progress: { readingId: first.id, version: first.version, shown: first.shown },
      })
      expect(Object.keys(conflict.json().progress).sort()).toEqual(['readingId', 'shown', 'version'])
      const denied = await post(revealPath, 'reveal', { ...body, mode: 'direct' }, foreign)
      expect(denied.statusCode).toBe(404)
      expect(denied.json()).not.toHaveProperty('progress')
      const deck = deriveChoices(secret, 'v1', a.sessionId)
      const expected = [deck[10]!, deck[0]!, deck[1]!]
      expect(first.shown).toBe(1)
      expect(first.cards.map((card: { id: string }) => card.id)).toEqual([expected[0]!.cardId])
      expect(JSON.stringify(first)).not.toContain(expected[1]!.cardId)
      expect((await get(path, foreign)).statusCode).toBe(404)
      expect((await get(path, '')).statusCode).toBe(401)
      expect((await get('/sessions/' + a.sessionId, foreign)).statusCode).toBe(404)

      const send = (key: string, payload: object, cookie = owner) => post(path + '/turns', key, payload, cookie)
      const next = { turn: first.turn, action: 'next', answer: 'first answer', replyTo: first.turn }
      expect((await send('take-1', next, foreign)).statusCode).toBe(404)
      const race = await Promise.all([send('take-1', next), send('take-2', next)])
      expect(race.map(r => r.statusCode).sort()).toEqual([200, 409])
      const winner = race.findIndex(r => r.statusCode === 200)
      const second = race[winner]!.json()
      expect(second.reading.shown).toBe(2)
      expect(second.answer).toBe(next.answer)
      expect((await send('take-' + (winner + 1), next)).json()).toEqual(second)
      expect((await send('wrong-reply', {
        turn: second.reading.turn, action: 'stay', replyTo: 'unknown-turn', answer: 'discard',
      })).statusCode).toBe(409)
      const stayBody = { turn: second.reading.turn, action: 'stay', replyTo: second.reading.turn, answer: 'second answer' }
      const stay = (await send('stay', stayBody)).json()
      expect(stay.reading.cards).toEqual(second.reading.cards)
      expect((await send('stay', stayBody)).json()).toEqual(stay)
      expect((await send('stay', { ...stayBody, answer: 'changed' })).statusCode).toBe(409)
      const finishBody = { turn: stay.reading.turn, action: 'finish' }
      const finish = (await send('finish', finishBody)).json()
      expect(finish.interpretation).toBe('pending')
      expect(finish.reading.shown).toBe(3)
      expect(finish.reading.cards.map((card: { id: string; orientation: string }) => [card.id, card.orientation]))
        .toEqual(expected.map(card => [card.cardId, card.orientation]))
      expect((await send('finish', finishBody)).json()).toEqual(finish)
      const reopened = buildApi({
        ...options,
        readingContent: () => { throw new Error('Recovery must read the committed snapshot') },
      })
      try {
        const recovered = await reopened.inject({ url: '/api/v1' + path, headers: { cookie: owner } })
        expect(recovered.statusCode).toBe(200)
        expect(recovered.json()).toEqual({
          reading: finish.reading,
          answers: [{ turn: first.turn, revision: 2, shown: 1, answer: next.answer }, { turn: second.reading.turn, revision: 3, shown: 2, answer: stayBody.answer }],
        })
      } finally {
        await reopened.close()
      }
      expect((await send('finish-again', { turn: finish.reading.turn, action: 'finish' })).statusCode).toBe(409)

      for (const key of ['reveal', 'second-key']) {
        const stale = await post(revealPath, key, body)
        expect(stale.statusCode).toBe(409)
        expect(stale.json().progress).toEqual({
          readingId: first.id, version: finish.reading.version, shown: finish.reading.shown,
        })
      }
      expect((await post(revealPath, 'fresh-after-finish', body)).json()).toEqual(finish.reading)
      expect((await send('stay', stayBody)).statusCode).toBe(409)

      for (const spread of catalog.spreads) {
        const session = await start(spread.id, spread.id)
        const reveal = '/sessions/' + session.sessionId + '/reveal'
        const manual = { selectionIds: session.selectionIds.slice(0, spread.positions.length).reverse() }
        const response = await post(reveal, 'manual-' + spread.id, manual)
        expect(response.statusCode).toBe(200)
        let current = response.json()
        const bySelection = new Map(deriveChoices(secret, 'v1', session.sessionId)
          .map(card => [card.selectionId, card.cardId]))
        const expectedIds = manual.selectionIds.map((id: string) => bySelection.get(id))
        const visibleIds = () => current.cards.map((card: { id: string }) => card.id)
        expect(current.shown).toBe(1)
        expect(visibleIds()).toEqual(expectedIds.slice(0, 1))
        for (let end = 2; end <= spread.positions.length; end++) {
          if (spread.id === 'cross' && end === 2) {
            const reply = await post('/readings/' + current.id + '/turns', 'cross-card-1-answer', {
              action: 'stay', turn: current.turn, replyTo: current.turn, answer: 'answer on first card',
            })
            expect(reply.statusCode).toBe(200)
            expect(reply.json().reading.cards).toEqual(current.cards)
            expect(reply.json().answer).toBe('answer on first card')
            expect((await get('/readings/' + current.id)).json().answers).toEqual([
              { turn: current.turn, revision: 2, shown: 1, answer: 'answer on first card' },
            ])
            current = reply.json().reading
          }
          const next = await post('/readings/' + current.id + '/turns', spread.id + '-' + end, {
            action: 'next', turn: current.turn,
          })
          expect(next.statusCode).toBe(200)
          expect(next.json().interpretation).toBe(end === spread.positions.length ? 'pending' : 'not_requested')
          current = next.json().reading
          expect(current.shown).toBe(end)
          expect(visibleIds()).toEqual(expectedIds.slice(0, end))
        }
        expect(current.cards.map((card: { positionId: string }) => card.positionId)).toEqual(spread.positions.map(p => p.id))

        const directSession = await start(spread.id, 'direct-session-' + spread.id)
        const directPath = '/sessions/' + directSession.sessionId + '/reveal'
        const directBody = { selectionIds: [], fill: true, mode: 'direct' }
        const direct = await post(directPath, 'direct-' + spread.id, directBody)
        expect(direct.statusCode).toBe(200)
        const reading = direct.json()
        expect(reading.shown).toBe(spread.positions.length)
        expect(reading.cards.map((card: { positionId: string }) => card.positionId)).toEqual(spread.positions.map(p => p.id))
        await transaction(tx => updateResource(tx, actor, { kind: 'reading', id: reading.id, version: 1 },
          { version: 2, deleted: true }))
        const deleted = await post(directPath, 'direct-' + spread.id, directBody)
        expect(deleted.statusCode).toBe(404)
        expect(deleted.json()).not.toHaveProperty('progress')
        expect((await get('/sessions/' + directSession.sessionId)).statusCode).toBe(404)
        expect((await get('/readings/' + reading.id)).statusCode).toBe(404)
      }
      const startBody = { spread: { id: 'three', version: '1' } }
      for (const status of [404, 410]) {
        const started = await start('three', 'source-' + status)
        const shuffleSource = await start('three', 'shuffle-source-' + status)
        const shufflePath = '/sessions/' + shuffleSource.sessionId + '/reshuffle'
        const shuffled = await post(shufflePath, 'shuffle-' + status, {})
        expect(shuffled.statusCode).toBe(201)
        const ids = [started.sessionId, shuffled.json().sessionId]
        for (const sessionId of ids) {
          const locked = await post('/sessions/' + sessionId + '/reveal', 'lock-' + sessionId, {
            selectionIds: [], fill: true,
          })
          expect(locked.statusCode).toBe(200)
          expect((await get('/sessions/' + sessionId)).statusCode).toBe(200)
          if (status === 404) await transaction(tx =>
            updateResource(tx, actor, { kind: 'reading', id: locked.json().id, version: 1 }, { version: 2, deleted: true }))
        }
        if (status === 410) time = initial + 24 * 60 * 60 * 1000
        for (const id of ids) expect((await get('/sessions/' + id)).statusCode).toBe(status)
        expect((await post('/sessions', 'source-' + status, startBody)).statusCode).toBe(status)
        expect((await post(shufflePath, 'shuffle-' + status, {})).statusCode).toBe(status)
      }
      time = initial + 24 * 60 * 60 * 1000
      expect((await get(path)).statusCode).toBe(410)
      expect((await get('/sessions/' + a.sessionId)).statusCode).toBe(410)
      expect((await send('finish', finishBody)).statusCode).toBe(410)
      const expired = await post(revealPath, 'reveal', body)
      expect(expired.statusCode).toBe(410)
      expect(expired.json()).not.toHaveProperty('progress')
    } finally {
      await api.close()
    }
  }))
