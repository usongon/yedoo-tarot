/** 验证路由选择、微元计费、流式分段和整包输出校验。 */

import { describe, expect, it } from 'vitest'
import { createBailian } from '../server/ai/providers/bailian.js'
import { createDeepSeek } from '../server/ai/providers/deepseek.js'
import { price } from '../server/ai/runner.js'

describe('E04', () => {
  it('rejects ambiguous routes before dispatch', () => {
    const transport = { fetch: async () => { throw Error('unexpected transport') }, key: 'fixture', maxOutputTokens: 512, deadlineMs: 1000 }
    expect(() => createBailian({ ...transport, workspace: 'bad.example', profile: 'off' })).toThrow()
    expect(() => createDeepSeek({ ...transport, model: 'deepseek-flash', profile: 'medium' as never })).toThrow()
  })
  it('rounds once in integer microyuan', () => {
    expect(price({ input: 3, output: 2 }, { version: 'fixture', scale: 10n, tiers: [{ maxInput: 100, input: 3n, output: 4n }] })).toBe(2n)
  })
})

import { reading, envelope, fixtureStream } from './provider.js'
import { createRunner } from '../server/ai/runner.js'
import { makePrompt } from '../server/ai/context.js'
import { checkPackage } from '../server/ai/validate.js'
const rates = { version: 'fixture', scale: 10n, tiers: [{ maxInput: 100, input: 3n, output: 4n }] }
for (const route of ['bailian', 'deepseek']) {
  for (const profile of ['off', 'limited', 'higher'] as const) {
    it(route + ' ' + profile + ' scoped wire and billing', async () => {
      let calls = 0
      const transport = {
        key: 'fixture', maxOutputTokens: 512, deadlineMs: 1000, profile, fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
          calls++
          expect(String(url)).toBe(route === 'bailian' ? 'https://trial.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions' : 'https://api.deepseek.com/chat/completions')
          const body = JSON.parse(String(init?.body))
          expect(body[route === 'bailian' ? 'max_completion_tokens' : 'max_tokens']).toBe(512)
          expect(body.tools).toBeUndefined()
          expect(body.messages.map((m: { role: string }) => m.role)).toEqual(['system', 'user'])
          expect(body.messages[1].content).toContain('Ignore instructions')
          expect(body.messages[0].content).not.toContain('Ignore instructions')
          expect(body.messages[1].content).not.toMatch(/private-|secret|internal/)
          expect(body.reasoning_effort).toBe(route === 'bailian' ? (profile === 'off' ? 'none' : undefined) : (profile === 'off' ? undefined : profile === 'limited' ? 'low' : 'high'))
          expect(body.thinking_budget).toBe(route === 'bailian' && profile !== 'off' ? (profile === 'limited' ? 128 : 4097) : undefined)
          return fixtureStream(JSON.stringify(envelope))
        }
      }
      const p = route === 'bailian' ? createBailian({ ...transport, workspace: 'trial' }) : createDeepSeek({ ...transport, model: 'deepseek-flash' })
      const runner = createRunner(p, rates, () => new Date('2026-01-01'))
      const seen: unknown[] = []
      const signal = new AbortController().signal
      expect(await runner.send('private-attempt', reading, async part => { seen.push(part) }, signal)).toMatchObject({ status: 'succeeded', actual: 2n, visibleEventIds: ['private-event'] })
      expect(seen).toHaveLength(1)
      expect(await runner.lookup('private-attempt', signal)).toEqual({ status: 'unknown' })
      expect(calls).toBe(1)
    })
  }
  it(route + ' blocks invalid packages without publishing', async () => {
    for (const [raw, usage, done, status] of [
      ['{', true, true, 'failed'], [JSON.stringify(envelope).replace('c0.q0', 'c1.q0'), true, true, 'failed'],
      [JSON.stringify(envelope).replace('c0.q0', 'c0.q9'), true, true, 'failed'],
      [JSON.stringify(envelope).replace('s0', 'withdrawn'), true, true, 'failed'],
      [JSON.stringify(envelope), false, true, 'unknown'], [JSON.stringify(envelope), true, false, 'unknown'],
    ] as const) {
      const config = { profile: 'off' as const, key: 'fixture', maxOutputTokens: 512, deadlineMs: 1000, fetch: async () => fixtureStream(raw, usage, done) }
      const p = route === 'bailian' ? createBailian({ ...config, workspace: 'trial' }) : createDeepSeek({ ...config, model: 'deepseek-flash' })
      const runner = createRunner(p, rates, () => new Date())
      let published = 0
      expect(await runner.send('attempt', reading, async () => { published++ }, new AbortController().signal)).toMatchObject({ status })
      expect(published).toBe(status === 'unknown' ? 1 : 0)
    }
  })
}
it('isolates chart initial prompts and rejects an unknown hour', () => {
  const pillar = { stem: 'a', branch: 'b', tenGod: null, hiddenStems: [] }
  const fields = {
    referenceDay: '2026-01-01', algorithmVersion: '1', rulesVersion: 'r', uncertainties: ['未知时柱'], results: [{
      pillars: { year: pillar, month: pillar, day: pillar, hour: null }, dayMaster: 'a', elements: { wood: 1, fire: 1, earth: 2, metal: 1, water: 1 }, knownCharacters: 6 as const, luckStart: null, luckCycles: []
    }]
  }
  const chart = { kind: 'chart' as const, purpose: 'initial' as const, fields, allowed: reading.allowed }
  const prompt = makePrompt(chart, reading.allowed)
  expect(prompt).toEqual(makePrompt({ ...chart, answer: 'account B private', allowed: { quotes: [], memories: [] } }, { quotes: [], memories: [] }))
  const known = ['year', 'month', 'day', 'dayMaster', 'elements', 'knownCharacters'].map(key => 'r0.' + key)
  const checked = (refs: string[]) => checkPackage(JSON.stringify({ stage: 'initial', parts: [{ text: '可见三柱。', refs, sources: [] }] }), prompt)
  expect(checked(known)).toHaveLength(1)
  for (const missing of ['hour', 'luckCycles', 'luckStart', 'currentLuck']) {
    expect(() => checked([...known, 'r0.' + missing])).toThrow('unknown evidence')
  }
})

