/** 同一身份在同一上海日只能抽一次，清除牌面也不能重新领取。 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import { expect, test } from 'vitest'
import { buildApi } from '../apps/api.js'
import { createCatalog } from '../contracts/catalog.js'
import { transactionOn, type Tx } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { cardIdentities } from '../deck/schema.js'
import { cleanupDaily } from '../server/table/daily.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

function signal() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')(
  'C04 claims once per actor and Shanghai day, with independently erasable faces', () =>
    withTestDatabase(async config => {
      await migrate(config)
      const transaction = <T>(work: Parameters<typeof transactionOn<T>>[1]) => transactionOn(config, work)
      const actorId = randomUUID()
      const tokens = [randomBytes(32), randomBytes(32)]
      await transaction(async tx => {
        await tx.execute("INSERT INTO actors (id, kind) VALUES (?, 'account')", [actorId])
        for (const token of tokens) {
          await tx.execute(`INSERT INTO actor_sessions VALUES (?, ?, TIMESTAMPADD(DAY, 1, UTC_TIMESTAMP(6)))`,
            [createHash('sha256').update(token.toString('base64url')).digest(), actorId])
        }
      })
      const cookies = tokens.map(token => '__Host-nf_session=' + token.toString('base64url'))
      const origin = 'https://night-ferry.example'
      let time = Date.UTC(2026, 11, 17, 15, 59, 59)
      let resolves = 0
      let firstClockRead: number | undefined
      const clock = () => {
        const value = firstClockRead ?? time
        firstClockRead = undefined
        return value
      }
      let pauseQuery: ((sql: string, after: boolean) => Promise<void>) | undefined
      const apiTransaction = <T>(work: (tx: Tx) => Promise<T>) => transaction(tx => work(new Proxy(tx, {
        get(target, property) {
          if (property === 'execute') return async (sql: string, ...args: []) => {
            await pauseQuery?.(sql, false)
            const result = await target.execute(sql, ...args)
            await pauseQuery?.(sql, true)
            return result
          }
          const value = Reflect.get(target, property)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })))
      async function crossMidnight<T>(sqlPrefix: string, request: () => Promise<T>, after = false) {
        const reached = signal()
        const released = signal()
        pauseQuery = async (sql, queryCompleted) => {
          if (!sql.startsWith(sqlPrefix) || queryCompleted !== after) return
          reached.release()
          await released.promise
        }
        const response = request()
        try {
          await Promise.race([
            reached.promise,
            response.then(() => { throw new Error('Request completed before the test reached its pause') }),
          ])
          time += 1000
          await transaction(tx => cleanupDaily(tx, new Date(time)))
        } finally {
          pauseQuery = undefined
          released.release()
        }
        return response
      }
      const api = buildApi({
        catalog: createCatalog({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }),
        identity: { origin, transaction: apiTransaction },
        sessions: { keyVersion: 'v1', commandKey: Buffer.alloc(32, 6), keys: { v1: Buffer.alloc(32, 5) }, now: clock },
        readingContent: () => {
          resolves++
          return cardIdentities.map(card => ({ ...card, cues: [{ id: 'cue', text: 'Cue for ' + card.id }] }))
        },
      })
      try {
        const call = (method: 'GET' | 'POST' | 'DELETE', path: string, key: string, payload?: object, cookie = cookies[0]!) =>
          api.inject({ method, url: '/api/v1' + path, ...(payload && { payload }), headers: { origin, cookie, 'idempotency-key': key } })
        const claim = (key: string, cookie?: string, expectedDay = '2026-12-17') =>
          call('POST', '/daily', key, { expectedDay }, cookie)
        const clear = (day: string, keepFace: boolean, key = String(keepFace)) =>
          call('DELETE', '/daily/' + day, key, { keepFace })
        const race = await Promise.all([claim('same'), claim('same', cookies[1]), claim('other', cookies[1])])
        expect(race.map(response => response.statusCode)).toEqual([200, 200, 200])
        const first = race[0]!.json()
        expect(first.shanghaiDay).toBe('2026-12-17')
        expect(first.reading.cards).toHaveLength(1)
        expect(race.map(response => response.json())).toEqual([first, first, first])
        expect(resolves).toBe(1)
        expect(race[0]!.headers['cache-control']).toBe('no-store')
        const readingPath = '/readings/' + first.reading.id
        const hiddenSessionId = await transaction(async tx => {
          const [[row]] = await tx.execute<RowDataPacket[]>('SELECT session_id FROM table_readings WHERE id = ?', [first.reading.id])
          return row?.session_id as string
        })
        expect(hiddenSessionId).toBeDefined()
        const session = await call('POST', '/sessions', 'ordinary', { spread: { id: 'single', version: '1' } })
        const single = await call('POST', '/sessions/' + session.json().sessionId + '/reveal',
          'ordinary', { selectionIds: [], fill: true })
        expect(single.statusCode).toBe(200)
        expect(single.json().id).not.toBe(first.reading.id)
        const guest = await call('POST', '/auth/guest', 'guest', undefined, '')
        const guestCookie = String(guest.headers['set-cookie']).split(';')[0]
        expect((await call('GET', readingPath, '', undefined, guestCookie)).statusCode).toBe(404)
        expect((await call('POST', '/daily', 'same', { expectedDay: '2026-12-17', now: time + 1000 })).statusCode).toBe(422)
        expect((await claim('same', '')).statusCode).toBe(401)
        expect((await clear(first.shanghaiDay, true)).statusCode).toBe(204)
        expect((await clear(first.shanghaiDay, true)).statusCode).toBe(204)
        expect((await clear(first.shanghaiDay, false, 'true')).statusCode).toBe(409)
        const { id, name, orientation } = first.reading.cards[0]
        expect((await claim('same')).json()).toEqual({ shanghaiDay: first.shanghaiDay, face: { id, name, orientation } })
        expect((await call('GET', readingPath, '')).statusCode).toBe(404)
        expect((await call('GET', '/sessions/' + hiddenSessionId, '')).statusCode).toBe(404)
        await transaction(async tx => {
          const [[row]] = await tx.execute<RowDataPacket[]>(`
            SELECT (SELECT COUNT(*) FROM table_readings WHERE id = ?) +
              (SELECT COUNT(*) FROM table_sessions WHERE id = ?) +
              (SELECT COUNT(*) FROM commands WHERE result_id = ?) +
              (SELECT COUNT(*) FROM actor_resources WHERE id IN (?, ?)) AS n
          `, [first.reading.id, hiddenSessionId, first.reading.id, first.reading.id, hiddenSessionId])
          expect(row?.n).toBe(0)
        })
        expect((await clear(first.shanghaiDay, false)).statusCode).toBe(204)
        expect((await claim('third')).json()).toEqual({ shanghaiDay: first.shanghaiDay, claimed: true })
        expect((await clear(first.shanghaiDay, true)).statusCode).toBe(204)
        expect((await claim('same')).json()).toEqual({ shanghaiDay: first.shanghaiDay, claimed: true })
        time += 1000
        await transaction(tx => cleanupDaily(tx, new Date(time)))
        await transaction(async tx => {
          for (const table of ['daily_claims', 'daily_clear_commands']) {
            const [[row]] = await tx.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM ??', [table])
            expect(row?.n).toBe(0)
          }
        })
        const stale = await claim('same')
        expect(stale.statusCode).toBe(409)
        expect(stale.json()).toEqual({ code: 'conflict', message: '请求与会话状态冲突', shanghaiDay: '2026-12-18' })
        expect(resolves).toBe(2)
        const tomorrow = (await claim('same', undefined, '2026-12-18')).json()
        expect(tomorrow.shanghaiDay).toBe('2026-12-18')
        expect(tomorrow.reading.id).not.toBe(first.reading.id)
        expect((await clear(first.shanghaiDay, false)).statusCode).toBe(404)
        expect((await claim('same', undefined, '2026-12-18')).json()).toEqual(tomorrow)
        expect((await call('GET', '/readings/' + single.json().id, '')).statusCode).toBe(200)
        time += 1000 * 60 * 60 * 24 - 1
        await transaction(tx => cleanupDaily(tx, new Date(time)))
        expect((await call('GET', '/readings/' + tomorrow.reading.id, '')).statusCode).toBe(200)
        expect(resolves).toBe(3)
        time += 1
        await transaction(tx => cleanupDaily(tx, new Date(time)))
        expect((await call('GET', '/readings/' + tomorrow.reading.id, '')).statusCode).toBe(410)

        time = Date.UTC(2026, 11, 19, 15, 59, 59)
        const delayedClaim = await crossMidnight('INSERT INTO daily_claims', () => claim('late', undefined, '2026-12-19'))
        expect(delayedClaim.statusCode).toBe(409)
        expect(delayedClaim.json().shanghaiDay).toBe('2026-12-20')
        await transaction(async tx => {
          const [[row]] = await tx.execute<RowDataPacket[]>(
            'SELECT COUNT(*) AS n FROM daily_claims WHERE shanghai_day = ?', ['2026-12-19'])
          expect(row?.n).toBe(0)
        })
        const fresh = await claim('fresh', undefined, '2026-12-20')
        expect(fresh.statusCode).toBe(200)
        time = Date.UTC(2026, 11, 20, 15, 59, 59)
        const delayedClear = await crossMidnight('SELECT reading_id, face FROM daily_claims', () => clear('2026-12-20', false), true)
        expect(delayedClear.statusCode).toBe(404)
        time = Date.UTC(2026, 11, 21, 15, 59, 59)
        const separateActors = await Promise.all([
          claim('fresh', undefined, '2026-12-21'),
          claim('fresh', guestCookie, '2026-12-21'),
        ])
        expect(separateActors.map(response => response.statusCode)).toEqual([200, 200])
        expect(separateActors[0]!.json().reading.id).not.toBe(separateActors[1]!.json().reading.id)

        time = Date.UTC(2026, 11, 21, 16)
        firstClockRead = time - 500
        const boundaryClaim = await claim('boundary', undefined, '2026-12-22')
        expect(boundaryClaim.statusCode).toBe(409)
        expect(boundaryClaim.json().shanghaiDay).toBe('2026-12-21')
        firstClockRead = time - 500
        const boundaryClear = await clear('2026-12-22', false)
        expect(boundaryClear.statusCode).toBe(404)
        expect((await call('GET', '/readings/' + separateActors[0]!.json().reading.id, '')).statusCode).toBe(200)
        expect((await claim('boundary', undefined, '2026-12-22')).json().shanghaiDay).toBe('2026-12-22')
      } finally {
        await api.close()
      }
    }))
