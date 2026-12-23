/** 提供固定牌局、问题和时钟，便于比较不同翻牌进度下的结果。 */

import type { CardView } from '../contracts/public.js'
import type { PrivateReading } from '../server/table/view.js'
import { makeShanghaiClock } from './helpers.js'

function card(
  id: string,
  name: string,
  positionId: string,
  orientation: CardView['orientation'] = 'upright',
): CardView {
  return { id, name, positionId, orientation, cues: [] }
}

function reading(
  id: string,
  spreadId: string,
  cards: readonly CardView[],
  question: string | null = null,
): PrivateReading {
  return {
    id,
    version: 1,
    spread: { id: spreadId, version: 'fixture' },
    turn: 'turn-1',
    cards,
    question,
    labels: [],
    currentJobId: null,
    contentVersion: 'fixture',
    ownerId: 'fixture-actor',
  }
}

const openingCue = { id: 'step', text: '迈步', internalTag: 'fixture-cue' }
const fool = {
  ...card('major.00', '愚者', 'present'),
  cues: [openingCue],
  internalTag: 'fixture-card',
}
const restart = reading('R', 'three', [
  fool,
  card('cups.03', '圣杯三', 'obstacle'),
  {
    ...card('pentacles.queen', '星币王后', 'next'),
    cues: [{ id: 'third', text: 'secret-third' }],
  },
], '小玩具值得重启吗？')

export const R = {
  ...restart,
  spread: { ...restart.spread, internalTag: 'fixture-spread' },
  privateNote: 'fixture-private-note',
}
export const L = reading('L', 'three', [
  card('major.09', '隐士', 'present'),
  card('major.18', '月亮', 'obstacle', 'reversed'),
  card('major.19', '太阳', 'next'),
])
export const P = reading('P', 'choice', [
  card('major.11', '正义', 'focus'),
  card('wands.01', '权杖首牌', 'a-benefit'),
  card('wands.10', '权杖十', 'a-cost'),
  card('pentacles.knight', '星币骑士', 'b-benefit'),
  card('cups.04', '圣杯四', 'b-cost'),
], '自己画还是找伙伴？')

const cross = reading('X', 'cross', [
  card('major.00', '愚者', 'present'),
  card('major.16', '高塔', 'crossing-influence', 'reversed'),
  card('major.09', '隐士', 'foundation'),
  card('cups.03', '圣杯三', 'past'),
  card('major.17', '星星', 'goal'),
  card('major.14', '节制', 'near-term'),
  card('swords.02', '宝剑二', 'self'),
  card('pentacles.08', '星币八', 'environment'),
  card('major.18', '月亮', 'hopes-and-fears'),
  card('major.21', '世界', 'possible-direction'),
])
export const X = {
  ...cross,
  spread: { ...cross.spread, crossingAngle: 90 },
}

export const D = {
  reading: reading('D', 'single', [card('major.09', '隐士', 'core')]),
  shanghaiDay: '2026-12-17',
}

export const Z = {
  year: '乙酉',
  month: '戊子',
  day: '辛巳',
  hour: '壬辰',
  referenceDay: '2026-12-17',
  sex: null,
}

export const U = { ...Z, hour: null, luckStart: null, knownCharacters: 6 }

export const M = {
  topic: '塔罗小玩具',
  question: '做它还好玩吗？',
  confirmed: true,
  maxDisplays: 1,
  displays: 0,
}

export function fixtureClock() {
  return makeShanghaiClock('2026-12-17T00:00:00+08:00')
}
