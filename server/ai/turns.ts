/**
 * 从 reading 状态推导本轮解读意图。
 *
 * 根据当前进度、牌阵分组和回合指令判断是否需要短读、合读或追问。
 */

import { spread, type SpreadId } from '../../contracts/catalog.js'
import type { ReadingView, TurnCommand } from '../../contracts/models.js'

/** 模型路由使用的意图集合。initial 由命盘初读任务使用。 */
export type Intent = 'none' | 'short' | 'synthesis' | 'initial' | 'followup'

/**
 * 根据当前 reading 进度与用户动作推导 intent。
 *
 * stay 带非空回答时触发追问。推进到末张触发合读，到其他分组边界触发短读。
 */
export function intentFor(view: ReadingView, command: TurnCommand): Intent {
  const layout = spread(view.spread.id as SpreadId)
  if (command.action === 'stay') return command.answer?.trim() ? 'followup' : 'none'
  if (view.shown === layout.positions.length) return 'none'
  const shown = command.action === 'finish' ? layout.positions.length : view.shown + 1
  if (shown === layout.positions.length) return 'synthesis'
  return layout.groupEnds.includes(shown) ? 'short' : 'none'
}
