/**
 * 八字历法转换与命盘计算。
 *
 * 使用本地 `lunar-javascript` 规则做公历/农历换算、节气和四柱/大运计算；不访问网络，输入越界会抛 RangeError。
 */

import { createRequire } from 'node:module'
import { TypeCompiler } from '@sinclair/typebox/compiler'

import { BirthInputSchema, type BirthDate, type BirthInput, type ChartFields } from '../../contracts/models.js'
import { CURRENT_RULES, type RuleVersion } from './rules.js'

type CalendarDate = { year: number; month: number; day: number }
type LunarDate = CalendarDate & { leapMonth: boolean }
type Result = ChartFields['results'][number]
type Pillar = Result['pillars']['day']

// Describe only the methods used from the pinned, untyped calendar library.
interface LibrarySolar {
  toYmd(): string
  getYear(): number
  getMonth(): number
  getDay(): number
  nextYear(years: number): LibrarySolar
  getLunar(): LibraryLunar
}
interface LibraryLunar {
  getYear(): number
  getMonth(): number
  getDay(): number
  getSolar(): LibrarySolar
  getEightChar(): {
    setSect(sect: number): void
    getYear(): string
    getMonth(): string
    getDay(): string
    getTime(): string
    getYun(gender: number, sect: number): {
      getStartSolar(): LibrarySolar
      getStartYear(): number
      getStartMonth(): number
      getStartDay(): number
      getStartHour(): number
      getDaYun(count: number): { getGanZhi(): string }[]
    }
  }
}

const { Solar, Lunar, LunarYear, LunarUtil } = createRequire(import.meta.url)('lunar-javascript') as {
  Solar: {
    fromYmd(year: number, month: number, day: number): LibrarySolar
    fromYmdHms(year: number, month: number, day: number, hour: number, minute: number, second: number): LibrarySolar
  }
  Lunar: { fromYmd(year: number, month: number, day: number): LibraryLunar }
  LunarYear: {
    fromYear(year: number): {
      getMonthsInYear(): { getMonth(): number; getDayCount(): number }[]
    }
  }
  LunarUtil: {
    ZHI_HIDE_GAN: Record<string, string[]>
    SHI_SHEN: Record<string, string>
    WU_XING_GAN: Record<string, string>
    WU_XING_ZHI: Record<string, string>
  }
}
const birthValidator = TypeCompiler.Compile(BirthInputSchema)
const elementKeys = new Map<string, keyof Result['elements']>([
  ['木', 'wood'], ['火', 'fire'], ['土', 'earth'], ['金', 'metal'], ['水', 'water'],
])

export function listLunarMonths(year: number) {
  if (!Number.isInteger(year) || year < 1900 || year > 9999) throw new RangeError('Invalid lunar year')
  return LunarYear.fromYear(year).getMonthsInYear().map(month => ({
    month: Math.abs(month.getMonth()),
    leapMonth: month.getMonth() < 0,
    days: month.getDayCount(),
  }))
}

function referenceDay(at: Date, utcOffsetHours: number) {
  if (!Number.isFinite(at.getTime())) throw new RangeError('Invalid reference date')
  return new Date(at.getTime() + utcOffsetHours * 3_600_000).toISOString().slice(0, 10)
}

function inSupportedRange(input: BirthDate, today: string, minimumYear: number): LibrarySolar {
  const { year, month, day } = input
  const maxYear = Number(today.slice(0, 4))
  if (!Number.isInteger(year) || year < minimumYear - 1 || year > maxYear
    || !Number.isInteger(month) || month < 1 || month > 12
    || !Number.isInteger(day) || day < 1 || day > 31) {
    throw new RangeError('Invalid calendar date')
  }

  let solar: LibrarySolar
  if (input.calendar === 'lunar') {
    const lunarMonth = listLunarMonths(year).find(
      entry => entry.month === month && entry.leapMonth === input.leapMonth,
    )
    if (!lunarMonth || day > lunarMonth.days) throw new RangeError('Invalid lunar date')
    solar = Lunar.fromYmd(year, input.leapMonth ? -month : month, day).getSolar()
  } else {
    const probe = new Date(Date.UTC(year, month - 1, day))
    if (probe.getUTCMonth() !== month - 1) throw new RangeError('Invalid Gregorian date')
    solar = Solar.fromYmd(year, month, day)
  }
  if (solar.getYear() < minimumYear || solar.toYmd() > today) {
    throw new RangeError('Birth date is outside the supported range')
  }
  return solar
}

function calendarDate(value: LibrarySolar | LibraryLunar): CalendarDate {
  return { year: value.getYear(), month: Math.abs(value.getMonth()), day: value.getDay() }
}

export function convertBirthDate(input: BirthDate, at: Date): { gregorian: CalendarDate; lunar: LunarDate } {
  const rules = CURRENT_RULES
  const solar = inSupportedRange(input, referenceDay(at, rules.utcOffsetHours), rules.minimumGregorianYear)
  const lunar = solar.getLunar()
  return {
    gregorian: calendarDate(solar),
    lunar: { ...calendarDate(lunar), leapMonth: lunar.getMonth() < 0 },
  }
}

type Interval = [start: number, end: number]
const hour = 3600
const day = 24 * hour