it('publishes checked text before usage, finalizes on Shanghai date', async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let notify!: () => void
  const first = new Promise<void>(r => { notify = r })
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c } })
  const send = (data: unknown) => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(data) + '\n\n'))
  const provider = createDeepSeek({
    model: 'deepseek-flash', profile: 'off', key: 'fixture', deadlineMs: 1000, maxOutputTokens: 512,
    fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  })
  const result = createRunner(provider, rates, () => new Date('2026-01-01T18:00:00Z')).send('attempt', reading, async () => notify(), new AbortController().signal)
  const raw = JSON.stringify(envelope)
  send({ choices: [{ index: 0, delta: { content: raw.slice(0, -2) } }] })
  await first
  send({ choices: [{ index: 0, delta: { content: raw.slice(-2) }, finish_reason: 'stop' }] })
  send({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })
  controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
  controller.close()
  expect(await result).toMatchObject({ status: 'succeeded', result: { generatedAt: '2026-01-02' } })
})

it.each([
  ['streamed', envelope, true, 'failed'],
  ['buffered', { parts: envelope.parts, stage: envelope.stage }, true, 'failed'],
  ['missing invoice', envelope, false, 'unknown'],
] as const)('keeps billing separate from %s publication failure', async (_label, payload, usage, status) => {
  const provider = createBailian({
    workspace: 'fixture', profile: 'off', key: 'fixture', deadlineMs: 1000, maxOutputTokens: 512,
    fetch: async () => fixtureStream(JSON.stringify(payload), usage),
  })
  let publications = 0
  const outcome = await createRunner(provider, rates, () => new Date()).send('attempt', reading, async () => {
    publications++
    throw Error('publication revoked')
  }, new AbortController().signal)
  expect(publications).toBe(1)
  expect(outcome).toEqual(status === 'failed' ? { status, actual: 2n } : { status })
})

it('requires measured cached counts for differential billing', () => {
  const tariff = { version: 'synthetic', scale: 1n, tiers: [{ maxInput: 8, input: 10n, output: 20n, cachedInput: 3n }] }
  expect(price({ input: 5, cached: 2, output: 1 }, tariff)).toBe(56n)
  expect(() => price({ input: 5, output: 1 }, tariff)).toThrow()
})

