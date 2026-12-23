/**
 * 解读上下文与模型输入拼装。
 *
 * 按任务类型选取牌局或命盘信息、问题、历史解读和允许使用的摘录，生成模型请求内容。
 */

import { spread, type SpreadId } from '../../contracts/catalog.js'
import type { Release } from '../catalog/load.js'
import { usableInterpretations } from './prompts.js'
import { Value } from '@sinclair/typebox/value'
import { ChartFieldsSchema } from '../../contracts/models.js'
import { chartGuide } from '../../contracts/chart-guide.js'
import { cleanChartText, completeChartExcerpt } from './chart-text.js'
import type { JobContext } from '../jobs/recovery.js'
import type { AllowedContext } from '../privacy/memory.js'

/** 模型输入包含序列化的 payload，以及供输出校验使用的证据与来源映射。 */
export interface ModelInput {
  stage: JobContext['purpose']
  payload: string
  evidence: Map<string, { group: string }>
  sources: Map<string, string | undefined>
  chart?: true
  tarot?: { openingGroups: string[] }
}

/** 按牌义版本查找发布内容。版本不匹配时跳过该版本的额外牌义文案。 */
export type ResolveReaderRelease = (version: string) => Release | undefined

/**
 * 组装一次解读的模型输入。
 *
 * 调用方负责筛选可用的摘录和记忆。命盘初读不附带这些内容，其他场景用临时编号引用。
 * 序列化时检查字符串与整体长度，缺少可引用的证据也会拒绝请求。
 */
