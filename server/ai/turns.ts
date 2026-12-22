import { spread, type SpreadId } from '../../contracts/catalog.js'
import type { ReadingView, TurnCommand } from '../../contracts/models.js'

export type Intent = 'none' | 'short' | 'synthesis' | 'initial' | 'followup'

export function intentFor(view: ReadingView, command: TurnCommand): Intent {
  const layout = spread(view.spread.id as SpreadId)
  if (command.action === 'stay') return command.answer?.trim() ? 'followup' : 'none'
  if (view.shown === layout.positions.length) return 'none'
  const shown = command.action === 'finish' ? layout.positions.length : view.shown + 1
  if (shown === layout.positions.length) return 'synthesis'
  return layout.groupEnds.includes(shown) ? 'short' : 'none'
}
