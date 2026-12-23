/** 验证命盘上下文按已知信息组装，过滤旧解读中的错误前提并保留当前问题。 */

import { expect, it } from 'vitest'
import { makePrompt } from '../server/ai/context.js'
import { createBailian } from '../server/ai/providers/bailian.js'
import { createDeepSeek } from '../server/ai/providers/deepseek.js'
import type { JobContext } from '../server/jobs/recovery.js'
import { createRunner } from '../server/ai/runner.js'
import { calculate } from '../server/chart/calendar.js'
import { CURRENT_RULES } from '../server/chart/rules.js'

const now = () => new Date('2026-12-17T00:00:00Z')
const fields = calculate({ calendar: 'gregorian', year: 1991, month: 6, day: 4, time: { precision: 'minute', hour: 10, minute: 15 }, sex: 'female' }, now(), CURRENT_RULES)
const chart = { kind: 'chart', purpose: 'initial', allowed: { quotes: [], memories: [] }, fields } satisfies JobContext
const bad = '你没有提供性别和出生地。'
const screenshot = '要说明的是，这里只有四柱、五行计数和大运列表，没有性别、出生地，也没有你想问的具体事，所以我只能按结构讲倾向，不能落到某一件吉凶上。'
const good = '【命盘】遇到意见不同，先问对方希望什么时候定下来。'

it('projects current timing without raw birth details or canned copy', () => {
  const input = makePrompt(chart, chart.allowed)
  const { data } = JSON.parse(input.payload)
  expect(data.sexUsed).toBe(true)
  expect(data.periods.map((period: { key: string }) => period.key)).toEqual(['past', 'present', 'future'])
  expect(data.periods[1].startDay <= fields.referenceDay).toBe(true)
  expect(data.periods[1].endDay >= fields.referenceDay).toBe(true)
  expect(data.periods[1]).not.toHaveProperty('text')
  expect(input.payload).not.toMatch(/female|1991-06-04/)
})

it('omits false premises from historical AI text while preserving the current question', () => {
  const old = { text: bad + good, generatedAt: fields.referenceDay, modelVersion: 'mock', promptVersion: 'e05-1' }
  const input = makePrompt({ ...chart, purpose: 'follow_up', initial: old,
    prior: [{ question: '怎样推进？', response: { ...old, text: bad } }], answer: '这个月可以怎么准备？' }, chart.allowed)
  const { data } = JSON.parse(input.payload)
  expect(data.initial).toBe(good)
  expect(data.prior).toEqual([{ question: '怎样推进？' }])
  expect(data.answer).toBe('这个月可以怎么准备？')
  expect(old.text).toBe(bad + good)
})

it.each([
  [bad + good, true, good],
  ['【命盘】由于没有提供出生地，遇到意见不同，先问对方希望什么时候定下来。', true, good],
  [good + screenshot, true, good],
  [bad, false, undefined],
] as const)('checks chart text before publishing %s', async (text, success, expected) => {
  const runner = createRunner({
    model: 'mock',
    async *stream(input) {
      yield { content: JSON.stringify({ stage: input.stage, parts: [{ text, refs: [...input.evidence.keys()], sources: [] }] }) }
      yield { usage: { input: 1, output: 1 } }
    },
  }, { version: 'mock', scale: 1n, tiers: [{ maxInput: 1, input: 0n, output: 0n }] }, now)
  const published: string[] = []
  const result = await runner.send('offline', chart, async part => { published.push(part.text) }, new AbortController().signal)
  expect(published).toEqual(success ? [expected] : [])
  if (success) expect(result).toMatchObject({ status: 'succeeded', result: { text: expected, promptVersion: 'chart-2' } })
  else expect(result.status).toBe('failed')
})


it('keeps the known pillars readable when time was unknown even with a submitted sex', () => {
  const partial = calculate({ calendar: 'gregorian', year: 1991, month: 6, day: 4,
    time: { precision: 'unknown' }, sex: 'female' }, now(), CURRENT_RULES)
  const { data } = JSON.parse(makePrompt({ ...chart, fields: partial }, chart.allowed).payload)
  expect(data).toMatchObject({ sexUsed: false, periods: [], uncertainties: ['birth_time_unknown', 'luck_start_undetermined'] })
  expect(data.results[0].map((item: { field: string }) => item.field)).toEqual(expect.arrayContaining(['year', 'month', 'day']))
})

