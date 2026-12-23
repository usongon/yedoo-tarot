/**
 * 核心领域模型与 API 读写模型。
 *
 * 覆盖牌局、reading、回合、每日一牌、解读任务与八字命盘等共享结构。
 */

import { FormatRegistry, Type, type Static } from '@sinclair/typebox'
import { TypeCompiler } from '@sinclair/typebox/compiler'

import { TurnTargetSchema } from './privacy.js'
import { SpreadIdSchema } from './catalog.js'

const id = Type.String({ minLength: 1 })
const text = Type.String()
const count = Type.Integer({ minimum: 0 })
const positive = Type.Integer({ minimum: 1 })
FormatRegistry.Set('date', value => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value + 'T00:00:00.000Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
})
const day = Type.String({ format: 'date' })
const timestamp = Type.String({ format: 'date-time' })
const closed = { additionalProperties: false } as const
const labels = Type.Array(text, { maxItems: 2 })

export const SpreadRefSchema = Type.Object({ id: id, version: id }, closed)
export const CardCueViewSchema = Type.Object({ id, text }, closed)
export const CardViewSchema = Type.Object({
  id,
  name: id,
  positionId: id,
  orientation: Type.Union([Type.Literal('upright'), Type.Literal('reversed')]),
  cues: Type.Array(CardCueViewSchema),
}, closed)

/**
 * 对外的 reading 视图。
 *
 * cards 长度必须等于 shown。客户端用 version 提交解读任务，用 turn 标识当前回合。
 */
export const ReadingViewSchema = Type.Object({
  id,
  version: positive,
  spread: SpreadRefSchema,
  shown: Type.Integer({ minimum: 0, maximum: 10 }),
  turn: id,
  cards: Type.Array(CardViewSchema, { maxItems: 10 }),
  question: Type.Union([text, Type.Null()]),
  labels,
  currentJobId: Type.Union([id, Type.Null()]),
  contentVersion: id,
}, {
  ...closed,
  allOf: Array.from({ length: 11 }, (_, shown) => ({
    if: { type: 'object', properties: { shown: { const: shown } } },
    then: { type: 'object', properties: { cards: { type: 'array', minItems: shown, maxItems: shown } } },
  })),
})

const readingValidator = TypeCompiler.Compile(ReadingViewSchema)
export function isReadingView(value: unknown): value is ReadingView {
  return readingValidator.Check(value) && value.shown === value.cards.length
}

export const StartInputSchema = Type.Object({
  spread: Type.Object({ id: SpreadIdSchema, version: id }, closed),
  question: Type.Optional(Type.String({ maxLength: 2000 })),
  labels: Type.Optional(Type.Array(Type.String({ maxLength: 80 }), { maxItems: 2 })),
}, closed)
/**
 * 开桌时返回 78 个不透明的 selectionId，客户端无法从中直接读取牌面。
 * 已揭示的 session 才返回 readingId，引导客户端恢复 reading。
 */
export const SessionViewSchema = Type.Union([
  Type.Object({
    sessionId: id,
    selectionIds: Type.Array(id, { uniqueItems: true, minItems: 78, maxItems: 78 }),
    expiresAt: timestamp,
  }, closed),
  Type.Object({ sessionId: id, readingId: id }, closed),
])
/** 翻牌输入：selectionIds 是按用户选择顺序；fill=true 表示由服务端补齐其余牌位；mode 决定直接合读或逐张。 */
export const RevealCommandSchema = Type.Object({
  save: Type.Optional(Type.Boolean()),
  selectionIds: Type.Array(id, { uniqueItems: true, maxItems: 10 }),
  fill: Type.Optional(Type.Boolean()),
  mode: Type.Optional(Type.Union([Type.Literal('stepwise'), Type.Literal('direct')])),
}, closed)
/** 服务端核对 turn 后执行 stay、next 或 finish。replyTo 指向回答的回合，corrects 指向待更正的解读。 */
export const TurnCommandSchema = Type.Object({
  save: Type.Optional(Type.Boolean()),
  turn: id,
  action: Type.Union([Type.Literal('stay'), Type.Literal('next'), Type.Literal('finish')]),
  corrects: Type.Optional(id),
  replyTo: Type.Optional(id),
  answer: Type.Optional(text),
}, closed)
export const TurnViewSchema = Type.Object({
  reading: ReadingViewSchema,
  answer: Type.Union([text, Type.Null()]),
  interpretation: Type.Union([
    Type.Literal('not_requested'), Type.Literal('pending'), Type.Literal('complete'), Type.Literal('failed'),
  ]),
}, closed)
export const DailyClaimSchema = Type.Object({ expectedDay: day, save: Type.Optional(Type.Boolean()) }, closed)
export const DailyDayParamsSchema = Type.Object({ day }, closed)
export const DailyClearSchema = Type.Object({ keepFace: Type.Boolean() }, closed)
export const DailyViewSchema = Type.Union([
  Type.Object({ shanghaiDay: day, reading: ReadingViewSchema }, closed),
  Type.Object({ shanghaiDay: day, face: Type.Pick(CardViewSchema, ['id', 'name', 'orientation'], closed) }, closed),
  Type.Object({ shanghaiDay: day, claimed: Type.Literal(true) }, closed),
])

