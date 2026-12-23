/** 验证生产模型配置指纹，以及合读等待分组任务结算和客户端断开时的处理。 */

import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { productionModel, productionProvider } from '../apps/production-ai.js'
import { createReleases } from '../server/catalog/releases.js'
import { calculate } from '../server/chart/calendar.js'
import { CURRENT_RULES } from '../server/chart/rules.js'
import type { JobContext } from '../server/jobs/recovery.js'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { RowDataPacket } from 'mysql2/promise'
import { buildApi } from '../apps/api.js'
import { createInterpretationWorker } from '../apps/worker.js'
import { createCatalog } from '../contracts/catalog.js'
import type { ReadingView } from '../contracts/models.js'
import { transactionOn, type Tx } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { cardIdentities } from '../deck/schema.js'
import { createGrantService } from '../server/access/grants.js'
import { makeActor } from '../server/identity/session.js'
import { waitForShortSettlement } from '../server/jobs/short-settlement.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'
import { fixtureStream, reading } from './provider.js'


const env = {
  NF_AI_PROVIDER: 'bailian', NF_BAILIAN_WORKSPACE: 'offline-workspace', NF_BAILIAN_API_KEY: Buffer.alloc(16, 63).toString(),
  NF_DEEPSEEK_API_KEY: Buffer.alloc(16, 63).toString(), NF_AI_PRICE_VERSION: 'offline-price', NF_AI_INPUT_RATE: '10', NF_AI_OUTPUT_RATE: '30',
}

function context(purpose: 'group' | 'follow_up' | 'final' | 'initial'): JobContext {
  if (purpose === 'initial') return {
    kind: 'chart', purpose, allowed: { quotes: [], memories: [] },
    fields: calculate({ calendar: 'gregorian', year: 1991, month: 2, day: 4, time: { precision: 'unknown' } },
      new Date('2026-12-17T00:00:00Z'), CURRENT_RULES),
  }
  if (reading.kind !== 'reading') throw new Error('Expected a reading fixture')
  return { ...reading, purpose }
}