it('completes a single-candidate initial reading with four individually supported sections', async () => {
  const sections = [good, '【回望】可以核对自己是否更习惯先听再答。', '【当下】把真正的分歧先写下来。', '【往后】可以留意哪些约定会反复改动。']
  const published: string[] = []
  const issues: string[] = []
  const refs = ['r0.day', 'r0.luckCycles', 'r0.currentLuck', 'r0.luckCycles']
  const runner = createRunner({
    model: 'mock',
    async *stream() {
      yield { content: '{"stage":"initial","parts":[' }
      for (const [index, text] of sections.entries()) {
        yield { content: (index ? ',' : '') + JSON.stringify({ text, refs: [refs[index]], sources: [] }) }
      }
      yield { content: ']}' }
      yield { usage: { input: 1, output: 252 } }
    },
  }, { version: 'mock', scale: 1n, tiers: [{ maxInput: 1, input: 0n, output: 1n }] }, now, undefined, issue => issues.push(issue))
  const result = await runner.send('offline', chart, async part => { published.push(part.text) }, new AbortController().signal)
  expect(published).toEqual(sections)
  expect(result).toMatchObject({ status: 'succeeded', result: { text: sections.join('\n\n') } })
  expect(issues).toEqual([])
})

it.each([
  ['missing', undefined, false],
  ['cleaned away', bad, false],
  ['present', '【提醒】两个候选会改变对具体节奏的判断。', true],
] as const)('checks each candidate in the surviving text when the second is %s', async (_case, second, success) => {
  const multiple = calculate({ calendar: 'gregorian', year: 2005, month: 12, day: 23,
    time: { precision: 'branch', branch: 0 } }, now(), CURRENT_RULES)
  expect(multiple.results).toHaveLength(2)
  const runner = createRunner({
    model: 'mock',
    async *stream(input) {
      const parts = [{ text: good, refs: ['r0.hour'], sources: [] }]
      if (second) parts.push({ text: second, refs: ['r1.hour'], sources: [] })
      yield { content: JSON.stringify({ parts, stage: input.stage }) }
      yield { usage: { input: 1, output: 1 } }
    },
  }, { version: 'mock', scale: 1n, tiers: [{ maxInput: 1, input: 0n, output: 0n }] }, now)
  const published: string[] = []
  const result = await runner.send('offline', { ...chart, fields: multiple },
    async part => { published.push(part.text) }, new AbortController().signal)
  if (success) {
    const text = [good, second].join('\n\n')
    expect(result).toMatchObject({ status: 'succeeded', result: { text } })
    expect(published).toEqual([text])
  } else {
    expect(result.status).toBe('failed')
    expect(published).toEqual([])
  }
})

it('keeps full-chart follow-up wire bodies inside the production cap', async () => {
  const initial = { text: screenshot + good.repeat(29), generatedAt: fields.referenceDay, modelVersion: 'mock', promptVersion: 'e05-1' }
  const followUp = { ...chart, purpose: 'follow_up', initial, prior: [
    { question: '碰上意见不一样的时候，具体怎样推进？', response: initial }
  ], answer: '最近在小组合作中遇到频繁返工，应该先观察什么，能先做哪一步？' } satisfies JobContext
  const input = makePrompt(followUp, followUp.allowed)
  const { data } = JSON.parse(input.payload)
  expect(data.results[0].find((entry: { field: string }) => entry.field === 'luckCycles').value).toMatchObject({
    count: 12, nearby: expect.arrayContaining([expect.objectContaining({ startDay: expect.any(String) })])
  })
  expect(data.initial.endsWith('。')).toBe(true)
  expect(data.initial.length).toBeLessThanOrEqual(600)
  for (const protocol of ['bailian', 'deepseek'] as const) {
    let bytes = 0
    const transport = { key: 'mock-key', deadlineMs: 1000, maxOutputTokens: 2048,
      fetch: async (_url, request) => {
        bytes = Buffer.byteLength(String(request?.body))
        return new Response('', { status: 503 })
      }
    } satisfies import('../server/ai/providers/wire.js').Transport
    const provider = protocol === 'bailian'
      ? createBailian({ ...transport, profile: 'off', workspace: 'offline-workspace' })
      : createDeepSeek({ ...transport, profile: 'off', model: 'deepseek-v4-pro' })
    for (const modelInput of [makePrompt(chart, chart.allowed), input]) {
      await expect(provider.stream(modelInput, new AbortController().signal)[Symbol.asyncIterator]().next()).rejects.toThrow('invalid response')
      expect(bytes).toBeGreaterThan(1000)
      expect(bytes).toBeLessThanOrEqual(16_384)
    }
  }
})