const sex = Type.Union([Type.Literal('female'), Type.Literal('male')])
const birthDay = {
  year: Type.Integer({ minimum: 1900 }),
  month: Type.Integer({ minimum: 1, maximum: 12 }),
  day: Type.Integer({ minimum: 1, maximum: 31 }),
}
const dateFields = { ...birthDay, sex: Type.Optional(sex) }
const birthTime = Type.Union([
  Type.Object({
    precision: Type.Literal('minute'),
    hour: Type.Integer({ minimum: 0, maximum: 23 }),
    minute: Type.Integer({ minimum: 0, maximum: 59 }),
  }, closed),
  Type.Object({
    precision: Type.Literal('branch'),
    branch: Type.Integer({ minimum: 0, maximum: 11 }),
  }, closed),
  Type.Object({ precision: Type.Literal('unknown') }, closed),
])
export const BirthDateSchema = Type.Union([
  Type.Object({ calendar: Type.Literal('gregorian'), ...birthDay }, closed),
  Type.Object({ calendar: Type.Literal('lunar'), ...birthDay, leapMonth: Type.Boolean() }, closed),
])
export const ConvertedBirthDateSchema = Type.Object({
  gregorian: Type.Object(birthDay, closed),
  lunar: Type.Object({ ...birthDay, leapMonth: Type.Boolean() }, closed),
}, closed)

export const BirthInputSchema = Type.Union([
  Type.Object({ ...dateFields, calendar: Type.Literal('gregorian'), time: birthTime }, closed),
  Type.Object({ ...dateFields, calendar: Type.Literal('lunar'), leapMonth: Type.Boolean(), time: birthTime }, closed),
])

const pillar = Type.Object({
  stem: id,
  branch: id,
  tenGod: Type.Union([id, Type.Null()]),
  hiddenStems: Type.Array(Type.Object({ stem: id, tenGod: id }, closed)),
}, closed)
const elements = Type.Object({ wood: count, fire: count, earth: count, metal: count, water: count }, closed)
const currentLuck = Type.Union([
  Type.Object({ status: Type.Literal('before_start') }, closed),
  Type.Object({ status: Type.Literal('active'), index: count }, closed),
  Type.Object({ status: Type.Literal('outside_cycles') }, closed),
])
const chartResult = Type.Object({
  pillars: Type.Object({
    year: pillar, month: pillar, day: pillar, hour: Type.Union([pillar, Type.Null()]),
  }, closed),
  dayMaster: id,
  elements,
  knownCharacters: Type.Union([Type.Literal(6), Type.Literal(8)]),
  luckStart: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
  luckCycles: Type.Array(Type.Object({
    pillar, startAge: Type.Number({ minimum: 0 }),
    startDay: Type.Optional(day), endDay: Type.Optional(day),
  }, closed)),
  currentLuck: Type.Optional(currentLuck),
}, closed)
export const ChartFieldsSchema = Type.Object({
  referenceDay: day,
  algorithmVersion: id,
  rulesVersion: id,
  results: Type.Array(chartResult, { minItems: 1 }),
  uncertainties: Type.Array(text),
}, closed)

const followUpTurn = Type.Object({ question: text, parentJobId: id, contextRestricted: Type.Boolean() }, closed)
const readingFollowUp = Type.Object({ savedAnswerRevision: Type.Optional(positive), question: text, parentJobId: Type.Optional(id), corrects: Type.Optional(id), contextRestricted: Type.Boolean() }, closed)
/** 一次已经通过校验/封存的完整解读文本及其来源元数据；可被 reading/chart 快照复用。 */
export const CompletedTextSchema = Type.Object({
  text: Type.String({ minLength: 1, maxLength: 65535 }),
  generatedAt: day,
  modelVersion: id,
  promptVersion: id,
  sourceJobId: Type.Optional(id),
  followUp: Type.Optional(followUpTurn),
}, closed)
export type CompletedText = Static<typeof CompletedTextSchema>
export const ReadingInterpretationSchema = Type.Object({
  revision: Type.Optional(positive),
  id,
  turn: id,
  purpose: Type.Union([Type.Literal('group'), Type.Literal('final'), Type.Literal('follow_up')]),
  shown: positive,
  completed: CompletedTextSchema,
  contextRestricted: Type.Boolean(),
  followUp: Type.Optional(readingFollowUp),
}, closed)
export type ReadingInterpretation = Static<typeof ReadingInterpretationSchema>
export const ReadingRecoveryViewSchema = Type.Object({
  reading: ReadingViewSchema,
  answers: Type.Array(Type.Object({ turn: id, answer: text, revision: Type.Optional(positive), corrects: Type.Optional(id), shown: Type.Optional(positive) }, closed)),
  interpretations: Type.Optional(Type.Array(ReadingInterpretationSchema)),
}, closed)

