/** 提供可推进的上海时钟和检查牌局公开字段的辅助函数。 */

import type { ReadingView } from '../contracts/public.js'

const shanghaiDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

export function makeShanghaiClock(start: string) {
  let instant = new Date(start).getTime()

  return {
    now: () => new Date(instant),
    day: () => shanghaiDay.format(instant),
    advance: (milliseconds: number) => {
      instant += milliseconds
    },
  }
}

export function observeProjection(view: ReadingView) {
  const json = JSON.stringify(view)
  const privateKeys = ['ownerId', 'privateNote', 'internalTag'].filter(
    (key) => json.includes(JSON.stringify(key) + ':'),
  )

  return {
    names: view.cards.map((card) => card.name),
    hiddenLeak: ['secret-third', '星币王后', 'pentacles.queen'].some(
      (value) => json.includes(value),
    ),
    privateKeys,
  }
}
