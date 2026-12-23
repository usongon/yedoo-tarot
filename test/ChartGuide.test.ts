/** 核对大运起止边界、相邻阶段选取和缺少可靠参照时的提示。 */

import { expect, test } from 'vitest'
import { chartGuide } from '../contracts/chart-guide.js'
import { calculate } from '../server/chart/calendar.js'
import { CURRENT_RULES } from '../server/chart/rules.js'

function chart(day = '2026-12-17', withSex = true) {
  return calculate({
    calendar: 'gregorian', year: 2005, month: 12, day: 23,
    time: { precision: 'minute', hour: 8, minute: 37 },
    ...(withSex ? { sex: 'female' as const } : {}),
  }, new Date(day + 'T02:00:00Z'), CURRENT_RULES)
}

test('uses the recorded adjoining luck cycles and writes distinct stage guidance', () => {
  const fields = chart()
  const guide = chartGuide(fields)
  expect(guide.sexUsed).toBe(true)
  expect(guide.periods.map(({ key, pillar, tenGod, startDay, endDay }) => ({ key, pillar, tenGod, startDay, endDay })))
    .toEqual(fields.results[0]!.luckCycles.slice(0, 3).map((cycle, index) => ({
      key: ['past', 'present', 'future'][index],
      pillar: cycle.pillar.stem + cycle.pillar.branch,
      tenGod: cycle.pillar.tenGod,
      startDay: cycle.startDay,
      endDay: cycle.endDay,
    })))
  expect(guide.periods[0]?.text).toContain('？')
  expect(new Set(guide.periods.map(period => period.text)).size).toBe(3)
  expect(chartGuide(fields)).toEqual(guide)
})

test('handles unknown luck, pre-start, and inclusive start / exclusive end', () => {
  expect(chartGuide(chart('2026-12-17', false))).toEqual({ sexUsed: false, periods: [] })
  expect(chartGuide(chart('2010-06-17'))).toEqual({ sexUsed: true, periods: [] })
  expect(chartGuide(chart('2010-06-18')).periods.map(period => period.key)).toEqual(['present', 'future'])
  expect(chartGuide(chart('2020-06-17')).periods[0]?.startDay).toBe('2010-06-18')
  expect(chartGuide(chart('2020-06-18')).periods[1]?.startDay).toBe('2020-06-18')
})

test('omits absent or disconnected neighbors and requires a real, unique anchor', () => {
  const fields = chart()
  const cycles = fields.results[0]!.luckCycles
  cycles.length = 2
  delete cycles[0]!.endDay
  expect(chartGuide(fields).periods.map(period => period.key)).toEqual(['present'])
  cycles[0]!.endDay = '2020-06-17'
  expect(chartGuide(fields).periods.map(period => period.key)).toEqual(['present'])
  cycles[0]!.endDay = '2029-06-18'
  expect(chartGuide(fields).periods).toEqual([])
  cycles[0]!.endDay = '2020-06-18'
  fields.referenceDay = '2026-02-30'
  expect(chartGuide(fields).periods).toEqual([])
  expect(chartGuide({ ...chart(), results: [...chart().results, ...chart().results] }))
    .toEqual({ sexUsed: false, periods: [] })
})


test('ties advice to each named ten god and recognizes 偏官 as 七杀', () => {
  const fields = chart()
  const [past, present, future] = fields.results[0]!.luckCycles
  Object.assign(past!.pillar, { stem: '丁', branch: '未', tenGod: '劫财' })
  Object.assign(present!.pillar, { stem: '丙', branch: '午', tenGod: '比肩' })
  Object.assign(future!.pillar, { stem: '乙', branch: '巳', tenGod: '正印' })
  expect(chartGuide(fields).periods).toMatchObject([
    { pillar: '丁未', text: expect.stringContaining('分工') },
    { pillar: '丙午', text: expect.stringContaining('自己定方向') },
    { pillar: '乙巳', text: expect.stringContaining('后来的人') },
  ])
  present!.pillar.tenGod = '七杀'
  const advice = chartGuide(fields).periods[1]?.text
  present!.pillar.tenGod = '偏官'
  expect(chartGuide(fields).periods[1]).toMatchObject({ tenGod: '偏官', text: advice })
})
