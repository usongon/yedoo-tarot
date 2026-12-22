// Beijing civil time is a fixed UTC+08:00 offset, including historical dates.
export const CURRENT_RULES = Object.freeze({
  id: 'beijing-civil-v1',
  algorithmVersion: 'lunar-javascript@1.7.9',
  utcOffsetHours: 8,
  minimumGregorianYear: 1901,
  // Sect 2 keeps the late Zi day pillar on the civil date. The hour stem
  // follows the traditional continuous Zi hour across civil midnight.
  daySect: 2,
  // The library's second Yun sect calculates distance in whole minutes.
  luckSect: 2,
  minimumLuckCycles: 12,
} as const)

export type RuleVersion = typeof CURRENT_RULES
