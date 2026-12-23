/**
 * reading 的可见视图投影。
 *
 * `publicReading` 只返回已翻开的牌（shown）与公开 reading 字段；私有快照/未翻开牌不进入响应。
 */

import type {
  ActorId, CardView, ReadingId, SpreadRef, TurnId,
} from '../../contracts/public.js'

/** 服务端内部 reading 视图；包含未翻开的牌、所有权和任务链接，绝不能直接序列化给客户端。 */
export interface PrivateReading {
  readonly id: ReadingId
  readonly version: number
  readonly spread: SpreadRef
  readonly turn: TurnId
  readonly cards: readonly CardView[]
  readonly question: string | null
  readonly labels: readonly string[]
  readonly currentJobId: string | null
  readonly contentVersion: string
  readonly ownerId: ActorId
}

/**
 * 按 shown 截取可见牌面，保留当前任务 ID，省略 ownerId 等内部字段。
 * 显式挑选响应字段，避免扩展内部快照时意外暴露新字段。
 */
export function publicReading(snapshot: PrivateReading, shown: number) {
  if (!Number.isInteger(shown) || shown < 0 || shown > snapshot.cards.length) {
    throw new RangeError('Revealed card count is outside the reading')
  }

  return {
    id: snapshot.id,
    version: snapshot.version,
    spread: {
      id: snapshot.spread.id,
      version: snapshot.spread.version,
    },
    shown,
    turn: snapshot.turn,
    cards: snapshot.cards.slice(0, shown).map((card) => ({
      id: card.id,
      name: card.name,
      positionId: card.positionId,
      orientation: card.orientation,
      cues: card.cues.map((cue) => ({ id: cue.id, text: cue.text })),
    })),
    question: snapshot.question,
    labels: Array.from(snapshot.labels),
    currentJobId: snapshot.currentJobId,
    contentVersion: snapshot.contentVersion,
  }
}
