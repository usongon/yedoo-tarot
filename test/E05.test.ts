/** 核对分组边界的派发时机及用户更正对后续上下文的影响。 */

import { describe, expect, it } from 'vitest'
import { intentFor } from '../server/ai/turns.js'
import { route } from '../server/ai/routing.js'
import type { ReadingView } from '../contracts/models.js'

describe('reading cadence', () => {
  for (const [id, count, ends] of [
    ['three', 3, [1, 2, 3]], ['choice', 5, [1, 3, 5]], ['cross', 10, [2, 6, 10]]
  ] as const) {
    it(id, () => {
      const calls = []
      for (let shown = 1; shown <= count; shown++) {
        const view = { shown: shown - 1, spread: { id } } as ReadingView
        if (intentFor(view, { action: 'next', turn: 't' }) !== 'none') calls.push(shown)
        expect(intentFor(view, { action: 'finish', turn: 't' })).toBe('synthesis')
      }
      expect(calls).toEqual(ends)
    })
  }
  it('requires an explicit model policy', () => {
    const off = { provider: 'deepseek', comparison: 'off' } as const
    expect(route('short', off)).toMatchObject({ tier: 'quick', profile: 'off' })
    expect(route('synthesis', off)).toMatchObject({ tier: 'quality', profile: 'off' })
    expect(intentFor({ shown: 1, spread: { id: 'cross' } } as ReadingView, { action: 'stay', turn: 't', answer: '  ' })).toBe('none')
    expect(route('none', { provider: 'deepseek', comparison: 'higher' })).toBeNull()
    expect(route('synthesis', { provider: 'deepseek', comparison: 'higher' })).toMatchObject({ profile: 'higher', effective: 'high' })
  })
})

import { randomUUID } from 'node:crypto'
import { transactionOn, type Tx } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { createJobQueue } from '../server/jobs/queue.js'
import { createGrantService, lockEligibleGrant } from '../server/access/grants.js'
import { createJobResources } from '../server/jobs/recovery.js'
import { createCatalog, spread } from '../contracts/catalog.js'
import { cardIdentities } from '../deck/schema.js'
import { createSessionService } from '../server/table/session.js'
import { createReadingService } from '../server/table/reveal.js'
import { createHistoryService } from '../server/history/receipt.js'
import { createChartRecords } from '../server/chart/records.js'
import { createRunner } from '../server/ai/runner.js'
import { createRoutedRunner } from '../server/ai/routing.js'
import { runWorkerOnce } from '../apps/worker.js'
import { makeActor } from '../server/identity/session.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'
import type { JobInput } from '../contracts/models.js'

