/**
 * API 路由总表与路径/请求/响应 schema。
 *
 * 服务端用这些路径和 schema 注册路由。身份和资源权限由请求钩子与各处理函数检查。
 */

import { GrantViewSchema, RedeemInputSchema } from './grants.js'
import { DeletionScopeSchema, EraseInputSchema, EraseReceiptSchema, EraseRefSchema } from './erasure.js'
import {
  JournalEditSchema, JournalSyncSchema, JournalViewSchema, LocalWithdrawalSchema, MemoryEditSchema,
  MemorySyncSchema, MemoryViewSchema, PrivacyDeleteSchema, ShareQuotesSchema, ShareResultSchema, TurnTargetSchema,
} from './privacy.js'
import { Type, type Static, type TSchema } from '@sinclair/typebox'

import { ChartReceiptSchema, GuestReadingSchema, PromotionInputSchema, PromotionPreviewSchema, SaveInputSchema, SaveResultSchema, SnapshotSchema } from './history.js'
import { CatalogSchema } from './catalog.js'
import {
  BirthDateSchema, BirthInputSchema, ConvertedBirthDateSchema, ChartViewSchema, DailyClaimSchema, DailyClearSchema, DailyDayParamsSchema, DailyViewSchema, ErrorSchema, JobAcceptedSchema, JobEventSchema,
  JobInputSchema, JobViewSchema, ReadingRecoveryViewSchema, ReadingViewSchema, RevealCommandSchema, RevealConflictSchema, SessionViewSchema,
  StartInputSchema, TurnCommandSchema, TurnViewSchema,
} from './models.js'

/** 业务 API 的路径前缀。牌图等发布资源使用独立路径。 */
export const apiPrefix = '/api/v1'
/** 无请求体的 POST 使用空对象 schema，避免 Fastify 接受任意额外字段。 */
export const emptyBody = Type.Object({}, { additionalProperties: false })
/** 引用此 schema 的路由要求非空幂等键。键的生成与复用由客户端决定。 */
export const idempotencyHeaders = Type.Object({
  'idempotency-key': Type.String({ minLength: 1 }),
})
/** 路径参数只要求非空字符串，具体资源的访问权限由服务端检查。 */
export const idParams = Type.Object({ id: Type.String({ minLength: 1 }) }, { additionalProperties: false })
/** SSE 续传游标 `attempt:sequence`；客户端只在已收到过事件时发送。 */
export const eventHeaders = Type.Object({
  'last-event-id': Type.Optional(Type.String({ pattern: '^[1-9][0-9]*:[1-9][0-9]*$' })),
})

// 响应错误码按路由能力分组：读多 404/410/429，写再加 409/422，会话路由再加 401/403。
const readErrors = { 404: ErrorSchema, 410: ErrorSchema, 429: ErrorSchema, 500: ErrorSchema }
const writeErrors = { ...readErrors, 409: ErrorSchema, 422: ErrorSchema }
const sessionErrors = { ...writeErrors, 401: ErrorSchema, 403: ErrorSchema }
const catalogErrors = { 404: ErrorSchema, 429: ErrorSchema, 500: ErrorSchema }

const actorView = Type.Union([
  Type.Object({ id: Type.String(), kind: Type.Literal('guest'), roles: Type.Tuple([]) }, { additionalProperties: false }),
  Type.Object({ id: Type.String(), kind: Type.Literal('account'), roles: Type.Tuple([Type.Literal('account')]) }, { additionalProperties: false }),
])
const authErrors = { 401: ErrorSchema, 403: ErrorSchema, 500: ErrorSchema }

const challengeErrors = { ...authErrors, 409: ErrorSchema, 422: ErrorSchema, 429: ErrorSchema, 503: ErrorSchema }
const verification = Type.Object({
  id: Type.String({ pattern: '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$' }),
  code: Type.String({ pattern: '^[0-9]{6}$' }),
}, { additionalProperties: false })

