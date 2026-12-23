/** 核对 78 张牌的身份与顺序，并验证牌组缺陷对应的错误分类。 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { cardIdentities, verifyDeck } from '../deck/schema.js'
import { checkRelease } from '../tools/check-deck.js'
import { importDeck } from '../tools/import-deck.js'
import { fixtureDeck } from './deckFixtures.js'

describe('B01', () => {
  test('registers 78 unique fronts in the four suits and majors', () => {
    const deck = fixtureDeck()
    const counts = ['major', 'wands', 'cups', 'swords', 'pentacles']
      .map(suit => deck.cards.filter(card => card.suit === suit).length)
    expect(counts).toEqual([22, 14, 14, 14, 14])
    expect(new Set(deck.cards.map(card => card.id)).size).toBe(78)
    expect(verifyDeck(deck, 'editorial')).toEqual([])
    expect(verifyDeck(deck, 'release')).not.toEqual([])
  })

  test('uses the fixed VIII, XI and court identities', () => {
    const names = new Map(cardIdentities.map(card => [card.id, card.name]))
    expect(names.get('major.08')).toBe('力量')
    expect(names.get('major.11')).toBe('正义')
    expect(names.get('wands.page')).toBe('权杖侍从')
    expect(names.get('cups.knight')).toBe('圣杯骑士')
    expect(names.get('pentacles.queen')).toBe('星币王后')
    expect(names.get('swords.king')).toBe('宝剑国王')
  })

  test('rejects eight defects by their specific issue code', () => {
    expect(verifyDeck(fixtureDeck(true), 'release')).toEqual([])
    const cases = [
      ['missing-card', (d: ReturnType<typeof fixtureDeck>) => { d.cards.pop() }],
      ['duplicate-id', d => { d.cards[1]!.id = d.cards[0]!.id }],
      ['duplicate-image', d => { d.cards[1]!.frontHash = d.cards[0]!.frontHash }],
      ['identity', d => { d.cards[0]!.suit = 'cups' }],
      ['review', d => { d.cards[0]!.review = null }],
      ['meaning', d => { d.cards[0]!.upright = '' }],
      ['cue', d => { d.cards[0]!.cues = [{ label: 'Synthetic detail', x: -1, y: 0 }] }],
      ['source', d => { d.cards[0]!.source = 'legacy-scan' }],
    ] satisfies [string, (d: ReturnType<typeof fixtureDeck>) => void][]
    for (const [code, mutate] of cases) {
      const deck = fixtureDeck(true)
      mutate(deck)
      expect(verifyDeck(deck, 'release').map(issue => issue.code)).toContain(code)
    }
  })

  test('imports the editorial table without promoting art notes to cues', () => {
    const register = fixtureDeck().cards.map(card =>
      `| ${card.id} | ${card.name} | Draft art note | ${card.upright} | ${card.reversed} | Draft question |`,
    ).join('\n')
    const deck = importDeck(register)
    expect(verifyDeck(deck, 'editorial')).toEqual([])
    expect(deck.cards.every(card => card.review === null && card.cues.length === 0)).toBe(true)
    expect(() => importDeck(register.replace('major.08', 'major.11'))).toThrow()
  })

  test('requires release files with matching hashes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'night-ferry-b01-'))
    try {
      const deck = fixtureDeck(true)
      const fileSets = [...deck.cards.map(card => card.artwork!), deck.back!.artwork]
      await mkdir(join(root, 'masters'))
      await mkdir(join(root, 'images'))
      for (const { master, variants } of fileSets) {
        for (const file of [master, ...variants]) await writeFile(join(root, file.path), file.path)
      }

      expect(await checkRelease(deck, root)).toEqual([])
      await rm(join(root, fileSets[0]!.variants[0]!.path))
      await writeFile(join(root, deck.back!.artwork.master.path), 'wrong file')
      expect(await checkRelease(deck, root)).toEqual([
        { code: 'asset-file', id: 'major.00' },
        { code: 'asset-hash', id: 'back' },
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('rejects an old review and a back that shares a front image', () => {
    const deck = fixtureDeck(true)
    deck.cards[0]!.version = 'synthetic-2'
    deck.back!.artwork = deck.cards[1]!.artwork!
    expect(verifyDeck(deck, 'release')).toEqual(expect.arrayContaining([
      { code: 'review', id: 'major.00' },
      { code: 'duplicate-image', id: 'back' },
    ]))
  })
})