it.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('dispatches exactly at group ends and carries typed corrections into later turns', () => withTestDatabase(async config => {
  await migrate(config)
  const run = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(config, work)
  const actor = makeActor(randomUUID(), 'account')
  await run(async tx => {
    await tx.execute("INSERT INTO actors VALUES (?, 'account')", [actor.id])
    await tx.execute('INSERT INTO grant_admins VALUES (?)', [actor.id])
    await tx.execute('UPDATE model_cost_policy SET enabled=1, budget=10000, base_quote=10, follow_up_quote=10, actor_limit=100, batch_limit=100, source_limit=100, site_limit=100, in_flight_limit=100')
  })
  const deps = { commandKey: Buffer.alloc(32, 7), keyVersion: 'test', keys: { test: Buffer.alloc(32, 8) }, now: Date.now }
  const grants = createGrantService(run, deps.commandKey)
  const grant = await grants.issueCode({ expiresAt: new Date(Date.now() + 600000), limit: 10, followUpLimit: 8 }, actor)
  await grants.redeem(actor, grant.code, randomUUID())
  const catalog = createCatalog({ deckVersion: 'test', meaningVersion: 'test', imageManifestVersion: 'test' })
  const content = () => cardIdentities.map(card => ({ ...card, cues: [{ id: 'cue', text: card.id }] }))
  const sessions = createSessionService(catalog, deps)
  const readings = createReadingService(catalog, sessions, deps, content)
  const history = createHistoryService(catalog, sessions, readings, content, deps)
  const queue = createJobQueue(run, deps.commandKey, createJobResources(deps, history, readings, createChartRecords(deps)))
  const rates = { version: 'test', scale: 1n, tiers: [{ maxInput: 100, input: 1n, output: 1n }] }
  const calls: string[] = []
  const runner = createRoutedRunner({ provider: 'deepseek', comparison: 'low' }, selection => createRunner({
    model: 'fixture-' + selection.profile,
    async *stream(input) {
      calls.push(input.payload)
      const refs = [...input.evidence.keys()]
      const text = calls.length === 1 ? '也许想办展。' : '从画面接着读。'
      yield { content: JSON.stringify({ stage: input.stage, parts: [{ text, refs, sources: [] }] }) }
      yield { usage: { input: 1, output: 1 } }
    }
  }, rates, () => new Date()))
  for (const [id, direct] of [['three', false], ['three', true], ['choice', false], ['cross', false]] as const) {
    const start = await run(tx => sessions.createSession(tx, actor, {
      spread: { id, version: '1' }, ...(id === 'choice' && { labels: ['一', '二'] })
    }, randomUUID()))
    if (!('selectionIds' in start)) throw Error('expected new session')
    let view = await run(tx => readings.reveal(tx, actor, { sessionId: start.sessionId, key: randomUUID(),
      selectionIds: start.selectionIds.slice(0, spread(id).positions.length) }))
    let previous: string | undefined
    const ends: number[] = []
    const fetchView = async () => (await run(tx => readings.getReading(tx, actor, view.id))).reading
    const dispatch = async (purpose: 'group' | 'final') => {
      const input: JobInput = { purpose, turn: view.turn, expectedVersion: view.version, readingId: view.id }
      const job = await run(tx => queue.enqueue(tx, actor, input, randomUUID(), '0'.repeat(64)))
      await runWorkerOnce('test', queue.worker, runner)
      expect((await run(tx => queue.get(tx, actor, job.jobId))).status).toBe('complete')
      previous = job.jobId
      ends.push(view.shown)
      view = await fetchView()
    }
    if (id === 'cross') {
      const ask: JobInput = { purpose: 'follow_up', readingId: view.id, expectedVersion: view.version, turn: view.turn, answer: '先看横放吗？' }
      const job = await run(tx => queue.enqueue(tx, actor, ask, randomUUID(), '0'.repeat(64)))
      await runWorkerOnce('test', queue.worker, runner)
      expect((await run(tx => queue.get(tx, actor, job.jobId))).status).toBe('complete')
      view = await fetchView()
      await expect(run(tx => queue.enqueue(tx, actor, { ...ask, expectedVersion: view.version }, randomUUID(), '0'.repeat(64)))).rejects.toThrow()
    }
    if (!direct && spread(id).groupEnds.includes(1)) await dispatch('group')
    while (view.shown < spread(id).positions.length) {
      const action = direct ? 'finish' : 'next'
      const intent = intentFor(view, { action, turn: view.turn })
      const correction = id === 'three' && previous && view.shown === 1 ? { corrects: previous, answer: '只是换了场地。' } : {}
      const moved = await run(tx => readings.advance(tx, actor, { action, readingId: view.id, expectedTurn: view.turn,
        key: randomUUID(), ...correction }))
      view = moved.reading
      if (intent !== 'none') await dispatch(intent === 'synthesis' ? 'final' : 'group')
    }
    expect(ends).toEqual(direct ? [3] : spread(id).groupEnds)
    if (direct && previous) {
      const corrects = previous
      const answer = '我说的是尺寸。'
      const ask = (v: ReadingView, wording: string, explicit: boolean, key = randomUUID()) => run(tx => queue.enqueue(tx, actor, {
        purpose: 'follow_up', expectedVersion: v.version, readingId: v.id, turn: v.turn, parentJobId: corrects,
        answer: wording, ...(explicit && { corrects })
      }, key, '0'.repeat(64)))
      await expect(ask(view, answer, true)).rejects.toThrow()
      await expect(ask(view, '   ', false)).rejects.toThrow()
      const saved = await run(tx => readings.advance(tx, actor, {
        action: 'stay', answer, corrects, expectedTurn: view.turn, readingId: view.id, key: randomUUID()
      }))
      expect(saved.interpretation).toBe('not_requested')
      expect(saved.reading.cards).toEqual(view.cards)
      const reopened = await run(tx => readings.getReading(tx, actor, view.id))
      expect(reopened.answers.at(-1)).toMatchObject({ answer, shown: 3, corrects: previous })
      await expect(ask(saved.reading, '另一句话', true)).rejects.toThrow()
      const key = randomUUID()
      const job = await ask(saved.reading, answer, false, key)
      expect((await ask(saved.reading, answer, false, key)).jobId).toBe(job.jobId)
      await runWorkerOnce('test', queue.worker, {
        send: async () => ({ status: 'failed', actual: 1n }), lookup: async () => ({ status: 'unknown' })
      })
      expect((await run(tx => readings.getReading(tx, actor, view.id))).answers.at(-1)).toMatchObject({ answer, corrects })
      const retried = await run(tx => queue.retry(tx, actor, job.jobId, randomUUID(), '0'.repeat(64)))
      expect(retried.attempt).toBe(2)
      await runWorkerOnce('test', queue.worker, runner)
      const official = await run(tx => readings.getReading(tx, actor, view.id))
      expect(official.interpretations?.at(-1)?.followUp).toMatchObject({ savedAnswerRevision: saved.reading.version, corrects })
      await ask(official.reading, '还想看看', false)
      await runWorkerOnce('test', queue.worker, runner)
      expect(calls.at(-1)!.split(answer)).toHaveLength(2)
      expect(calls.at(-1)).toContain('user_correction')
    }
  }
  expect(calls).toHaveLength(13)
  for (const prompt of calls.slice(1, 3)) {
    expect(prompt).toContain('user_correction')
    expect(prompt).toContain('只是换了场地。')
    expect(prompt).not.toContain('想办展')
  }
  const start = await run(tx => sessions.createSession(tx, actor, { spread: { id: 'three', version: '1' } }, randomUUID()))
  if (!('selectionIds' in start)) throw Error('expected selection')
  const opening = await run(tx => readings.reveal(tx, actor, { sessionId: start.sessionId, key: randomUUID(), selectionIds: start.selectionIds.slice(0, 3) }))
  const enqueue = (v: ReadingView, purpose: 'group' | 'final') => run(tx => queue.enqueue(tx, actor, {
    purpose, readingId: v.id, turn: v.turn, expectedVersion: v.version
  }, randomUUID(), '0'.repeat(64)))
  const failed = await enqueue(opening, 'group')
  await runWorkerOnce('failure', queue.worker, {
    send: async () => ({ status: 'failed', actual: 1n }), lookup: async () => ({ status: 'unknown' })
  })
  expect((await run(tx => queue.get(tx, actor, failed.jobId))).status).toBe('failed')
  const silent = { action: 'next' as const, readingId: opening.id, expectedTurn: opening.turn, key: randomUUID() }
  const second = await run(tx => readings.advance(tx, actor, { ...silent, answer: '  ', replyTo: opening.turn }))
  expect(second.answer).toBeNull()
  expect(await run(tx => readings.advance(tx, actor, silent))).toEqual(second)
  await enqueue(second.reading, 'group')
  const lease = (await queue.worker.claim('late'))!
  const pending = (await queue.worker.prepare(lease))!
  expect(pending.kind).toBe('send')
  const full = await run(tx => readings.advance(tx, actor, { action: 'finish', readingId: opening.id,
    expectedTurn: second.reading.turn, key: randomUUID() }))
  await expect(queue.worker.publish(lease, { text: '过期。' })).rejects.toThrow()
  await queue.worker.finish(lease, pending.attemptId, { status: 'succeeded', actual: 1n,
    result: { text: '过期。', generatedAt: '2026-12-17', modelVersion: 'fixture', promptVersion: 'test' } })
  const finalJob = await enqueue(full.reading, 'final')
  await runWorkerOnce('finish', queue.worker, runner)
  expect((await run(tx => queue.get(tx, actor, finalJob.jobId))).status).toBe('complete')
  const restored = await run(tx => readings.getReading(tx, actor, opening.id))
  expect(restored.answers).toEqual([])
  expect(restored.interpretations?.map(item => item.id)).toEqual([finalJob.jobId])

}))

