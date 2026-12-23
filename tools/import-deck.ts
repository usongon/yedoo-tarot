/**
 * 从 Markdown 牌组登记表导入卡牌元数据。
 *
 * 解析登记表后生成 JSON 清单，供后续牌组校验使用。
 */

import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { cardIdentities, verifyDeck, type DeckManifest } from '../deck/schema.js'

export function importDeck(register: string): DeckManifest {
  const rows = new Map<string, string[]>()
  for (const line of register.split(/\r?\n/)) {
    const row = line.split('|').slice(1, -1).map(cell => cell.trim())
    const id = row[0]
    if (!id || !/^(major|wands|cups|swords|pentacles)\./.test(id)) continue
    if (row.length !== 6 || rows.has(id)) throw new Error(`Invalid register row for ${id}`)
    rows.set(id, row)
  }
  if (rows.size !== cardIdentities.length) throw new Error('Invalid register card count')
  const deck: DeckManifest = {
    version: 'draft-1',
    back: null,
    cards: cardIdentities.map(identity => {
      const row = rows.get(identity.id)
      if (!row || row[1] !== identity.name) throw new Error(`Invalid register identity for ${identity.id}`)
      return {
        ...identity, version: 'draft-1', source: null, frontHash: null, artwork: null,
        cues: [], upright: row[3]!, reversed: row[4]!, alt: '', review: null,
      }
    }),
  }
  if (verifyDeck(deck, 'editorial').length) throw new Error('Invalid editorial deck')
  return deck
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [input, output = 'deck/cards.json', ...extra] = process.argv.slice(2)
    if (!input || extra.length) throw new Error('Usage: deck:import <editorial-register> [output-json]')
    const deck = importDeck(await readFile(input, 'utf8'))
    await writeFile(output, JSON.stringify(deck, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    console.log(`Imported ${deck.cards.length} editorial entries.`)
  } catch (error) {
    console.error('Editorial import failed.', error instanceof Error ? error.message : '')
    process.exitCode = 1
  }
}
