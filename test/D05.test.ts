/** 用独立样例核对公农历换算、节气与子时边界、藏干及五行计数。 */

import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import type { BirthInput, ChartFields } from '../contracts/models.js'
import { calculate, convertBirthDate, listLunarMonths } from '../server/chart/calendar.js'
import { CURRENT_RULES } from '../server/chart/rules.js'

const fixture = JSON.parse(readFileSync(new URL('./data/calendar.json', import.meta.url), 'utf8'))
const at = new Date('2026-12-17T02:00:00Z')
const sample = {
  calendar: 'gregorian', year: 2005, month: 12, day: 23,
  time: { precision: 'minute', hour: 8, minute: 37 },
} as const satisfies BirthInput
const names = (result: ChartFields['results'][number]) =>
  Object.values(result.pillars).map(pillar => pillar && pillar.stem + pillar.branch)
const chart = (input: BirthInput) => calculate(input, at, CURRENT_RULES)

test('independent fixture, equivalent dates, hidden stems and visible count', () => {
  const known = chart(sample).results[0]!
  expect(names(known)).toEqual(fixture.samplePillars)
  expect(known.dayMaster).toBe('辛')
  expect(known.pillars.day.hiddenStems).toEqual([
    { stem: '丙', tenGod: '正官' }, { stem: '庚', tenGod: '劫财' }, { stem: '戊', tenGod: '正印' },
  ])
  expect(known.elements).toEqual({ wood: 1, fire: 1, earth: 2, metal: 2, water: 2 })
  expect(known.knownCharacters).toBe(8)
  expect(known).toMatchObject({ luckStart: null, luckCycles: [] })
  expect(chart({ ...sample, year: 2024, month: 2, day: 27 }).results[0]!.pillars.day)
    .toMatchObject({ stem: '辛', branch: '酉' })
  const lunar = { ...sample, calendar: 'lunar', month: 11, day: 23, leapMonth: false } as const
  expect(chart(lunar)).toEqual(chart(sample))
  expect(convertBirthDate(lunar, at).gregorian).toEqual({ year: 2005, month: 12, day: 23 })
  const unknown = chart({ ...sample, sex: 'male', time: { precision: 'unknown' } }).results[0]!
  expect(unknown).toMatchObject({ knownCharacters: 6, luckStart: null, luckCycles: [], pillars: { hour: null } })
  expect(Object.values(unknown.elements).reduce((total, count) => total + count, 0)).toBe(6)
})

test('leap and short months, Gregorian boundaries and Shanghai today', () => {
  const months = listLunarMonths(2023)
  expect(months).toHaveLength(13)
  expect(months).toContainEqual({ month: 2, leapMonth: true, days: 29 })
  expect(months).toContainEqual({ month: 2, leapMonth: false, days: 30 })
  const leap = { ...sample, calendar: 'lunar', year: 2023, month: 2, day: 1, leapMonth: true } as const
  expect(convertBirthDate(leap, at).gregorian).toEqual({ year: 2023, month: 3, day: 22 })
  expect(() => chart({ ...leap, day: 30 })).toThrow(RangeError)
  expect(() => chart({ ...leap, month: 3 })).toThrow(RangeError)
  expect(() => chart({ ...sample, month: 2, day: 29 })).toThrow(RangeError)
  expect(() => chart({ ...sample, year: 1900 })).toThrow(RangeError)
  expect(() => chart({ ...sample, year: 2027 })).toThrow(RangeError)
  expect(() => chart({ ...sample, time: { precision: 'minute', hour: 24, minute: 0 } })).toThrow(RangeError)
  expect(() => chart({ ...sample, time: { precision: 'branch', branch: -1 } })).toThrow(RangeError)
  const first = convertBirthDate({ ...sample, year: 1901, month: 1, day: 1 }, at)
  expect(first.lunar).toEqual({ year: 1900, month: 11, day: 11, leapMonth: false })
  expect(convertBirthDate({ ...first.lunar, calendar: 'lunar' }, at)).toEqual(first)
  const localNewYear = new Date('2023-12-31T16:00:00Z')
  expect(calculate({ ...sample, year: 2024, month: 1, day: 1 }, localNewYear, CURRENT_RULES).referenceDay).toBe('2024-01-01')
})

test.each([
  [2, 4, 16, 27, 8, fixture.springBefore, fixture.springAfter],
  [3, 5, 10, 22, 5, fixture.awakeningBefore, fixture.awakeningAfter],
])('term boundary month %i day %i', (month, day, hour, minute, branch, before, after) => {
  const date = { ...sample, sex: 'male', year: 2024, month, day } as const
  const timed = (offset: number) => chart({ ...date, time: { precision: 'minute', hour, minute: minute + offset } })
  expect(timed(-1).results.map(names)).toEqual([before])
  expect(timed(1).results.map(names)).toEqual([after])
  expect(timed(0).results.map(names)).toEqual([before, after])
  expect(timed(0).results.every(result => result.luckStart === null)).toBe(true)
  const coarse = chart({ ...date, time: { precision: 'branch', branch } })
  expect(coarse.results.map(names)).toEqual([before, after])
  expect(coarse.uncertainties).toContain('month_pillar_ambiguous')
  expect(coarse.uncertainties.includes('year_pillar_ambiguous')).toBe(month === 2)
  expect(coarse.results.every(result => result.luckStart === null)).toBe(true)
  expect(chart({ ...date, time: { precision: 'unknown' } }).results.map(names))
    .toEqual([[...before.slice(0, 3), null], [...after.slice(0, 3), null]])
})

test('late Zi remains on its calendar day and branch-only Zi checks both portions', () => {
  const late = chart({ ...sample, time: { precision: 'minute', hour: 23, minute: 0 } })
  const midnight = chart({ ...sample, day: 24, time: { precision: 'minute', hour: 0, minute: 0 } })
  expect(names(late.results[0]!).slice(2)).toEqual(['辛巳', '庚子'])
  expect(names(midnight.results[0]!).slice(2)).toEqual(['壬午', '庚子'])
  expect(chart({ ...sample, time: { precision: 'branch', branch: 0 } }).results.map(names))
    .toEqual([['乙酉', '戊子', '辛巳', '戊子'], ['乙酉', '戊子', '辛巳', '庚子']])
})

test('luck cycles switch on their Gregorian start dates', () => {
  const input = { ...sample, sex: 'female' } as const
  const resultAt = (instant: string) => calculate(input, new Date(instant), CURRENT_RULES).results[0]!
  expect(resultAt('2010-06-17T15:59:59Z').currentLuck).toEqual({ status: 'before_start' })
  const started = resultAt('2010-06-17T16:00:00Z')
  expect(started.luckCycles[0]).toMatchObject({ startDay: '2010-06-18', endDay: '2020-06-18' })
  expect(started.currentLuck).toEqual({ status: 'active', index: 0 })
  expect(resultAt('2020-06-17T15:59:59Z').currentLuck).toEqual({ status: 'active', index: 0 })
  expect(resultAt('2020-06-17T16:00:00Z').currentLuck).toEqual({ status: 'active', index: 1 })
})

test('luck cycles extend to the reference day for the earliest supported birth', () => {
  const result = chart({
    calendar: 'gregorian', year: 1901, month: 1, day: 1, sex: 'male',
    time: { precision: 'minute', hour: 0, minute: 0 },
  }).results[0]!
  expect(result.luckCycles[0]?.startDay).toBe('1902-10-10')
  expect(result.currentLuck).toEqual({ status: 'active', index: 12 })
  expect(result.luckCycles[12]).toMatchObject({ startDay: '2022-10-10', endDay: '2032-10-10' })
})