import { makePrompt } from '../server/ai/context.js'
import { reading as fixture } from './provider.js'
import type { ReadingInterpretation } from '../contracts/models.js'

describe('visible conversation samples', () => {
  const samples = [
    ['R01', 1, 'group', '', ''],
    ['R02', 1, 'follow_up', '试试手艺', ''],
    ['R03', 1, 'follow_up', '知道规则也有点忐忑', ''],
    ['R04', 2, 'group', '', ''],
    ['R05', 2, 'group', '越写越多了', ''],
    ['R06', 2, 'follow_up', '其实我换了住处', 'correction'],
    ['R07', 3, 'final', '其实我换了住处', 'correction'],
    ['R08', 3, 'final', '越写越多了', ''],
    ['R09', 3, 'final', '', ''],
    ['R10', 3, 'follow_up', '那是你的解释', 'correction'],
    ['R11', 3, 'follow_up', '说说顾虑', ''],
    ['R12', 3, 'follow_up', '小作品完成了', 'later'],
  ] as const
  it.each(samples)('%s projects only sent words and visible positions', (_name, shown, purpose, text, tag) => {
    if (fixture.kind !== 'reading') throw Error('expected tarot fixture')
    const guess: ReadingInterpretation = { id: 'guess-id', turn: 'old-turn', purpose: 'group', shown: 1, contextRestricted: false,
      completed: { text: '猜测着急展出。', generatedAt: '2026-09-17', modelVersion: 'fixture', promptVersion: 'test' } }
    const firstCard = fixture.reading.cards[0]!
    const cards = ['门', '桌', '树'].slice(0, shown).map((name, i) => ({ ...firstCard, name, positionId: 'position-' + i }))
    const allowed = { quotes: [], memories: [] }
    const isFollow = purpose === 'follow_up'
    const prompt = makePrompt({ ...fixture, kind: 'reading', purpose, allowed, reading: { ...fixture.reading, cards, shown },
      prior: tag ? [guess] : [], answers: !isFollow && text ? [{ turn: 'answer-turn', answer: text, ...(tag === 'correction' && { corrects: guess.id }) }] : [],
      ...(isFollow && { answer: text }), ...(tag === 'correction' && isFollow && { corrects: guess.id }),
      ...(tag === 'later' && { followUpDay: '2026-12-17' })
    }, allowed)
    const data = JSON.parse(prompt.payload).data
    expect(data.cards.map((c: { name: string }) => c.name)).toEqual(cards.map(c => c.name))
    expect(data.answers.map((a: { text: string }) => a.text)).toEqual(!isFollow && text ? [text] : [])
    expect(data.answer).toEqual(isFollow ? text : undefined)
    expect(prompt.payload).not.toContain('guess-id')
    if (tag === 'correction') {
      expect(prompt.payload).toContain('user_correction')
      expect(prompt.payload).not.toContain(guess.completed.text)
    }
    if (tag === 'later') expect(data.followUpDay).toBe('2026-12-17')
    if (!text) expect(data.prior).toEqual([])
  })
})

