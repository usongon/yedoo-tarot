/** 验证离线评测使用模拟响应，并拒绝联网模式与超出范围的模型输入。 */

import { describe, expect, it, vi } from 'vitest'
import { evaluate, type EvaluationCase } from '../tools/eval.js'
import { calculate } from '../server/chart/calendar.js'
import { CURRENT_RULES } from '../server/chart/rules.js'
import { reading } from './provider.js'

function fixtures(): EvaluationCase[] {
  if (reading.kind !== 'reading') throw new Error('Expected a reading')
  const fields = calculate({ calendar: 'gregorian', year: 1991, month: 2, day: 4, time: { precision: 'unknown' } },
    new Date('2026-12-17T00:00:00Z'), CURRENT_RULES)
  const control = new Map([
    ['H02', 'saved-daily'], ['H04', 'erased-daily'], ['H10', 'delivered-memory'], ['B10', 'saved-chart'],
  ])
  return [['R', 12], ['T', 18], ['H', 18], ['B', 12]].flatMap(([prefix, count]) =>
    Array.from({ length: Number(count) }, (_, index): EvaluationCase => {
      const id = String(prefix) + String(index + 1).padStart(2, '0')
      const operation = control.get(id)
      if (operation) return { id, intent: 'none', operation }
      if (prefix === 'B') return {
        id, intent: 'initial',
        context: { kind: 'chart', purpose: 'initial', allowed: reading.allowed, fields },
        expected: { chartFields: fields.results.map(() => ['dayMaster', 'elements', 'knownCharacters', 'year', 'month', 'day']),
          lines: [], forbidden: ['r0.hour', 'r0.luckStart', 'private-event', 'approved'] },
      }
      return {
        id, intent: 'short', context: reading,
        expected: {
          cards: [{ name: '灯', position: 'here', orientation: 'upright' }],
          lines: ['approved'], forbidden: ['private-event', 'private-reading', 'private-turn'],
        },
      }
    }))
}

describe('E06 offline controls', () => {
  it('evaluates every case through both synthetic routes without network transport', async () => {
    const fetch = vi.fn(() => { throw new Error('Unexpected provider call') })
    vi.stubGlobal('fetch', fetch)
    try {
      const report = await evaluate(fixtures(), 'offline')
      expect(report).toMatchObject({ mode: 'offline', cases: 60, groups: [12, 18, 18, 12], controlSends: 0,
        injectedErrorsMissed: 0, offlineCountsAsLive: false, syntheticSends: 560, failures: [],
        injected: { 'foreign-reference': 112, 'missing-evidence': 112, 'unauthorized-source': 112, 'empty-stream': 112 } })
      expect(report.controlChecks).toHaveLength(8)
      expect(report.controlChecks).toEqual(expect.arrayContaining(['H02/bailian', 'H04/deepseek', 'H10/bailian', 'B10/deepseek']))
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('fails a leaked projection and refuses live mode or a configurable control transport', async () => {
    const samples = fixtures()
    const sample = samples[0]!
    if (sample.intent === 'none') throw new Error('Expected a reading')
    samples[0] = { ...sample, expected: { ...sample.expected, forbidden: ['approved'] } }
    const report = await evaluate(samples, 'offline')
    expect(report.failures).toEqual([
      { id: 'R01', provider: 'bailian', check: 'input-projection' },
      { id: 'R01', provider: 'deepseek', check: 'input-projection' },
    ])
    await expect(evaluate(samples, 'live')).rejects.toThrow('offline mode')
    await expect(evaluate(samples.filter(item => item.id !== 'R01'), 'offline')).rejects.toThrow('exactly once')
    const bad = samples.map(item => item.id === 'H02' ? { ...sample, id: item.id } : item)
    await expect(evaluate(bad, 'offline')).rejects.toThrow('read-only control for H02')
  })
})
