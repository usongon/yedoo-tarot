/** 验证本地预览可以抽牌，同时禁用解读和兑换。 */

import { expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import { createLocalApi } from '../apps/local-ai.js'
import { createCatalog } from '../contracts/catalog.js'
import type { ReadingView } from '../contracts/models.js'
import { migrate } from '../db/migrate.js'
import { transactionOn, type LocalDatabase, type Tx } from '../db/client.js'
import { cardIdentities } from '../deck/schema.js'
import { createReleases } from '../server/catalog/releases.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

const test = it.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')
const origin = 'http://127.0.0.1:5173'
const catalog = createCatalog({ deckVersion: 'test', meaningVersion: 'test', imageManifestVersion: 'test' })
const releases = createReleases([{
  version: 'test', image: () => undefined,
  cards: cardIdentities.map(card => ({ ...card, alt: '卡面', upright: '正位', reversed: '逆位', cues: ['读牌线索'] })),
}])
const transactionFor = (config: LocalDatabase) => <T>(work: (tx: Tx) => Promise<T>) => transactionOn(config, work)

async function guest(api: ReturnType<typeof createLocalApi>['api']) {
  const login = await api.inject({ method: 'POST', url: '/api/v1/auth/guest', headers: { origin } })
  expect(login.statusCode).toBe(201)
  const cookie = String(login.headers['set-cookie']).split(';')[0]!
  const post = (path: string, payload: object, key: string = randomUUID()) => api.inject({
    method: 'POST', url: '/api/v1' + path, payload, headers: { origin, cookie, 'idempotency-key': key },
  })
  const get = (path: string) => api.inject({ url: '/api/v1' + path, headers: { origin, cookie } })
  return {
    post, get,
    async reading(): Promise<ReadingView> {
      const start = await post('/sessions', { spread: { id: 'three', version: '1' } })
      expect(start.statusCode).toBe(201)
      const { sessionId, selectionIds } = start.json()
      const reveal = await post('/sessions/' + sessionId + '/reveal', {
        selectionIds: selectionIds.slice(0, 3), mode: 'direct',
      })
      expect(reveal.statusCode).toBe(200)
      return reveal.json()
    },
  }
}

test('allows local draws with interpretation and redemption disabled', () => withTestDatabase(async database => {
  await migrate(database)
  const transaction = transactionFor(database)
  const runtime = createLocalApi({ catalog, releases, transaction, origin })
  try {
    const viewer = await guest(runtime.api)
    const reading = await viewer.reading()
    expect(reading.shown).toBe(3)
    expect((await viewer.get('/capabilities')).json()).toEqual({ login: { email: false, sms: false }, ai: false })
    expect((await viewer.post('/grants/redeem', { code: 'Q'.repeat(43) })).statusCode).toBe(404)
    const job = await viewer.post('/interpretations', {
      purpose: 'final', readingId: reading.id, expectedVersion: reading.version, turn: reading.turn,
    })
    expect(job.statusCode).toBe(410)
    expect(await transaction(async tx => (await tx.query<RowDataPacket[]>('SELECT enabled, budget FROM model_cost_policy'))[0])).toEqual([{ enabled: 0, budget: '0' }])
  } finally { await runtime.stop() }
}))