describe('production provider routing', () => {
  it.each([
    ['bailian', 'group', { reasoning_effort: 'none' }],
    ['bailian', 'follow_up', { reasoning_effort: 'none' }],
    ['bailian', 'final', { thinking_budget: 128 }],
    ['bailian', 'initial', { thinking_budget: 128 }],
    ['deepseek', 'final', { thinking: { type: 'disabled' } }],
    ['deepseek', 'initial', { thinking: { type: 'disabled' } }],
  ] as const)('applies configured %s policy to %s while offline', async (provider, purpose, settings) => {
    const model = productionModel({ ...env, NF_AI_PROVIDER: provider })!
    const policyRow = { enabled: true, budget: '2000000', base_quote: '261440', follow_up_quote: '261440',
      actor_limit: 5, source_limit: 12, batch_limit: 30, site_limit: 40, in_flight_limit: 4 }
    const execute = vi.fn(async (statement: string) => [[statement.includes('model_cost_policy') ?
      policyRow : { status: 'dispatched', quote: '261440' }]])
    const transaction = <T>(work: (tx: Tx) => Promise<T>) => work({ execute } as unknown as Tx)
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('', { status: 503 }))
    vi.stubGlobal('fetch', fetch)
    try {
      const runner = productionProvider(model, transaction, createReleases([]), new AbortController().signal)
      await runner.send('offline-attempt', context(purpose), async () => {}, new AbortController().signal)
      expect(fetch).toHaveBeenCalledTimes(1)
      const [url, request] = fetch.mock.calls[0]!
      const body = JSON.parse(String(request?.body))
      expect(body).toMatchObject(settings)
      if (provider === 'bailian') {
        expect(url).toBe('https://offline-workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions')
        expect(body.model).toBe('qwen4-max')
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('names the effective policy in the worker configuration fingerprint', () => {
    const model = productionModel(env)!
    const fingerprint = (comparison: 'low' | 'off') => createHash('sha256').update(JSON.stringify([
      { provider: 'bailian', comparison }, 'offline-workspace', 'offline-price', '10', '30', 20_000, 2_048, 16_384,
    ])).digest('hex')
    expect(model.configuration).toBe(fingerprint('low'))
    expect(model.configuration).not.toBe(fingerprint('off'))
  })
})

const origin = 'https://tarot.example.test'
const catalog = createCatalog({ deckVersion: 'test', meaningVersion: 'test', imageManifestVersion: 'test' })
const releases = createReleases([{
  version: 'test', image: () => undefined,
  cards: cardIdentities.map(card => ({ ...card, alt: '牌面', upright: '正位', reversed: '逆位', cues: ['线索'] })),
}])
const sentence = '这张牌请你先看看眼前的路。'

async function viewer(api: FastifyInstance) {
  const session = await api.inject({ method: 'POST', url: '/api/v1/auth/guest', headers: { origin } })
  expect(session.statusCode).toBe(201)
  const cookie = String(session.headers['set-cookie']).split(';')[0]!
  const post = (path: string, payload: object, key: string = randomUUID()) => api.inject({
    method: 'POST', url: '/api/v1' + path, payload, headers: { origin, cookie, 'idempotency-key': key },
  })
  return {
    post,
    async reading(direct = false) {
      const start = await post('/sessions', { spread: { id: 'three', version: '1' } })
      const { sessionId, selectionIds } = start.json()
      const reveal = await post('/sessions/' + sessionId + '/reveal', { selectionIds: selectionIds.slice(0, 3),
        ...(direct && { mode: 'direct' }) })
      expect(reveal.statusCode).toBe(200)
      return reveal.json<ReadingView>()
    },
    async advance(reading: ReadingView) {
      const turn = await post('/readings/' + reading.id + '/turns', { action: 'finish', turn: reading.turn })
      expect(turn.statusCode).toBe(200)
      return turn.json<{ reading: ReadingView }>().reading
    },
    interpret(reading: ReadingView, purpose: 'group' | 'final', key?: string) {
      return post('/interpretations', { purpose, readingId: reading.id, expectedVersion: reading.version, turn: reading.turn }, key)
    },
  }
}

const dbTest = it.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')

dbTest.each(['settled', 'unknown', 'timeout'])('production handles a superseded short with %s invoice without resubmitting it',
  outcome => withTestDatabase(async database => {
    await migrate(database)
    const transaction = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(database, work)
    const sessions = { commandKey: Buffer.alloc(32, 7), keyVersion: 'test', keys: { test: Buffer.alloc(32, 8) } }
    const model = productionModel(env)!
    const grants = createGrantService(transaction, sessions.commandKey)
    const admin = makeActor(randomUUID(), 'account')
    await transaction(async tx => {
      await tx.execute("INSERT INTO actors VALUES (?, 'account')", [admin.id])
      await tx.execute('INSERT INTO grant_admins VALUES (?)', [admin.id])
      await tx.execute(`UPDATE model_cost_policy SET enabled = TRUE, budget = 2000000,
        base_quote = 261440, follow_up_quote = 261440, actor_limit = 5, batch_limit = 30,
        source_limit = 12, site_limit = 40, in_flight_limit = 4`)
    })
    const api = buildApi({ catalog, sessions, identity: { origin, transaction }, delivery: { releases },
      grantCodeKey: sessions.commandKey, shortSettlementWaitMs: outcome === 'timeout' ? 20 : 3_000 })
    let releaseShort!: () => void
    const shortReady = new Promise<void>(resolve => { releaseShort = resolve })
    let startShort!: () => void
    const shortStarted = new Promise<void>(resolve => { startShort = resolve })
    const body = (init?: RequestInit) => JSON.parse(JSON.parse(String(init?.body)).messages[1].content)
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const prompt = body(init)
      if (prompt.stage === 'group') {
        startShort()
        await shortReady
      }
      const refs = prompt.data.cards.map((_card: unknown, i: number) => 'c' + i + '.q0')
      return fixtureStream(JSON.stringify({ stage: prompt.stage, parts: [{ text: sentence, refs, sources: [] }] }),
        prompt.stage !== 'group' || outcome !== 'unknown')
    })
    vi.stubGlobal('fetch', fetch)
    const worker = createInterpretationWorker({ catalog, sessions, transaction, readingContent: releases.resolveContent },
      productionProvider(model, transaction, releases, new AbortController().signal))
    const accepted = async (actor: Awaited<ReturnType<typeof viewer>>) => {
      const code = await grants.issueCode({ expiresAt: new Date(Date.now() + 60_000), limit: 2, followUpLimit: 0 }, admin)
      expect((await actor.post('/grants/redeem', { code: code.code })).statusCode).toBe(200)
    }
    const oldAttempt = async (jobId: string) => transaction(async tx => {
      const [[row]] = await tx.execute<RowDataPacket[]>(`
        SELECT a.status, a.actual, j.disposed FROM model_cost_attempts a
        JOIN interpretation_jobs j ON j.attempt_id = a.id WHERE j.id = ?
      `, [jobId])
      return row
    })
    let working: Promise<boolean> | undefined
    try {
      const reader = await viewer(api)
      const another = await viewer(api)
      await accepted(reader)
      await accepted(another)
      const opening = await reader.reading()
      const acceptedShort = await reader.interpret(opening, 'group')
      expect(acceptedShort.statusCode).toBe(202)
      const { jobId } = acceptedShort.json<{ jobId: string }>()
      working = worker.runOnce('offline-production')
      await Promise.race([shortStarted, working.then(() => { throw new Error('The legitimate short never reached the fake transport') })])
      const completed = await reader.advance(opening)
      expect(await oldAttempt(jobId)).toMatchObject({ status: 'dispatched', disposed: 1, actual: null })
      const key = randomUUID()
      let settled = false
      const final = reader.interpret(completed, 'final', key).finally(() => { settled = true })
      const direct = await another.reading(true)
      expect((await another.interpret(direct, 'final')).statusCode).toBe(202)
      if (outcome === 'timeout') {
        expect((await final).statusCode).toBe(429)
        expect(await oldAttempt(jobId)).toMatchObject({ status: 'dispatched', actual: null })
        expect(fetch).toHaveBeenCalledTimes(1)
      } else {
        expect(settled).toBe(false)
      }

      releaseShort()
      await working
      const replay = reader.interpret(completed, 'final', key)
      if (outcome === 'unknown') {
        expect((await final).statusCode).toBe(429)
        expect((await replay).statusCode).toBe(429)
        expect(await oldAttempt(jobId)).toMatchObject({ status: 'unknown', actual: null })
      } else {
        const responses = await Promise.all(outcome === 'timeout' ? [replay] : [final, replay])
        expect(responses.map(response => response.statusCode)).toEqual(responses.map(() => 202))
        expect(new Set(responses.map(response => response.json().jobId)).size).toBe(1)
        expect(await oldAttempt(jobId)).toMatchObject({ status: 'failed', actual: '90' })
      }
      const finalRows = await transaction(async tx => (await tx.execute<RowDataPacket[]>(
        "SELECT id FROM interpretation_jobs WHERE resource_id = ? AND purpose = 'final'", [completed.id]))[0])
      expect(finalRows).toHaveLength(outcome === 'unknown' ? 0 : 1)
      await worker.runOnce('offline-production')
      if (outcome !== 'unknown') await worker.runOnce('offline-production')
      expect(fetch.mock.calls.map(([, init]) => body(init).stage)).toEqual(outcome === 'unknown'
        ? ['group', 'final'] : ['group', 'final', 'final'])
    } finally {
      releaseShort()
      await working?.catch(() => undefined)
      await api.close()
      vi.unstubAllGlobals()
    }
  }), 10_000)

it('stops waiting on a disconnected client even if its status query never returns', async () => {
  let reads = 0
  const run = <T>() => {
    reads++
    return new Promise<T>(() => {})
  }
  const client = new AbortController()
  const waiting = waitForShortSettlement(run, { actorId: 'actor', readingId: 'reading', version: 2 }, client.signal)
  client.abort()
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
  expect(reads).toBe(1)
})
