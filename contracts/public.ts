/**
 * 为不同用途的字符串 ID 命名，并集中导出牌局视图类型。这些别名在类型系统中可以互换。
 */

export type ActorId = string
export type ReadingId = string
export type TurnId = string

export type { CardCueView, CardView, ReadingView, SpreadRef } from './models.js'
