/**
 * 由计算后的命盘派生的阅读指引文案。
 *
 * 只做确定性文本选择，不访问网络、不写数据库。
 */

import type { ChartFields } from './models.js'

const stages = [
  { key: 'past', label: '回望', offset: -1 },
  { key: 'present', label: '当下', offset: 0 },
  { key: 'future', label: '往后', offset: 1 },
] as const

type Stage = (typeof stages)[number]
type Period = Pick<Stage, 'key' | 'label'> & {
  pillar: string
  tenGod: string
  startDay: string
  endDay: string
  text: string
}

const advice = {
  比肩: {
    past: '回望这步运，哪件事你是受同辈鼓舞才敢试，又有哪些决定，是独自做主之后心里才踏实的？',
    present: '比肩这步运较利自立，也容易把争一口气当成志气。若大家轮流劝你改主意，可以自己定方向，先试一步。若只是见不得别人走在前头，缓一晚再开口。',
    future: '往后若遇到兴趣相投、各有本事的人，适合并肩各做一块。若两人都想说了算，先看看能不能轮流做主。',
  },
  劫财: {
    past: '回望这步运，有没有哪扇门是熟人替你打开的？后来谈到谁垫钱、谁多担一点，你们当时的分工还能不能照旧？',
    present: '劫财这步运，机会常和人情一起到，得失也容易缠在一起。若对方开口就是「咱俩还计较什么」，先把谁出什么、退出时怎么算说清楚。',
    future: '往后若有朋友邀你合伙或互相照应，可以先做一件说得清来去的小事。能自在地谈钱、谈分工，才有相处长久的余地。',
  },
  食神: {
    past: '回头找找，哪段日子你做饭、画画或练一门手艺时容易忘了时间？那份自在，有没有也让你和身边的人亲近一点？',
    present: '食神这步运利于养出手感，心里松一点，才容易做出有滋味的东西。若你总愿意回去再做一次，可以给这件事留一顿饭的工夫，慢慢做熟。',
    future: '若有一件拿手的小事总有人惦记，可以找个机会做给大家尝尝或看看。若一算报酬便失了兴致，也可以只留作自己的乐趣。',
  },
  伤官: {
    past: '有没有哪回你一句话点出了大家都嫌麻烦的事？回想看看，那次让人愿意听下去的是你看得准，还是你说话的方式？',
    present: '伤官这步运利表达，也容易话赶在分寸前头。若家里或课堂上总为同一件事拌嘴，先说自己哪里为难，再拿一个能试的办法出来。',
    future: '若往后有机会把自己的见解写出来、讲出来，挑一个你真看出了门道的题目。批评别人之前，先看看自己的办法能不能站得住。',
  },
  偏财: {
    past: '回想从饭桌、旧友或路上偶遇得来的消息，有没有哪条真给你多开了一扇门？你当时凭什么看出它值得多问一句？',
    present: '偏财这步运贵在眼界活，几路消息一起来也容易眼花。熟人转来一桩机会时，先问清谁真的需要、答应了要占你多少时间，再考虑赴约。',
    future: '往后若总有不同的人为同一类事来找你，那里可能有伸展的余地。可以先接一件力所能及的，看看这路缘分能不能续上。',
  },
  正财: {
    past: '回头看看，有没有一笔钱是慢慢攒下来的，后来刚好让你心里有底？那时是少了哪种花销，还是多了一项踏实的进项？',
    present: '正财这步运重在收支有凭，细水长流更容易落到实处。若手头总被同一种零碎开销掏空，翻翻最近一个月的账，看看哪一笔可以提前留出来。',
    future: '若往后收入和家中开销渐渐有了常数，可以把经常漏算的那项单独留出。遇到要长久承担的支出，先看平常月份是否也接得住。',
  },
  七杀: {
    past: '回想一件当时躲不开的难事，你最先稳住的是哪一处？是自己扛过去的，还是有人在紧要关头搭了一把手？',
    present: '七杀这步运利在难处练出胆量，也考验进退。若几头都催你当场答应，先挑出真正等不得的一件，再弄清遇上卡壳能请谁出手。',
    future: '若有机会去试一件以前会绕开的难事，可以先问清手里有多少余地。有人可商量、出了岔子能退一步，这股压力才更容易磨出本事。',
  },
  正官: {
    past: '回想第一次被老师、长辈或伙伴托付一件正事。那时哪条规矩让你心里有数，又有哪份责任是你默默多担下来的？',
    present: '正官这步运，责任讲得明白，才好把名分坐实。若家里或团体里的事渐渐都来问你，先说清哪些你答应照管、哪些得大家轮流来。',
    future: '往后若有人请你当教练、带队或多担一份家事，可以先把说了算的范围谈好。名分和责任合得来，这份信任才容易守长久。',
  },
  偏印: {
    past: '回望学得最费劲的时候，有没有哪回是换了本冷门的书、一个老师或一种练法，原先绕不过去的地方忽然通了？',
    present: '偏印这步运利于另寻门径，也容易钻进自己的想法里。若照着现成办法练了几回仍卡在原处，可以换一个来源试试，再拿同一道题验一验。',
    future: '若一种旁门的学问接连解开手上几个难题，值得留点心力追下去。也可隔一阵找人讲一遍，看看哪些只是自己觉得有意思，哪些旁人也听得懂。',
  },
  正印: {
    past: '过去有没有谁肯教你一门手艺、陪你把书读下去，或在你心慌时先让你站稳？那时候你真正学会的是什么？',
    present: '正印这步运利于受教、养底子，遇事也容易等别人替自己拿主意。若同一个地方总要人帮你收拾，学完先自己重做一遍，需要时再请对方点拨。',
    future: '往后若碰到肯把门道慢慢讲给你听的人，值得跟着多学一阵。等到自己能独立做成，也可以顺手拉一把后来的人，把这份助力续下去。',
  },
} satisfies Record<string, Record<Stage['key'], string>>