export const ClaimChoiceSchema = Type.Object({
  sessionId: Type.Optional(Type.String({ format: 'uuid' })),
  selected: Type.Optional(Type.Array(Type.Union([GuestReadingSchema, ChartReceiptSchema]), { maxItems: 50 })),
}, { additionalProperties: false })

const CapabilitiesSchema = Type.Object({
  login: Type.Object({ email: Type.Boolean(), sms: Type.Boolean() }, { additionalProperties: false }),
  ai: Type.Boolean(),
}, { additionalProperties: false })

/**
 * 路由定义也是 OpenAPI 文档的生成依据。
 *
 * 调整路径、方法或请求头后，需同步检查服务端处理函数和客户端调用。
 */
export const routes = {
  // 能力与体验码
  capabilities: {
    method: 'GET', path: '/capabilities', schema: {
      response: { ...sessionErrors, 200: CapabilitiesSchema },
    },
  },
  grantRedeem: {
    method: 'POST', path: '/grants/redeem', schema: {
      headers: idempotencyHeaders, body: RedeemInputSchema,
      response: { ...sessionErrors, 200: GrantViewSchema },
    },
  },
  grantBalance: {
    method: 'GET', path: '/grants/balance', schema: {
      response: {
        ...sessionErrors,
        200: Type.Union([Type.Pick(GrantViewSchema, ['remaining', 'followUpRemaining']), Type.Null()]),
      },
    },
  },
  // 擦除与墓碑同步
  erasureFeed: {
    method: 'GET', path: '/erasure', schema: { response: { ...sessionErrors, 200: EraseReceiptSchema } },
  },
  deletionPreview: {
    method: 'GET', path: '/erasure/:kind/:id', schema: {
      params: EraseRefSchema, response: { ...sessionErrors, 200: DeletionScopeSchema },
    },
  },
  erase: {
    method: 'DELETE', path: '/erasure/:kind/:id', schema: {
      params: EraseRefSchema, headers: idempotencyHeaders, body: EraseInputSchema,
      response: { ...sessionErrors, 200: EraseReceiptSchema },
    },
  },
  // 身份验证、游客内容领取与账号绑定
  guestLogin: {
    method: 'POST', path: '/auth/guest', schema: {
      response: { ...authErrors, 200: actorView, 201: actorView },
    },
  },
  actorSession: {
    method: 'GET', path: '/auth/session', schema: {
      response: { ...authErrors, 200: actorView },
    },
  },
  sendChallenge: {
    method: 'POST', path: '/auth/challenges', schema: {
      body: Type.Object({
        channel: Type.Union([Type.Literal('email'), Type.Literal('sms')]),
        destination: Type.String({ maxLength: 254 }),
        purpose: Type.Union([Type.Literal('login'), Type.Literal('bind-current'), Type.Literal('bind-new')]),
      }, { additionalProperties: false }),
      response: { ...challengeErrors, 201: Type.Object({
        id: Type.String(), expiresAt: Type.String(),
      }, { additionalProperties: false }) },
    },
  },
  previewClaim: {
    method: 'POST', path: '/auth/claim/preview', schema: {
      body: ClaimChoiceSchema, response: { ...challengeErrors, 200: Type.Object({
        accountId: Type.String(), sessionId: Type.Union([Type.String(), Type.Null()]), selectedIds: Type.Array(Type.String()),
        confirmation: Type.String({ pattern: '^[0-9a-f]{64}$' }),
      }, { additionalProperties: false }) },
    },
  },
  confirmClaim: {
    method: 'POST', path: '/auth/claim/confirm', schema: {
      headers: idempotencyHeaders, body: Type.Object({
        ...ClaimChoiceSchema.properties, confirmation: Type.String({ pattern: '^[0-9a-f]{64}$' }),
      }, { additionalProperties: false }),
      response: { ...challengeErrors, 200: actorView },
    },
  },
  switchGuest: {
    method: 'POST', path: '/auth/claim/switch-back', schema: {
      body: emptyBody, response: { ...challengeErrors, 200: actorView },
    },
  },
  verify: {
    method: 'POST', path: '/auth/verify', schema: {
      body: verification, response: { ...challengeErrors, 200: Type.Union([actorView, Type.Object({
        status: Type.Literal('confirmation-required'), accountId: Type.String(),
        shanghaiDay: Type.String(), guestDaily: Type.Boolean(), accountDaily: Type.Boolean(),
        guestGrant: Type.Union([GrantViewSchema, Type.Null()]), accountGrant: Type.Union([GrantViewSchema, Type.Null()]),
      }, { additionalProperties: false })]) },
    },
  },
  bind: {
    method: 'POST', path: '/auth/bind', schema: {
      body: Type.Object({ current: verification, added: verification }, { additionalProperties: false }),
      response: { ...challengeErrors, 200: actorView },
    },
  },
  logout: {
    method: 'POST', path: '/auth/logout', schema: {
      response: { ...authErrors, 204: Type.Null() },
    },
  },
  // 公共目录与牌桌/reading 命令
  catalog: {
    method: 'GET', path: '/catalog', schema: {
      response: { ...catalogErrors, 200: CatalogSchema, 304: Type.Null() },
    },
  },
  start: {
    method: 'POST', path: '/sessions', schema: {
      headers: idempotencyHeaders, body: StartInputSchema,
      response: { ...sessionErrors, 201: SessionViewSchema },
    },
  },
  session: {
    method: 'GET', path: '/sessions/:id', schema: {
      params: idParams, response: { ...sessionErrors, 200: SessionViewSchema },
    },
  },
  reshuffle: {
    method: 'POST', path: '/sessions/:id/reshuffle', schema: {
      params: idParams, headers: idempotencyHeaders,
      response: { ...sessionErrors, 201: SessionViewSchema },
    },
  },
  reveal: {
    method: 'POST', path: '/sessions/:id/reveal', schema: {
      params: idParams, headers: idempotencyHeaders, body: RevealCommandSchema,
      response: { ...sessionErrors, 200: ReadingViewSchema, 409: Type.Union([ErrorSchema, RevealConflictSchema]) },
    },
  },
  reading: {
    method: 'GET', path: '/readings/:id', schema: {
      params: idParams, response: { ...sessionErrors, 200: ReadingRecoveryViewSchema },
    },
  },
  closeReading: {
    method:'POST', path:'/readings/:id/close', schema: {
      params:idParams, headers:idempotencyHeaders, body:Type.Object({turn:Type.String({minLength:1})},{additionalProperties:false}),
      response:{...sessionErrors,204:Type.Null()},
    },
  },
  turn: {
    method: 'POST', path: '/readings/:id/turns', schema: {
      params: idParams, headers: idempotencyHeaders, body: TurnCommandSchema,
      response: { ...sessionErrors, 200: TurnViewSchema },
    },
  },
  // 每日一牌
  daily: {
    method: 'POST', path: '/daily', schema: {
      headers: idempotencyHeaders, body: DailyClaimSchema,
      response: {
        ...sessionErrors,
        200: DailyViewSchema,
        409: Type.Union([ErrorSchema, Type.Object({ ...ErrorSchema.properties, shanghaiDay: DailyDayParamsSchema.properties.day }, { additionalProperties: false })]),
      },
    },
  },
  clearDaily: {
    method: 'DELETE', path: '/daily/:day', schema: {
      params: DailyDayParamsSchema, headers: idempotencyHeaders, body: DailyClearSchema,
      response: { ...sessionErrors, 204: Type.Null() },
    },
  },
  // 历史快照、游客 receipt 与恢复
  history: {
    method: 'GET', path: '/history', schema: {
      response: { ...sessionErrors, 200: Type.Array(SnapshotSchema) },
    },
  },
  historyItem: {
    method: 'GET', path: '/history/:id', schema: {
      params: idParams, response: { ...sessionErrors, 200: SnapshotSchema },
    },
  },
  historySave: {
    method: 'POST', path: '/history/:id/save', schema: {
      params: idParams, body: SaveInputSchema, response: { ...sessionErrors, 200: SaveResultSchema },
    },
  },
  historyPromotion: {
    method: 'GET', path: '/history/:id/promotion', schema: {
      params: idParams, response: { ...sessionErrors, 200: PromotionPreviewSchema },
    },
  },
  historyPromote: {
    method: 'POST', path: '/history/:id/promote', schema: {
      params: idParams, headers: idempotencyHeaders, body: PromotionInputSchema,
      response: { ...sessionErrors, 200: Type.Union([SaveResultSchema, GuestReadingSchema, ChartReceiptSchema]) },
    },
  },
  historyReceipt: {
    method: 'GET', path: '/history/:id/receipt', schema: {
      params: idParams, response: { ...sessionErrors, 200: Type.Union([GuestReadingSchema, ChartReceiptSchema]) },
    },
  },
  historyResume: {
    method: 'POST', path: '/history/:id/resume', schema: {
      params: idParams, headers: idempotencyHeaders, body: Type.Union([
        Type.Object({ ...GuestReadingSchema.properties, save: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
        Type.Object({ save: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
      ]),
      response: { ...sessionErrors, 200: ReadingViewSchema },
    },
  },
  // 手记、记忆、引用授权与本地标记
  journals: {
    method: 'GET', path: '/journals', schema: {
      response: { ...sessionErrors, 200: Type.Array(JournalViewSchema) },
    },
  },
  journalItem: {
    method: 'GET', path: '/journals/:id', schema: {
      params: idParams, response: { ...sessionErrors, 200: JournalViewSchema },
    },
  },
  journalCreate: {
    method: 'POST', path: '/journals', schema: {
      headers: idempotencyHeaders, body: JournalSyncSchema, response: { ...sessionErrors, 201: JournalViewSchema },
    },
  },
  journalEdit: {
    method: 'PATCH', path: '/journals/:id', schema: {
      params: idParams, body: JournalEditSchema, response: { ...sessionErrors, 200: JournalViewSchema },
    },
  },
  journalDelete: {
    method: 'DELETE', path: '/journals/:id', schema: {
      params: idParams, headers: idempotencyHeaders, body: PrivacyDeleteSchema, response: { ...sessionErrors, 204: Type.Null() },
    },
  },
  memories: {
    method: 'GET', path: '/memories', schema: {
      response: { ...sessionErrors, 200: Type.Array(MemoryViewSchema) },
    },
  },
  memoryItem: {
    method: 'GET', path: '/memories/:id', schema: {
      params: idParams, response: { ...sessionErrors, 200: MemoryViewSchema },
    },
  },
  memoryCreate: {
    method: 'POST', path: '/memories', schema: {
      headers: idempotencyHeaders, body: MemorySyncSchema, response: { ...sessionErrors, 201: MemoryViewSchema },
    },
  },
  memoryEdit: {
    method: 'PATCH', path: '/memories/:id', schema: {
      params: idParams, body: MemoryEditSchema, response: { ...sessionErrors, 200: MemoryViewSchema },
    },
  },
  memoryDelete: {
    method: 'DELETE', path: '/memories/:id', schema: {
      params: idParams, headers: idempotencyHeaders, body: PrivacyDeleteSchema, response: { ...sessionErrors, 204: Type.Null() },
    },
  },
  journalShare: {
    method: 'POST', path: '/journals/share', schema: {
      body: ShareQuotesSchema, response: { ...sessionErrors, 200: ShareResultSchema },
    },
  },
  journalWithdraw: {
    method: 'POST', path: '/journals/withdraw-local', schema: {
      body: LocalWithdrawalSchema, response: { ...sessionErrors, 204: Type.Null() },
    },
  },
  memoryPause: {
    method: 'POST', path: '/memories/pause', schema: {
      body: TurnTargetSchema, response: { ...sessionErrors, 204: Type.Null() },
    },
  },
  memoryAck: {
    method: 'POST', path: '/memories/events/:id/ack', schema: {
      params: idParams, body: TurnTargetSchema, response: { ...sessionErrors, 204: Type.Null() },
    },
  },
  // 八字命盘：历法、创建、更正、恢复与回执
  chartCalendar: {
    method: 'POST', path: '/charts/calendar', schema: {
      body: BirthDateSchema, response: { ...sessionErrors, 200: ConvertedBirthDateSchema },
    },
  },
  birth: {
    method: 'POST', path: '/charts', schema: {
      headers: idempotencyHeaders, body: BirthInputSchema,
      response: { ...sessionErrors, 201: ChartViewSchema },
    },
  },
  chart: {
    method: 'GET', path: '/charts/:id', schema: {
      params: idParams, response: { ...sessionErrors, 200: ChartViewSchema },
    },
  },
  chartCorrections: {
    method: 'GET', path: '/charts/:id/corrections', schema: {
      params: idParams, response: { ...sessionErrors, 200: Type.Array(idParams.properties.id) },
    },
  },
  chartCorrection: {
    method: 'POST', path: '/charts/:id/corrections', schema: {
      params: idParams, headers: idempotencyHeaders,
      body: Type.Object({ version: ChartViewSchema.properties.version, birth: BirthInputSchema }, { additionalProperties: false }),
      response: { ...sessionErrors, 201: ChartViewSchema },
    },
  },
  chartResume: {
    method: 'POST', path: '/charts/:id/resume', schema: {
      params: idParams, body: Type.Union([emptyBody, ChartReceiptSchema]),
      response: { ...sessionErrors, 200: Type.Object({
        chart: ChartViewSchema, notice: Type.String(), retryNotice: Type.Union([Type.String(), Type.Null()]),
      }, { additionalProperties: false }) },
    },
  },
  chartReceiptAccept: {
    method: 'POST', path: '/charts/:id/receipt', schema: {
      params: idParams, body: ChartReceiptSchema, response: { ...sessionErrors, 200: SaveResultSchema },
    },
  },
  // 解读任务与 SSE 事件流
  interpret: {
    method: 'POST', path: '/interpretations', schema: {
      headers: idempotencyHeaders, body: JobInputSchema,
      response: { ...sessionErrors, 202: JobAcceptedSchema },
    },
  },
  job: {
    method: 'GET', path: '/jobs/:id', schema: {
      params: idParams, response: { ...sessionErrors, 200: JobViewSchema },
    },
  },
  events: {
    method: 'GET', path: '/jobs/:id/events', schema: {
      params: idParams, headers: eventHeaders,
      response: { ...sessionErrors, 422: ErrorSchema, 200: JobEventSchema },
    },
    responseContentType: 'text/event-stream',
  },
  retry: {
    method: 'POST', path: '/jobs/:id/retry', schema: {
      params: idParams, headers: idempotencyHeaders, body: emptyBody,
      response: { ...sessionErrors, 200: JobViewSchema, 202: JobAcceptedSchema },
    },
  },
  // 兼容的显式删除入口（与 `/erasure/:kind/:id` 走同一擦除服务）
  deleteReading: {
    method: 'DELETE', path: '/readings/:id', schema: {
      params: idParams, headers: idempotencyHeaders, body: EraseInputSchema,
      response: { ...sessionErrors, 204: Type.Null() },
    },
  },
  deleteChart: {
    method: 'DELETE', path: '/charts/:id', schema: {
      params: idParams, headers: idempotencyHeaders, body: EraseInputSchema,
      response: { ...sessionErrors, 204: Type.Null() },
    },
  },
} as const

// 从路由表推导请求体和成功响应的联合类型，公共响应还包括统一错误结构。
type RouteSchema = (typeof routes)[keyof typeof routes]['schema']
type SchemaValue<S> = S extends TSchema ? Static<S> : never
type CommandBody<S> = S extends { body: infer Body } ? SchemaValue<Body> : never
type SuccessBody<S> = S extends { response: infer Responses }
  ? SchemaValue<Responses[Extract<keyof Responses, 200 | 201 | 202 | 204>]>
  : never

export type PublicCommand = CommandBody<RouteSchema>
export type PublicResponse = SuccessBody<RouteSchema> | Static<typeof ErrorSchema>