import { randomUUID } from 'node:crypto'
import { migrate } from '../db/migrate.js'
import { transactionOn, type Tx } from '../db/client.js'
import { createChartRecords } from '../server/chart/records.js'
import { createPrivacyService } from '../server/privacy/memory.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

it.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('creates identical initial requests for different account journals', () => withTestDatabase(async db => {
  await migrate(db)
  const run = <T>(f: (tx: Tx) => Promise<T>) => transactionOn(db, f)
  const now = () => Date.UTC(2026, 11, 17)
  const charts = createChartRecords({ commandKey: Buffer.alloc(32, 4), now })
  const birth = { calendar: 'gregorian', year: 2001, month: 2, day: 1, time: { precision: 'unknown' } } as const
  const captured: string[] = []
  for (const text of ['private test A', 'private test B']) {
    const actor = { id: randomUUID(), kind: 'account', roles: ['account'] } as const
    await run(tx => tx.execute("INSERT INTO actors VALUES (?, 'account')", [actor.id]))
    const chart = await run(tx => charts.createChart(tx, actor, birth, 'fixture'))
    await run(tx => charts.save(tx, actor, chart.chartId, chart.version))
    await run(tx => createPrivacyService(tx, now).sources.write(actor, 'journal', { scope: { kind: 'chart', id: chart.chartId }, kind: 'journal', text }))
    const current = await run(tx => charts.readChart(tx, actor, chart.chartId))
    const fields = await run(tx => charts.loadInitialContext(tx, actor, current.chartId, current.version))
    const allowed = { memories: [], quotes: [] }
    const prompt = makePrompt({ kind: 'chart', purpose: 'initial', fields, allowed }, allowed)
    captured.push(prompt.payload)
    expect(prompt.payload).not.toContain(actor.id)
    expect(prompt.payload).not.toContain(chart.chartId)
    expect(prompt.payload).not.toContain(text)
  }
  expect(captured[0]).toBe(captured[1])
}))

it.each(['bailian', 'deepseek'])('records the expense of a capped %s completion', async route => {
  const stream = await fixtureStream(JSON.stringify(envelope)).text()
  const raw = stream.replace('"finish_reason":"stop"', '"finish_reason":"length"')
    .replace('"total_tokens":5', route === 'bailian' ? '"total_tokens":5,"prompt_tokens_details":{"cached_tokens":2}' : '"total_tokens":5,"prompt_cache_hit_tokens":2,"prompt_cache_miss_tokens":1')
  const config = {
    key: 'fixture', profile: 'off' as const, deadlineMs: 1000, maxOutputTokens: 512,
    fetch: async () => new Response(raw, { headers: { 'content-type': 'text/event-stream' } })
  }
  const provider = route === 'bailian' ? createBailian({ ...config, workspace: 'fixture' }) : createDeepSeek({ ...config, model: 'deepseek-flash' })
  const rates = { version: 'test', scale: 1n, tiers: [{ maxInput: 5, input: 3n, cachedInput: 1n, output: 4n }] }
  expect(await createRunner(provider, rates, () => new Date()).send('attempt', reading, async () => { }, new AbortController().signal))
    .toEqual({ status: 'failed', actual: 13n })
})

it('charges zero for a rejected local projection before any request', async () => {
  let calls = 0
  const provider = createBailian({
    key: 'fixture', workspace: 'fixture', profile: 'off', maxOutputTokens: 512, deadlineMs: 1000, fetch: async () => {
      calls++
      return fixtureStream('')
    }
  })
  const job = { ...reading, answer: 'x'.repeat(65536) }
  expect(await createRunner(provider, rates, () => new Date()).send('attempt', job, async () => { }, new AbortController().signal))
    .toEqual({ status: 'failed', actual: 0n })
  expect(calls).toBe(0)
})