it.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')(
  'drops failed chart sections on reconnect and debits only the successful follow-up retry', () => withTestDatabase(async config => {
    await migrate(config)
    const run = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(config, work)
    const actor = makeActor(randomUUID(), 'account')
    await run(async tx => {
      await tx.execute("INSERT INTO actors VALUES (?, 'account')", [actor.id])
      await tx.execute('INSERT INTO grant_admins VALUES (?)', [actor.id])
      await tx.execute('UPDATE model_cost_policy SET enabled=1, budget=10000, base_quote=10, follow_up_quote=10, actor_limit=100, batch_limit=100, source_limit=100, site_limit=100, in_flight_limit=100')
    })
    const deps = { commandKey: Buffer.alloc(32, 7), keyVersion: 'test', keys: { test: Buffer.alloc(32, 8) }, now: Date.now }
    const grants = createGrantService(run, deps.commandKey)
    const grant = await grants.issueCode({ expiresAt: new Date(Date.now() + 600000), limit: 1, followUpLimit: 2 }, actor)
    await grants.redeem(actor, grant.code, randomUUID())
    const quota = () => run(tx => lockEligibleGrant(tx, actor))
    const catalog = createCatalog({ deckVersion: 'test', meaningVersion: 'test', imageManifestVersion: 'test' })
    const content = () => cardIdentities.map(card => ({ ...card, cues: [{ id: 'cue', text: card.id }] }))
    const sessions = createSessionService(catalog, deps)
    const readings = createReadingService(catalog, sessions, deps, content)
    const history = createHistoryService(catalog, sessions, readings, content, deps)
    const charts = createChartRecords(deps)
    const queue = createJobQueue(run, deps.commandKey, createJobResources(deps, history, readings, charts))
    const chart = await run(tx => charts.createChart(tx, actor, {
      calendar: 'gregorian', year: 1997, month: 4, day: 2, time: { precision: 'unknown' },
    }, randomUUID()))
    const readChart = () => run(tx => charts.readChart(tx, actor, chart.chartId))
    const enqueue = (input: JobInput) => run(tx => queue.enqueue(tx, actor, input, randomUUID(), '0'.repeat(64)))
    const events = async (jobId: string, cursor?: string) => {
      const received = []
      for await (const event of queue.events(actor, jobId, cursor)) received.push(event)
      return received
    }
    const first = '【命盘】先观察你如何调整做事节奏。'
    const partial = '可以先问清交付时间。'
    const final = '把各自的时间安排写下来。'
    let failedCursor: string | undefined
    let followJobId = ''
    let fail = true
    const runner = createRunner({
      model: 'offline',
      async *stream(input) {
        const refs = [...input.evidence.keys()]
        const section = (text: string, refs: string[]) => JSON.stringify({ text, refs, sources: [] })
        if (input.stage === 'initial') {
          yield { content: '{"stage":"initial","parts":[' + section(first, refs) + ']}' }
        } else {
          yield { content: '{"stage":"follow_up","parts":[' + section(fail ? partial : final, refs.slice(0, 1)) }
          if (fail) {
            for await (const event of queue.events(actor, followJobId, undefined, AbortSignal.timeout(1000))) {
              if (event.type !== 'section') continue
              if (event.text === partial) failedCursor = event.attempt + ':' + event.sequence
              break
            }
            yield { content: ',' + section('引用无效。', []) }
          }
          yield { content: ']}' }
        }
        yield { usage: { input: 1, output: 252 } }
      },
    }, { version: 'offline', scale: 1n, tiers: [{ maxInput: 1, input: 1n, output: 0n }] }, () => new Date())

    const initial = await enqueue({ chartId: chart.chartId, expectedVersion: chart.version, purpose: 'initial' })
    await runWorkerOnce('initial', queue.worker, runner)
    const before = await readChart()
    expect(before.initial).toMatchObject({ text: first })
    expect(await quota()).toMatchObject({ remaining: 0, followUpRemaining: 2 })
    const question = '怎么协调时间？'
    const follow = await enqueue({ chartId: chart.chartId, expectedVersion: before.version, purpose: 'follow_up',
      parentJobId: initial.jobId, answer: question })
    followJobId = follow.jobId
    await runWorkerOnce('failed', queue.worker, runner)
    expect(failedCursor).toMatch(/^1:\d+$/)
    expect(await quota()).toMatchObject({ remaining: 0, followUpRemaining: 2 })
    expect(await readChart()).toEqual(before)
    const resumedFailure = await events(followJobId, failedCursor)
    expect(resumedFailure).toEqual([expect.objectContaining({ type: 'status', status: 'failed', attempt: 1 })])
    expect(resumedFailure[0]!.sequence).toBeGreaterThan(Number(failedCursor!.split(':')[1]))
    expect((await events(followJobId)).filter(event => event.type === 'section')).toEqual([])

    fail = false
    const retried = await run(tx => queue.retry(tx, actor, followJobId, randomUUID(), '0'.repeat(64)))
    expect(retried).toMatchObject({ jobId: followJobId, attempt: 2 })
    await runWorkerOnce('retry', queue.worker, runner)
    const replay = await events(followJobId, failedCursor)
    expect(replay.every(event => event.attempt === 2)).toBe(true)
    expect(replay.filter(event => event.type === 'section')).toEqual([expect.objectContaining({ text: final })])
    expect(replay.at(-1)).toMatchObject({ type: 'complete', result: { text: final } })
    expect(await quota()).toMatchObject({ remaining: 0, followUpRemaining: 1 })
    const after = await readChart()
    expect(after.initial).toEqual(before.initial)
    expect(after.followUps).toEqual([expect.objectContaining({ text: final, sourceJobId: followJobId })])
    expect((await events(initial.jobId)).at(-1)).toMatchObject({ type: 'complete', result: { text: first } })
  }))
