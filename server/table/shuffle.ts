import { createHmac } from 'node:crypto'
import { cardIdentities } from '../../deck/schema.js'
import type { CardView } from '../../contracts/models.js'

export interface DeckChoice {
  readonly selectionId: string
  readonly cardId: string
  readonly orientation: CardView['orientation']
}

export function deriveChoices(key: Buffer, keyVersion: string, sessionId: string): DeckChoice[] {
  if (key.length < 32) throw new TypeError('Session keys require at least 32 bytes')
  const root = createHmac('sha256', key)
    .update(JSON.stringify(['night-ferry:session:v1', keyVersion, sessionId])).digest()
  const derive = (domain: string, counter: number) =>
    createHmac('sha256', root).update(domain + ':' + counter).digest()

  const deck = cardIdentities.slice()
  let counter = 0
  for (let index = deck.length - 1; index > 0; index--) {
    const size = index + 1
    const limit = 2 ** 32 - (2 ** 32 % size)
    let sample: number
    do {
      sample = derive('shuffle', counter++).readUInt32BE()
    } while (sample >= limit)
    const other = sample % size
    const card = deck[index]!
    deck[index] = deck[other]!
    deck[other] = card
  }
  return deck.map((card, index) => ({
    selectionId: derive('selection', index).toString('base64url'),
    cardId: card.id,
    orientation: (derive('orientation', index)[0]! & 1) === 0 ? 'upright' : 'reversed',
  }))
}