it.each([
  ['initial', 'bailian'], ['follow_up', 'bailian'],
  ['initial', 'deepseek'], ['follow_up', 'deepseek'],
] as const)('publishes each checked %s part through %s before reading the rest', async (purpose, protocol) => {
  const context = purpose === 'initial' ? chart : { ...chart, purpose, answer: '怎么处理意见分歧？',
    initial: { text: good, generatedAt: fields.referenceDay, modelVersion: 'mock', promptVersion: 'chart-2' }, prior: [] } satisfies JobContext
  const published: string[] = []
  const second = purpose === 'initial' ? '【当下】先把各自担心的事写下来。' : '先把各自担心的事写下来。'
  const issues: string[] = []
  const checkpoints: string[][] = []
  const refs = [...makePrompt(context, context.allowed).evidence.keys()]
  const first = JSON.stringify({ text: screenshot + good, refs: refs.slice(0, 1), sources: [] })
  const fragments = [
    '{"stage":"' + purpose + '","parts":[' + first.slice(0, -1), first.slice(-1),
    ',' + JSON.stringify({ text: second, refs: purpose === 'initial' ? refs.slice(1) : refs.slice(0, 1), sources: [] }),
    ']}',
  ]
  const chunks = [
    ...fragments.map(content => ({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 1, completion_tokens: 252, total_tokens: 253 } },
  ].map(chunk => 'data: ' + JSON.stringify(chunk) + '\r\n\r\n')
  chunks.push('data: [DONE]\r\n\r\n')
  const encoder = new TextEncoder()
  let reads = 0
  const transport = { key: 'offline-test', profile: 'off', deadlineMs: 1000, maxOutputTokens: 2048,
    fetch: async () => new Response(new ReadableStream({
      pull(controller) {
        if (reads > 0 && reads < fragments.length) checkpoints.push([...published])
        const chunk = chunks[reads++]
        if (chunk) controller.enqueue(encoder.encode(chunk))
        else controller.close()
      },
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } }),
  } as const
  const provider = protocol === 'bailian'
    ? createBailian({ ...transport, workspace: 'offline-workspace' })
    : createDeepSeek({ ...transport, model: 'deepseek-flash' })
  const runner = createRunner(provider,
    { version: 'mock', scale: 1n, tiers: [{ maxInput: 1, input: 0n, output: 1n }] },
    now, undefined, issue => issues.push(issue))
  const result = await runner.send('offline', context, async part => { published.push(part.text) }, new AbortController().signal)
  expect(checkpoints).toEqual([[], [good], [good, second]])
  expect(issues).toEqual([])
  expect(published).toEqual([good, second])
  expect(result).toMatchObject({ status: 'succeeded', actual: 252n, result: { text: published.join('\n\n') } })
})

it.each([
  { refs: ['r999.year'], sources: [] },
  { refs: [], sources: [] },
  { refs: ['r0.year'], sources: ['s999'] },
])('withholds an invalid chart section and refuses to complete the job: %j', async invalid => {
  const issues: string[] = []
  const runner = createRunner({
    model: 'mock',
    async *stream(input) {
      const first = { text: good, refs: [...input.evidence.keys()], sources: [] }
      yield { content: '{"stage":"initial","parts":[' + JSON.stringify(first) }
      yield { content: ',' + JSON.stringify({ text: '未经核验的后续句子。', ...invalid }) + ']}' }
      yield { usage: { input: 1, output: 1 } }
    },
  }, { version: 'mock', scale: 1n, tiers: [{ maxInput: 1, input: 0n, output: 1n }] }, now, undefined, issue => issues.push(issue))
  const published: string[] = []
  const result = await runner.send('offline', chart, async part => { published.push(part.text) }, new AbortController().signal)
  expect(published).toEqual([good])
  expect(issues).toEqual(['reference'])
  expect(result).toEqual({ status: 'failed', actual: 1n })
})

it('does not complete a chart job cancelled after its last section was published', async () => {
  const controller = new AbortController()
  const runner = createRunner({
    model: 'mock',
    async *stream(input) {
      yield { content: JSON.stringify({ stage: input.stage, parts: [{ text: good, refs: [...input.evidence.keys()], sources: [] }] }) }
      yield { usage: { input: 1, output: 1 } }
    },
  }, { version: 'mock', scale: 1n, tiers: [{ maxInput: 1, input: 0n, output: 1n }] }, now)
  const result = await runner.send('offline', chart, async () => controller.abort(), controller.signal)
  expect(result).toEqual({ status: 'failed', actual: 1n })
})
