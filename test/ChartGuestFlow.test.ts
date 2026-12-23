/** 验证未保存的游客命盘可流式生成初读，随后基于该结果追问。 */

import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { buildApi } from '../apps/api.js'
import { createInterpretationWorker } from '../apps/worker.js'
import { createCatalog } from '../contracts/catalog.js'
import type { ChartReceipt } from '../contracts/history.js'
import type { ChartView, JobEvent, JobInput } from '../contracts/models.js'
import { transactionOn, type Tx } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { createGrantService } from '../server/access/grants.js'
import { createRunner } from '../server/ai/runner.js'
import { makeActor } from '../server/identity/session.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

it.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')(
  'streams an initial reading with focused references and a follow-up for an unsaved guest chart',
  () => withTestDatabase(async config => {
    await migrate(config)
    const transaction = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(config, work)
    const admin = makeActor(randomUUID(), 'account')
    await transaction(async tx => {
      await tx.execute("INSERT INTO actors VALUES (?, 'account')", [admin.id])
      await tx.execute('INSERT INTO grant_admins VALUES (?)', [admin.id])
      await tx.execute('UPDATE model_cost_policy SET enabled=1, budget=10000, base_quote=10, follow_up_quote=10, actor_limit=100, batch_limit=100, source_limit=100, site_limit=100, in_flight_limit=100')
    })
    const sessions = { commandKey: Buffer.alloc(32, 7), keyVersion: 'test', keys: { test: Buffer.alloc(32, 8) } }
    const grant = await createGrantService(transaction, sessions.commandKey).issueCode({
      limit: 1, followUpLimit: 1, expiresAt: new Date(Date.now() + 600000),
    }, admin)
    const catalog = createCatalog({ deckVersion: 'test', meaningVersion: 'test', imageManifestVersion: 'test' })
    const readingContent = () => undefined
    const origin = 'http://127.0.0.1:5173'
    const api = buildApi({ catalog, identity: { transaction, origin, localLoopback: true }, sessions, readingContent, grantCodeKey: sessions.commandKey })
    const initial = [
      { text: '【命盘】日柱提供了理解自己行事节奏的线索。', refs: ['r0.day'], sources: [] },
      { text: '【回望】可回顾上一运里何时开始主动安排工作。', refs: ['r0.luckCycles'], sources: [] },
      { text: '【当下】当前大运适合先把协作中的职责说清。', refs: ['r0.luckCycles'], sources: [] },
      { text: '【往后】下一运可留意责任增加后怎样分配精力。', refs: ['r0.luckCycles'], sources: [] },
    ]
    const answer = '可先观察自己何时主动协调，再比较日柱与月柱给出的线索。'
    const stages: string[] = []
    const invalid: unknown[] = []
    const provider = createRunner({
      model: 'fixture',
      async *stream(input) {
        stages.push(input.stage)
        const parts = input.stage === 'initial' ? initial : [{ text: answer, refs: ['r0.day', 'r0.month'], sources: [] }]
        yield { content: '{"stage":' + JSON.stringify(input.stage) + ',"parts":[' }
        for (const [index, part] of parts.entries()) {
          yield { content: (index ? ',' : '') + JSON.stringify(part) }
        }
        yield { content: ']}' }
        yield { usage: { input: 1, output: 1 } }
      },
    }, { version: 'test', scale: 1n, tiers: [{ maxInput: 10, input: 1n, output: 1n }] },
    () => new Date(), undefined, issue => invalid.push(issue))
    const worker = createInterpretationWorker({ transaction, catalog, sessions, readingContent }, provider)
    try {
      const login = await api.inject({ method: 'POST', url: '/api/v1/auth/guest', headers: { origin } })
      expect(login.statusCode).toBe(201)
      const cookie = String(login.headers['set-cookie']).split(';')[0]!
      const get = (path: string) => api.inject({ url: '/api/v1' + path, headers: { origin, cookie } })
      const post = (path: string, payload: object) => api.inject({
        method: 'POST', url: '/api/v1' + path, payload, headers: { origin, cookie, 'idempotency-key': randomUUID() },
      })
      const quota = async () => {
        const result = await get('/grants/balance')
        expect(result.statusCode).toBe(200)
        return result.json()
      }
      async function read(input: JobInput, sections: string[]) {
        const queued = await post('/interpretations', input)
        expect(queued.statusCode, queued.body).toBe(202)
        const { jobId } = queued.json<{ jobId: string }>()
        expect(await worker.runOnce('guest-test')).toBe(true)
        expect(invalid).toEqual([])
        const stream = await get('/jobs/' + jobId + '/events')
        expect(stream.statusCode).toBe(200)
        expect(stream.headers['content-type']).toMatch(/^text\/event-stream/)
        const events = stream.body.split('\n').filter(line => line.startsWith('data: '))
          .map(line => JSON.parse(line.slice(6)) as JobEvent)
        expect(events.flatMap(event => event.type === 'section' ? [event.text] : [])).toEqual(sections)
        expect(events.at(-1)).toMatchObject({ type: 'complete', result: { text: sections.join('\n\n') } })
        return jobId
      }

      expect((await post('/grants/redeem', { code: grant.code })).statusCode).toBe(200)
      expect(await quota()).toEqual({ remaining: 1, followUpRemaining: 1 })
      const draft = await post('/charts', {
        calendar: 'gregorian', year: 1997, month: 4, day: 2, sex: 'male', time: { precision: 'minute', hour: 12, minute: 30 },
      })
      expect(draft.statusCode, draft.body).toBe(201)
      const source = draft.json<ChartView>()
      expect(source.results).toHaveLength(1)
      const receiptResponse = await get('/history/' + source.chartId + '/receipt')
      expect(receiptResponse.statusCode).toBe(200)
      const resumed = await post('/charts/' + source.chartId + '/resume', receiptResponse.json<ChartReceipt>())
      expect(resumed.statusCode, resumed.body).toBe(200)
      const { chart } = resumed.json<{ chart: ChartView }>()
      expect(chart.chartId).not.toBe(source.chartId)
      const chartPath = '/charts/' + chart.chartId
      const sections = initial.map(part => part.text)
      const firstJob = await read({ chartId: chart.chartId, expectedVersion: chart.version, purpose: 'initial' }, sections)
      const withInitial = (await get(chartPath)).json<ChartView>()
      expect(withInitial.initial).toMatchObject({ sourceJobId: firstJob, text: sections.join('\n\n') })
      expect(await quota()).toEqual({ remaining: 0, followUpRemaining: 1 })

      const question = '日柱和月柱各能提供什么线索？'
      const followJob = await read({
        chartId: chart.chartId, expectedVersion: withInitial.version, purpose: 'follow_up', parentJobId: firstJob, answer: question,
      }, [answer])
      expect((await get(chartPath)).json<ChartView>().followUps).toMatchObject([
        { sourceJobId: followJob, text: answer, followUp: { question, parentJobId: firstJob } },
      ])
      expect(await quota()).toEqual({ remaining: 0, followUpRemaining: 0 })
      expect(stages).toEqual(['initial', 'follow_up'])
    } finally {
      await api.close()
    }
  }), 15000,
)