export function makePrompt(job: JobContext, context: AllowedContext, resolveRelease?: ResolveReaderRelease): ModelInput {
  const evidence: ModelInput['evidence'] = new Map()
  const sources: ModelInput['sources'] = new Map()
  const lines = job.kind === 'chart' && job.purpose === 'initial' ? [] :
    [...context.quotes, ...context.memories].map((line, i) => {
      const ref = 's' + i
      sources.set(ref, line.eventId)
      return { ref, text: line.text }
    })
  let data
  let tarot: ModelInput['tarot']
  if (job.kind === 'reading') {
    if (job.reading.cards.length !== job.reading.shown || job.reading.cards.some(card => !card.cues.length)) {
      throw Error('incomplete revealed evidence')
    }
    const layout = spread(job.reading.spread.id as SpreadId | 'daily')
    const lockedLayout = layout?.version === job.reading.spread.version ? layout : undefined
    const release = resolveRelease?.(job.reading.contentVersion)
    const editorialCards = release?.version === job.reading.contentVersion ? release.cards : []
    const shown = job.reading.shown
    const previousGroup = lockedLayout?.groupEnds.filter(end => end < shown).at(-1) ?? 0
    const openingStart = job.purpose === 'group' ? previousGroup : shown - 1
    const focusOpening = lockedLayout && (job.purpose === 'group' ||
      job.purpose === 'final' && lockedLayout.id !== 'cross')
    const openingCards = focusOpening ? job.reading.cards.slice(openingStart) : []
    const openingGroups = openingCards.map((_, i) => 'c' + (openingStart + i))
    tarot = { openingGroups }

    const cards = job.reading.cards.map((card, i) => {
      const position = lockedLayout?.positions.find(position => position.id === card.positionId)
      const choiceSide = lockedLayout?.id === 'choice' ? /^[ab](?=-)/.exec(card.positionId)?.[0] : undefined
      const positionLabel = choiceSide
        ? position?.label.replace(/^[AB]/, letter => job.reading.labels[choiceSide === 'a' ? 0 : 1]?.trim() || letter)
        : position?.label
      const editorial = editorialCards.find(item => item.id === card.id && item.name === card.name)
      return {
        name: card.name, position: card.positionId, positionLabel, orientation: card.orientation,
        editorialMeaning: editorial?.[card.orientation],
        cues: card.cues.map((cue, j) => {
          const ref = 'c' + i + '.q' + j
          evidence.set(ref, { group: 'c' + i })
          return { ref, text: cue.text }
        })
      }
    })
    const prior = usableInterpretations(job.prior, job.answers, job.corrects).map(item => {
      const staged = item.followUp?.savedAnswerRevision !== undefined &&
        job.answers.some(a => a.revision === item.followUp!.savedAnswerRevision)
      return { role: 'interpretation', revision: item.revision, shown: item.shown, date: item.completed.generatedAt,
        questionRole: !staged && item.followUp?.corrects ? 'user_correction' : undefined,
        question: staged ? undefined : item.followUp?.question, text: item.completed.text }
    })
    const latest = job.answers.at(-1)
    const currentAnswer = latest?.revision === job.reading.version ? latest : undefined
    const alreadySaved = job.purpose === 'follow_up' && currentAnswer?.answer === job.answer && currentAnswer !== undefined
    const currentCorrection = job.corrects || (job.purpose === 'follow_up' && !alreadySaved ? undefined : currentAnswer?.corrects)
    const interaction = currentCorrection ? 'correction' : currentAnswer || job.answer?.trim() ? 'reply' : 'silent'
    const answers = (alreadySaved ? job.answers.slice(0, -1) : job.answers).map(a => ({
      text: a.answer, revision: a.revision, shown: a.shown, role: a.corrects ? 'user_correction' : 'user'
    }))
    data = {
      ...(job.followUpDay && { followUpDay: job.followUpDay }),
      ...(currentCorrection && { answerRole: 'user_correction' }),
      ...(job.dailyDay && { dailyDay: job.dailyDay }),
      spread: job.reading.spread.id, shown, cards, question: job.reading.question,
      openingPositions: openingCards.map(card => card.positionId),
      interaction, answers, prior, answer: job.answer
    }
  } else {
    if (!Value.Check(ChartFieldsSchema, job.fields)) throw Error('invalid chart fields')
    const fields = job.fields
    const guide = chartGuide(fields)
    const periods = guide.periods.map(({ key, label, pillar, tenGod, startDay, endDay }) =>
      ({ key, label, pillar, tenGod, startDay, endDay }))
    const results = fields.results.map((result, i) => {
      const group = 'r' + i
      const entries = {
        ...result,
        luckCycles: result.luckCycles.length ? {
          count: result.luckCycles.length,
          nearby: result.luckCycles.filter(cycle => periods.some(period => cycle.startDay === period.startDay &&
            cycle.endDay === period.endDay && cycle.pillar.stem + cycle.pillar.branch === period.pillar)).map(cycle => ({
              ...cycle, pillar: { stem: cycle.pillar.stem, branch: cycle.pillar.branch, tenGod: cycle.pillar.tenGod }
            }))
        } : [],
        pillars: undefined,
        ...result.pillars
      }
      return Object.entries(entries).filter(([, value]) => value != null && !(Array.isArray(value) && !value.length)).map(([key, value]) => {
        const ref = group + '.' + key
        evidence.set(ref, { group })
        return { ref, field: key, value }
      })
    })
    data = {
      results, sexUsed: guide.sexUsed, periods, referenceDay: fields.referenceDay, rulesVersion: fields.rulesVersion, algorithmVersion: fields.algorithmVersion,
      uncertainties: fields.uncertainties, ...(job.purpose === 'follow_up' ? {
        initial: job.initial && completeChartExcerpt(cleanChartText(job.initial.text), 600),
        prior: job.prior?.slice(-2).map(p => ({
          question: p.question.length <= 500 ? p.question : completeChartExcerpt(p.question, 500),
          text: completeChartExcerpt(cleanChartText(p.response.text), 450)
        })), answer: job.answer
      } : {})
    }
  }
  const payload = JSON.stringify({ stage: job.purpose, data, lines }, (_key, value: unknown) => {
    if (typeof value === 'string' && value.length > 65535) throw Error('input too long')
    return value
  })
  if (payload.length > 131072 || !evidence.size) throw Error('invalid evidence')
  return { stage: job.purpose, payload, evidence, sources, ...(tarot && { tarot }), ...(job.kind === 'chart' && { chart: true }) }
}