function isDay(day: string | undefined): day is string {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false
  const date = new Date(day + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day
}

type Cycle = ChartFields['results'][number]['luckCycles'][number]

function hasDates(cycle: Cycle | undefined): cycle is Cycle & { startDay: string; endDay: string } {
  return isDay(cycle?.startDay) && isDay(cycle.endDay) && cycle.startDay < cycle.endDay
}

function isDecade(cycle: Cycle | undefined): cycle is Cycle & { startDay: string; endDay: string } {
  if (!hasDates(cycle)) return false
  const { startDay, endDay } = cycle
  const startMonthDay = startDay.slice(4)
  const endMonthDay = endDay.slice(4)
  const leapAdjustment = /^-02-2[89]$/
  return Number(endDay.slice(0, 4)) - Number(startDay.slice(0, 4)) === 10
    && (startMonthDay === endMonthDay || (leapAdjustment.test(startMonthDay) && leapAdjustment.test(endMonthDay)))
}

export function chartGuide(fields: ChartFields): { sexUsed: boolean; periods: Period[] } {
  const result = fields.results[0]
  if (fields.results.length !== 1 || !result) return { sexUsed: false, periods: [] }
  const { currentLuck, luckStart, luckCycles } = result
  const sexUsed = fields.rulesVersion === 'beijing-civil-v1'
    && typeof luckStart === 'number' && Number.isFinite(luckStart) && luckStart >= 0
    && luckCycles.length > 0 && !fields.uncertainties.includes('luck_start_undetermined')

  const { referenceDay } = fields
  if (!sexUsed || !isDay(referenceDay) || currentLuck?.status !== 'active') return { sexUsed, periods: [] }

  const current = luckCycles[currentLuck.index]
  if (!isDecade(current) || !(current.startDay <= referenceDay && referenceDay < current.endDay)) {
    return { sexUsed, periods: [] }
  }
  if (luckCycles.some((cycle, index) => index !== currentLuck.index && hasDates(cycle)
    && cycle.startDay <= referenceDay && referenceDay < cycle.endDay)) return { sexUsed, periods: [] }

  const periods = stages.flatMap(({ key, label, offset }): Period[] => {
    const cycle = luckCycles[currentLuck.index + offset]
    if (!isDecade(cycle)) return []
    if (offset === -1 && cycle.endDay !== current.startDay) return []
    if (offset === 1 && cycle.startDay !== current.endDay) return []

    const { stem, branch, tenGod } = cycle.pillar
    const adviceKey = tenGod === '偏官' ? '七杀' : tenGod
    if (!tenGod || !adviceKey || !Object.hasOwn(advice, adviceKey)
      || !/^[甲乙丙丁戊己庚辛壬癸]$/.test(stem) || !/^[子丑寅卯辰巳午未申酉戌亥]$/.test(branch)) return []
    return [{
      key, label, pillar: stem + branch, tenGod, startDay: cycle.startDay, endDay: cycle.endDay,
      text: advice[adviceKey as keyof typeof advice][key],
    }]
  })

  return { sexUsed, periods: periods.some(period => period.key === 'present') ? periods : [] }
}
