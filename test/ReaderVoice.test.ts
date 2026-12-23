/** 验证牌位别名、正逆位牌义及更正内容如何进入后续解读。 */

import { describe, expect, it } from 'vitest'
import type { ReadingInterpretation } from '../contracts/models.js'
import { makePrompt } from '../server/ai/context.js'
import type { Release } from '../server/catalog/load.js'
import { checkPackage, PartStream } from '../server/ai/validate.js'
import { reading } from './provider.js'

if (reading.kind !== 'reading') throw Error('reading fixture expected')
const shown = {
  ...reading,
  reading: {
    ...reading.reading, spread: { id: 'choice', version: '1' }, contentVersion: 'example-deck',
    version: 6, shown: 3, labels: ['旧家', '新家'],
    cards: [
      { id: 'lamp', name: '灯', positionId: 'focus', orientation: 'upright' as const, cues: [{ id: 'flame', text: '灯芯还亮着' }] },
      { id: 'door', name: '门', positionId: 'a-benefit', orientation: 'reversed' as const, cues: [{ id: 'hinge', text: '门半开' }] },
      { id: 'key', name: '钥匙', positionId: 'a-cost', orientation: 'upright' as const, cues: [{ id: 'tooth', text: '缺了一齿' }] },
    ],
  },
}
const release: Release = {
  version: 'example-deck',
  cards: [
    { id: 'lamp', name: '灯', alt: '', upright: '留一盏灯', reversed: '灯要灭了', cues: ['目录里的灯'] },
    { id: 'door', name: '门', alt: '', upright: '向前走', reversed: '犹豫', cues: ['目录里的门'] },
    { id: 'unseen', name: '椅', alt: '', upright: '未翻的牌义', reversed: '没看到', cues: ['未翻的画面'] },
  ],
  image: () => undefined,
}
const inspected = { text: '画面里门还半开。', refs: ['c1.q0'], sources: [] }
const revised = (id: string, revision: number, text: string): ReadingInterpretation => ({
  id, revision, contextRestricted: false, purpose: 'group', shown: 1, turn: 'private-turn',
  completed: { text, generatedAt: '2026-12-17', modelVersion: 'test', promptVersion: 'test' },
})

describe('reader voice', () => {
  it('projects actual labels, locked cues and just the oriented meaning from the matching release', () => {
    const input = makePrompt(shown, shown.allowed, () => release)
    const data = JSON.parse(input.payload).data
    expect(data.cards.map((card: { positionLabel: string }) => card.positionLabel)).toEqual(['中心关注点', '旧家 收获', '旧家 代价'])
    expect(data.cards[1]).toMatchObject({ orientation: 'reversed', editorialMeaning: '犹豫', cues: [{ ref: 'c1.q0', text: '门半开' }] })
    expect(input.payload).not.toMatch(/向前走|未翻的|目录里的|新家|private-turn/)
    expect(data.cards[2]).not.toHaveProperty('editorialMeaning')
    expect(makePrompt(shown, shown.allowed, () => ({ ...release, version: 'wrong-deck' })).payload).not.toContain('犹豫')
    expect(JSON.parse(makePrompt({ ...shown, reading: { ...shown.reading, spread: { id: 'choice', version: 'old' } } },
      shown.allowed).payload).data.cards[1]).not.toHaveProperty('positionLabel')
  })

  it('separates a new correction from prior lore and a later silent turn', () => {
    const corrected = {
      ...shown, prior: [revised('old', 2, '也许你早就想走了。'), revised('kept', 3, '灯还亮着。')],
      answers: [{ turn: 'private-previous', answer: '是因为搬家。', revision: 6, shown: 2, corrects: 'old' }],
    }
    const input = makePrompt(corrected, shown.allowed)
    const data = JSON.parse(input.payload).data
    expect(data).toMatchObject({ interaction: 'correction', answerRole: 'user_correction', answers: [{ role: 'user_correction', text: '是因为搬家。' }] })
    expect(input.payload).not.toMatch(/想走了|private-previous/)
    const silent = makePrompt({ ...corrected, reading: { ...corrected.reading, version: 7 } }, shown.allowed)
    expect(JSON.parse(silent.payload).data).toMatchObject({ interaction: 'silent', answers: [{ role: 'user_correction', text: '是因为搬家。' }] })
  })

  it('rejects a long or off-focus opening before publishing and still requires coverage', () => {
    const input = makePrompt(shown, shown.allowed)
    const pack = (parts: typeof inspected[]) => JSON.stringify({ stage: 'group', parts })
    const first = { ...inspected, refs: ['c0.q0'] }
    const last = { ...inspected, text: '钥匙缺了一齿。', refs: ['c2.q0'] }
    for (const parts of [
      [first, inspected, last],
      [{ ...inspected, text: '长'.repeat(121) + '。' }, first, last],
    ]) {
      const streamed = new PartStream(input).feed(pack(parts))
      expect(() => streamed.next()).toThrow()
      expect(() => checkPackage(pack(parts), input)).toThrow()
    }
    expect(() => checkPackage(pack([inspected, last]), input)).toThrow('missing evidence')
    expect(() => checkPackage(pack([inspected, { ...first, text: inspected.text }, last]), input)).toThrow('duplicate part')
    expect(checkPackage(pack([inspected, { ...first, text: '灯芯还亮着。' }, last]), input)).toHaveLength(3)
  })
})