/**
 * 八字命盘视图。
 *
 * 保存的是派生 ChartFields（四柱/大运/不确定性），不是原始出生输入；`sourceId` 指向被更正的源盘，
 * `version` 参与期望版本校验；`initial`/`followUps` 是已封存的解读文本。
 */
export const ChartViewSchema = Type.Object({
  ...ChartFieldsSchema.properties,
  chartId: id,
  version: Type.Integer({ minimum: 1 }),
  sourceId: Type.Union([id, Type.Null()]),
  initial: Type.Union([CompletedTextSchema, Type.Null()]),
  followUps: Type.Array(CompletedTextSchema),
}, closed)

/**
 * 解读任务按 purpose 和目标资源区分，每个分支都携带 expectedVersion。
 * 追问必须提供 answer。命盘追问必须提供 parentJobId，牌局追问是否需要它由服务端按进度判断。
 */
export const JobInputSchema = Type.Union([
  Type.Object({
    expectedVersion: positive, readingId: id,
    turn: id,
    purpose: Type.Union([Type.Literal('group'), Type.Literal('final')]),
  }, closed),
  Type.Object({ expectedVersion: positive, chartId: id, purpose: Type.Literal('initial') }, closed),
  Type.Object({
    expectedVersion: positive, readingId: id, turn: id, parentJobId: Type.Optional(id), purpose: Type.Literal('follow_up'), answer: text, corrects: Type.Optional(id),
  }, closed),
  Type.Object({ expectedVersion: positive, chartId: id, parentJobId: id, purpose: Type.Literal('follow_up'), answer: text }, closed),
])
const jobStatus = Type.Union([
  Type.Literal('queued'), Type.Literal('running'), Type.Literal('complete'),
  Type.Literal('failed'), Type.Literal('timed_out'), Type.Literal('cancelled'), Type.Literal('reconciling'),
])
const jobResult = Type.Object({ text, generatedAt: timestamp }, closed)
export const ErrorSchema = Type.Object({ code: id, message: text }, closed)
export const RevealConflictSchema = Type.Object({
  code: Type.Literal('conflict'),
  message: text,
  progress: Type.Object({
    readingId: id,
    version: positive,
    shown: Type.Integer({ minimum: 1, maximum: 10 }),
  }, closed),
}, closed)
export const JobAcceptedSchema = Type.Object({ jobId: id }, closed)
const delivery = {
  eventIds: Type.Optional(Type.Array(id, { maxItems: 128, uniqueItems: true })),
  ackTarget: Type.Optional(TurnTargetSchema),
}
/** 任务查询响应允许携带结构化错误。当前队列返回 null，客户端可通过状态和事件判断失败。 */
export const JobViewSchema = Type.Object({
  jobId: id,
  attempt: positive,
  status: jobStatus,
  result: Type.Union([jobResult, Type.Null()]),
  resourceVersion: Type.Optional(positive),
  chartId: Type.Optional(id),
  ...delivery,
  error: Type.Union([ErrorSchema, Type.Null()]),
}, closed)
const event = { attempt: positive, sequence: positive }
/** SSE 以 attempt:sequence 续传。section 携带分段，complete 携带最终结果，事件可附带记忆使用标识。 */
export const JobEventSchema = Type.Union([
  Type.Object({ ...event, type: Type.Literal('status'), status: jobStatus }, closed),
  Type.Object({ ...event, type: Type.Literal('section'), text, ...delivery }, closed),
  Type.Object({ ...event, type: Type.Literal('complete'), result: jobResult, ...delivery }, closed),
  Type.Object({ ...event, type: Type.Literal('error'), error: ErrorSchema }, closed),
])

export type SpreadRef = Readonly<Static<typeof SpreadRefSchema>>
export type CardCueView = Readonly<Static<typeof CardCueViewSchema>>
export type CardView = Readonly<Omit<Static<typeof CardViewSchema>, 'cues'>> & {
  readonly cues: readonly CardCueView[]
}
export type ReadingView = Readonly<Omit<Static<typeof ReadingViewSchema>, 'cards' | 'labels'>> & {
  readonly cards: readonly CardView[]
  readonly labels: readonly string[]
}
export type ReadingRecoveryView = Static<typeof ReadingRecoveryViewSchema>
export type StartInput = Static<typeof StartInputSchema>
export type SessionView = Static<typeof SessionViewSchema>
export type RevealCommand = Static<typeof RevealCommandSchema>
export type TurnCommand = Static<typeof TurnCommandSchema>
type DailyResponse = Static<typeof DailyViewSchema>
export type DailyView = Exclude<DailyResponse, { reading: object }> | { shanghaiDay: string; reading: ReadingView }
export type BirthInput = Static<typeof BirthInputSchema>
export type BirthDate = Static<typeof BirthDateSchema>
export type ChartView = Static<typeof ChartViewSchema>
export type ChartFields = Static<typeof ChartFieldsSchema>
export type JobInput = Static<typeof JobInputSchema>
export type JobView = Static<typeof JobViewSchema>
export type JobEvent = Static<typeof JobEventSchema>
export type ErrorView = Static<typeof ErrorSchema>
