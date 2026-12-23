/**
 * 服务端确定性洗牌。
 *
 * 由密钥、密钥版本和会话 ID 派生牌序、选择标识与正逆位，同一会话可按需重算。
 */

import { createHmac } from 'node:crypto'
import { cardIdentities } from '../../deck/schema.js'
import type { CardView } from '../../contracts/models.js'

/** 一张牌在某 session 中的选择/朝向结果；`selectionId` 是客户端可见的不透明 token。 */
export interface DeckChoice {
  readonly selectionId: string
  readonly cardId: string
  readonly orientation: CardView['orientation']
}

/**
 * 从 session 密钥与 sessionId 确定性派生整副 78 张牌。
 *
 * 先用 HMAC 根值初始化，再对固定牌序做带拒绝采样的 Fisher–Yates（避免 2^32 取模偏差）；
 * 同一个 (key, keyVersion, sessionId) 始终得到同一牌序、selectionId 与正逆位，不依赖持久化 deck。
 */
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