function timeIntervals(time: BirthInput['time']): Interval[] {
  if (time.precision === 'unknown') return [[0, day]]
  if (time.precision === 'minute') {
    const start = time.hour * hour + time.minute * 60
    return [[start, start + 60]]
  }
  // Zi has two portions on this date. Its early and late stems may differ.
  if (time.branch === 0) return [[0, hour], [23 * hour, day]]
  const start = (2 * time.branch - 1) * hour
  return [[start, start + 2 * hour]]
}

function chartAt(date: CalendarDate, second: number, rules: RuleVersion) {
  const solar = Solar.fromYmdHms(
    date.year, date.month, date.day, Math.floor(second / hour), Math.floor(second % hour / 60), second % 60,
  )
  const chart = solar.getLunar().getEightChar()
  chart.setSect(rules.daySect)
  return chart
}

function makePillar(name: string, dayStem: string, isDay = false): Pillar {
  const stem = name.charAt(0)
  const branch = name.charAt(1)
  return {
    stem,
    branch,
    tenGod: isDay ? null : LunarUtil.SHI_SHEN[dayStem + stem]!,
    hiddenStems: LunarUtil.ZHI_HIDE_GAN[branch]!.map(hidden => ({
      stem: hidden,
      tenGod: LunarUtil.SHI_SHEN[dayStem + hidden]!,
    })),
  }
}

function getLuck(
  yun: ReturnType<ReturnType<typeof chartAt>['getYun']>,
  dayStem: string,
  today: string,
  rules: RuleVersion,
): Pick<Result, 'luckStart' | 'luckCycles' | 'currentLuck'> {
  const start = yun.getStartSolar()
  const luckStart = yun.getStartYear()
    + (yun.getStartMonth() + (yun.getStartDay() + yun.getStartHour() / 24) / 30) / 12
  let cycleCount: number = rules.minimumLuckCycles
  while (start.nextYear(10 * cycleCount).toYmd() <= today) cycleCount++
  // The Gan-Zhi sequence repeats every 60 cycles in either direction.
  const cyclePillars = yun.getDaYun(Math.min(cycleCount, 60) + 1).slice(1)
  const luckCycles = Array.from({ length: cycleCount }, (_, index) => ({
    pillar: makePillar(cyclePillars[index % 60]!.getGanZhi(), dayStem),
    startAge: luckStart + 10 * index,
    startDay: start.nextYear(10 * index).toYmd(),
    endDay: start.nextYear(10 * (index + 1)).toYmd(),
  }))
  const index = luckCycles.findIndex(cycle => cycle.startDay <= today && today < cycle.endDay)
  const currentLuck = index < 0 ? { status: 'before_start' as const } : { status: 'active' as const, index }
  return { luckStart, luckCycles, currentLuck }
}

export function calculate(input: BirthInput, at: Date, rules: RuleVersion): ChartFields {
  if (!birthValidator.Check(input)) throw new RangeError('Invalid birth input')
  const today = referenceDay(at, rules.utcOffsetHours)
  const date = calendarDate(inSupportedRange(input, today, rules.minimumGregorianYear))
  const candidates = new Map<string, ReturnType<typeof chartAt>>()
  const timeKnown = input.time.precision !== 'unknown'

  // Each continuous interval has at most one Jie, and its hour pillar is
  // constant when present. Sampling both included endpoints captures both
  // sides without inventing a representative birth time.
  for (const [start, end] of timeIntervals(input.time)) {
    for (const seconds of [start, end - 1]) {
      const chart = chartAt(date, seconds, rules)
      const key = chart.getYear() + chart.getMonth() + chart.getDay() + (timeKnown ? chart.getTime() : '')
      if (!candidates.has(key)) candidates.set(key, chart)
    }
  }

  const uncertainties: string[] = []
  if (!timeKnown) uncertainties.push('birth_time_unknown')
  const charts = [...candidates.values()]
  if (new Set(charts.map(chart => chart.getYear())).size > 1) uncertainties.push('year_pillar_ambiguous')
  if (new Set(charts.map(chart => chart.getMonth())).size > 1) uncertainties.push('month_pillar_ambiguous')
  if (timeKnown && new Set(charts.map(chart => chart.getTime())).size > 1) uncertainties.push('hour_pillar_ambiguous')

  const luckKnown = input.time.precision === 'minute' && candidates.size === 1 && input.sex !== undefined
  if (!luckKnown) uncertainties.push('luck_start_undetermined')
  const results = charts.map((chart): Result => {
    const dayMaster = chart.getDay().charAt(0)
    const pillars = {
      year: makePillar(chart.getYear(), dayMaster),
      month: makePillar(chart.getMonth(), dayMaster),
      day: makePillar(chart.getDay(), dayMaster, true),
      hour: timeKnown ? makePillar(chart.getTime(), dayMaster) : null,
    }
    const elements = { wood: 0, fire: 0, earth: 0, metal: 0, water: 0 }
    for (const pillar of Object.values(pillars)) {
      if (!pillar) continue
      elements[elementKeys.get(LunarUtil.WU_XING_GAN[pillar.stem]!)!]++
      elements[elementKeys.get(LunarUtil.WU_XING_ZHI[pillar.branch]!)!]++
    }
    const luck = luckKnown
      ? getLuck(chart.getYun(input.sex === 'male' ? 1 : 0, rules.luckSect), dayMaster, today, rules)
      : { luckStart: null, luckCycles: [] }
    return { dayMaster, pillars, elements, knownCharacters: timeKnown ? 8 : 6, ...luck }
  })
  return { referenceDay: today, algorithmVersion: rules.algorithmVersion, rulesVersion: rules.id, results, uncertainties }
}
