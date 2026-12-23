/** 验证牌局视图只暴露已翻开的牌，并保留牌的正逆位。 */

import { describe, expect, test } from 'vitest'

import { publicReading } from '../server/table/view.js'
import { D, R, X, fixtureClock } from './fixtures.js'
import { observeProjection } from './helpers.js'

describe('A01', () => {
  test('serializes only the visible cards and public reading fields', () => {
    const view = publicReading(R, 2)

    expect(observeProjection(view)).toEqual({
      names: ['愚者', '圣杯三'],
      hiddenLeak: false,
      privateKeys: [],
    })
    expect(view).toEqual({
      id: R.id,
      version: R.version,
      spread: { id: 'three', version: 'fixture' },
      shown: 2,
      turn: R.turn,
      cards: [
        {
          id: 'major.00', name: '愚者', positionId: 'present',
          orientation: 'upright', cues: [{ id: 'step', text: '迈步' }],
        },
        {
          id: 'cups.03', name: '圣杯三', positionId: 'obstacle',
          orientation: 'upright', cues: [],
        },
      ],
      question: R.question,
      labels: [],
      currentJobId: null,
      contentVersion: 'fixture',
    })
  })

  test('includes the third card only when revealed', () => {
    expect(publicReading(R, 0).cards).toEqual([])
    expect(publicReading(R, 3).cards[2]?.cues).toEqual([
      { id: 'third', text: 'secret-third' },
    ])
  })

  test.each([-1, 1.5, Number.NaN, Infinity, 4])(
    'rejects invalid revealed count %s',
    (shown) => expect(() => publicReading(R, shown)).toThrow(RangeError),
  )

  test('keeps the revealed orientation independent of the position layout', () => {
    const view = publicReading(X, 2)
    expect(view.cards[1]?.orientation).toBe('reversed')
    expect(view.spread).toEqual({ id: 'cross', version: 'fixture' })
  })

  test('advances at the Shanghai day boundary', () => {
    const clock = fixtureClock()
    clock.advance(86_399_999)
    expect(clock.day()).toBe(D.shanghaiDay)
    clock.advance(1)
    expect(clock.day()).toBe('2026-12-18')
    expect(clock.now().toISOString()).toBe('2026-12-17T16:00:00.000Z')
  })
})