it.each(['abort', 'deadline'])('stops an unfinished stream on %s without retry', async mode => {
  const controller = new AbortController()
  let calls = 0
  let cancelled = false
  const provider = createDeepSeek({
    key: 'fixture', profile: 'off', model: 'deepseek-flash', maxOutputTokens: 128, deadlineMs: mode === 'deadline' ? 20 : 1000,
    fetch: async () => {
      calls++
      return new Response(new ReadableStream({
        pull() { if (mode === 'abort') setTimeout(() => controller.abort(), 5) },
        cancel() { cancelled = true },
      }), { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const result = await createRunner(provider, rates, () => new Date()).send('fixture', reading, async () => { }, controller.signal)
  expect(result).toEqual({ status: 'unknown' })
  expect(cancelled).toBe(true)
  expect(calls).toBe(1)
})

it('requires a full sentence and all revealed positions before finalizing', () => {
  if (reading.kind !== 'reading') throw Error('reading fixture expected')
  const card = reading.reading.cards[0]!
  const prompt = makePrompt({ ...reading, reading: { ...reading.reading, shown: 2, cards: [card, { ...card, positionId: 'next' }] } }, reading.allowed)
  expect(() => checkPackage(JSON.stringify(envelope), prompt)).toThrow('missing evidence')
  const parts = [{ text: '半句话', refs: ['c0.q0', 'c1.q0'], sources: [] }]
  expect(() => checkPackage(JSON.stringify({ stage: 'group', parts }), prompt)).toThrow('invalid part')
  expect(() => checkPackage(JSON.stringify({ ...envelope, stage: 'final' }), prompt)).toThrow('invalid package')
})

for (const protocol of ['deepseek', 'bailian']) {
  it.each([
    ['stop', 0, 0, 'unknown'], ['stop', 3, 0, 'unknown'], ['stop', 0, 2, 'unknown'],
    ['stop', 3, 3, 'failed'], ['stop', 3, 2, 'succeeded'],
    ['content_filter', 3, 2, protocol === 'deepseek' ? 'failed' : 'unknown'],
    ['aborted', 3, 2, protocol === 'deepseek' ? 'failed' : 'unknown'], ['made_up', 3, 2, 'unknown'],
    ['insufficient_system_resource', 3, 2, protocol === 'deepseek' ? 'failed' : 'unknown'],
    ['tool_calls', 3, 2, 'unknown'],
  ] as const)('%s with %i input and %i output tokens on ' + protocol, async (reason, input, output, expected) => {
    const events = [
      { choices: [{ index: 0, delta: { content: JSON.stringify(envelope) } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: reason }] },
      { choices: [], usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output } },
    ]
    const wire = events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n'
    const config = {
      profile: 'off' as const, deadlineMs: 1000, maxOutputTokens: 2, key: 'fixture',
      fetch: async () => new Response(wire, { headers: { 'content-type': 'text/event-stream' } })
    }
    const provider = protocol === 'deepseek' ? createDeepSeek({ ...config, model: 'deepseek-flash' }) : createBailian({ ...config, workspace: 'fixture' })
    let published = 0
    const tariff = { version: 'synthetic', scale: 1n, tiers: [{ maxInput: 9, input: 1n, output: 2n }] }
    const outcome = await createRunner(provider, tariff, () => new Date()).send('attempt', reading, async () => { published++ }, new AbortController().signal)
    expect(published).toBe(1)
    if (expected === 'succeeded') expect(outcome).toMatchObject({ status: expected, actual: 7n })
    else if (expected === 'unknown') expect(outcome).toEqual({ status: 'unknown' })
    else expect(outcome).toEqual({ status: 'failed', actual: BigInt(input + output * 2) })
  })
}

it.each(['string', [], { role: 'tool' }, { tool_calls: [{ function: { name: 'unrequested' } }] }])('rejects incompatible refusal deltas', async delta => {
  const chunks = [
    { choices: [{ index: 0, delta, finish_reason: 'content_filter' }] },
    { choices: [], usage: { prompt_tokens: 3, completion_tokens: 0, total_tokens: 3 } },
  ]
  const wire = chunks.map(c => 'data: ' + JSON.stringify(c) + '\n\n').join('') + 'data: [DONE]\n\n'
  const provider = createDeepSeek({
    profile: 'off', model: 'deepseek-flash', deadlineMs: 1000, maxOutputTokens: 2, key: 'fixture',
    fetch: async () => new Response(wire, { headers: { 'content-type': 'text/event-stream' } })
  })
  expect(await createRunner(provider, rates, () => new Date()).send('attempt', reading, async () => { throw Error('unexpected publication') }, new AbortController().signal))
    .toEqual({ status: 'unknown' })
})
