/** 构造用于校验测试的牌组清单和示例资源描述。 */

import { createHash } from 'node:crypto'
import { cardIdentities, releaseWidths, type DeckManifest } from '../deck/schema.js'

function asset(path: string) {
  return { path, hash: createHash('sha256').update(path).digest('hex') }
}

export function fixtureDeck(approved = false): DeckManifest {
  function artwork(id: string) {
    return {
      source: 'original' as const,
      master: asset(`masters/${id}.png`),
      variants: releaseWidths.map(width => ({ width, ...asset(`images/${id}-${width}.webp`) })),
    }
  }
  function review(hash: string) {
    return { reviewer: 'Synthetic reviewer', date: '2026-01-01', hash }
  }
  const back = artwork('back')
  return {
    version: 'synthetic-1',
    cards: cardIdentities.map(card => {
      const front = artwork(card.id)
      return {
        ...card, version: '1', upright: 'Synthetic upright', reversed: 'Synthetic reversed',
        source: approved ? 'original' : null,
        artwork: approved ? front : null,
        frontHash: approved ? front.master.hash : null,
        cues: approved ? [{ label: 'Synthetic detail', x: 0.5, y: 0.5 }] : [],
        alt: approved ? 'Synthetic alt' : '',
        review: approved ? { ...review(front.master.hash), version: '1' } : null,
      }
    }),
    back: approved ? { id: 'back', artwork: back, review: review(back.master.hash) } : null,
  }
}
