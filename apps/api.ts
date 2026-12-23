/**
 * Fastify API 组合根。
 *
 * 校验 catalog 并按注入的依赖注册路由。只提供 catalog 时也可以构造 API。
 * 监听端口由进程入口负责，模型请求由 Worker 发起。
 */

import { installPublished, type PublishedDelivery } from '../server/catalog/routes.js'
import { createGrantService, GrantError, lockEligibleGrant } from '../server/access/grants.js'
import { convertBirthDate } from '../server/chart/calendar.js'
import { createChartRecords } from '../server/chart/records.js'
import { createErasure } from '../server/privacy/erase.js'
import type { EraseRef } from '../contracts/erasure.js'
import { installPrivacy } from '../server/privacy/routes.js'
import { createJobQueue, latestActiveJob } from '../server/jobs/queue.js'
import { createJobResources } from '../server/jobs/recovery.js'
import { SupersededShortPending, waitForShortSettlement } from '../server/jobs/short-settlement.js'
import { AdmissionError } from '../server/access/ledger.js'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import { followEvents } from '../server/jobs/events.js'
import { createHash, createHmac, randomUUID } from 'node:crypto'

import Fastify, { type FastifyReply, type FastifyInstance } from 'fastify'
import type { Static, TSchema } from '@sinclair/typebox'

import { isCatalog, type Catalog } from '../contracts/catalog.js'
import type { RevealCommand, StartInput, TurnCommand } from '../contracts/models.js'
import { createHistoryService } from '../server/history/receipt.js'
import { isPrivate, markPrivate } from '../server/history/temporary.js'
import { getSaved, hasSavedReading, listSaved } from '../server/history/snapshots.js'
import { commandDigest, once, CommandConflict, type Tx } from '../db/client.js'
import { createSessionService, type SessionDeps } from '../server/table/session.js'
import { closeReadingJobs } from '../server/jobs/disposal.js'
import { RevealConflict, SessionError } from '../server/table/errors.js'
import { createDailyService, DailyDayConflict } from '../server/table/daily.js'
import { createReadingService, type ReadingContentResolver } from '../server/table/reveal.js'
import { apiPrefix, routes } from '../contracts/routes.js'

import { IdentityError, lockActor } from '../server/identity/guard.js'
import { installIdentity, lockRequestActor, requireActor, type Actor, type IdentityDeps } from '../server/identity/session.js'

/** 单次请求的结构化日志条目；不包含请求体、回答或任何凭据。 */
export interface ApiLog {
  requestId: string
  version: string
  durationMs: number
  errorCode?: string
}

/** 组合根依赖：生产与测试通过它注入数据库事务、身份、发布内容与额度准入。 */
export interface ApiDeps {
  readonly catalog: Catalog
  readonly identity?: IdentityDeps
  readonly grantCodeKey?: Buffer
  readonly sessions?: SessionDeps
  readonly delivery?: PublishedDelivery
  readonly readingContent?: ReadingContentResolver
  readonly interpretationAvailable?: () => Promise<boolean>
  readonly admitInterpretation?: (tx: Tx) => Promise<boolean>
  readonly shortSettlementWaitMs?: number
  readonly trustedProxyAddresses?: readonly string[]
  readonly log?: (entry: ApiLog) => void
}

const notFound = { code: 'not_found', message: '资源不存在' }

/**
 * 构造 Fastify 实例。
 *
 * 先校验 catalog 与反向代理地址，再安装校验、日志和错误处理钩子。
 * admitInterpretation 控制入队准入，shortSettlementWaitMs 单独控制合读是否等待旧分组任务结算。
 */
export function buildApi({ catalog, identity, sessions, readingContent, log, grantCodeKey, delivery, trustedProxyAddresses, interpretationAvailable, admitInterpretation, shortSettlementWaitMs }: ApiDeps): FastifyInstance {
  if (!isCatalog(catalog)) {
    throw new TypeError('Invalid public catalog')
  }
  // 复制已校验的目录并据此计算 ETag，避免调用方后续修改原对象影响响应。
  const published: Catalog = structuredClone(catalog)
  const etag = '"' + createHash('sha256').update(JSON.stringify(published)).digest('hex') + '"'
  if (trustedProxyAddresses !== undefined &&
      (!Array.isArray(trustedProxyAddresses) || !Array.from(trustedProxyAddresses).every(address => typeof address === 'string' && isIP(address)))) {
    throw new TypeError('Trusted proxies must be explicit IP addresses')
  }
  // 关闭 AJV 的类型强转/自动删字段：输入形态必须与 schema 一致，安全校验不能被隐式修正绕过。
  const api = Fastify({
    trustProxy: trustedProxyAddresses?.length ? [...trustedProxyAddresses] : false,
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  })

  // 响应也按 route schema 校验，避免内部实现返回超出公共契约的字段（如未翻开的牌）。
  api.addHook('preSerialization', async (request, reply, payload) => {
    const responses = request.routeOptions.schema?.response as Record<number, TSchema> | undefined
    const schema = responses?.[reply.statusCode]
    if (schema && !(await request.compileValidationSchema(schema)(payload))) {
      throw new Error('Invalid public response')
    }
    return payload
  })

  // 把错误码关联到请求，供 onResponse 记录日志。
  const errors = new WeakMap<object, string>()
  api.addHook('onResponse', async (request, reply) => {
    if (request.routeOptions.url?.startsWith(apiPrefix + '/auth/')) return
    const errorCode = errors.get(request)
    log?.({ requestId: request.id, version: apiPrefix, durationMs: reply.elapsedTime, ...(errorCode && { errorCode }) })
  })

  api.setNotFoundHandler((request, reply) => {
    errors.set(request, notFound.code)
    return reply.code(404).send(notFound)
  })
  // 认证、历史、任务、八字、隐私等含用户内容的读/写响应禁止浏览器和代理缓存。
  api.addHook('onRequest', async (request, reply) => {
    const path = request.routeOptions.url
    if (path?.startsWith(apiPrefix + '/auth/') || path === apiPrefix + routes.start.path || path?.startsWith(apiPrefix + routes.start.path + '/') ||
        path?.startsWith(apiPrefix + '/readings/') || path === apiPrefix + routes.history.path || path?.startsWith(apiPrefix + '/history/') || path === apiPrefix + routes.daily.path ||
        path === apiPrefix + routes.clearDaily.path || path?.startsWith(apiPrefix + '/journals') ||
        path === apiPrefix + routes.interpret.path || path?.startsWith(apiPrefix + '/jobs/') ||
        path === apiPrefix + routes.grantRedeem.path || path === apiPrefix + routes.grantBalance.path || path?.startsWith(apiPrefix + '/charts') || path?.startsWith(apiPrefix + '/memories') || path?.startsWith(apiPrefix + '/erasure')) {
      reply.header('Cache-Control', 'no-store')
    }
  })
  // 领域错误统一映射为 HTTP 状态 + 稳定 code/message；未知异常只保留通用 500，不泄露栈或 SQL。
  api.setErrorHandler((error, request, reply) => {
    if (error instanceof AdmissionError) {
      const body = {
        409: {code:'conflict', message:'任务状态已改变'},
        410: {code:'gone', message:'授权已失效'},
        429: {code:'throttled', message:'暂时无法开始解读'},
      }[error.statusCode]
      errors.set(request, body.code)
      return reply.code(error.statusCode).send(body)
    }
    if (error instanceof GrantError) {
      errors.set(request, 'gone')
      return reply.code(410).send({ code: 'gone', message: '体验码已失效' })
    }
    if (error instanceof SessionError || error instanceof CommandConflict) {
      const body = {
        409: { code: 'conflict', message: '请求与会话状态冲突' },
        410: { code: 'gone', message: '会话已失效' },
        422: { code: 'invalid_input', message: '输入无效' },
      }[error.statusCode]
      errors.set(request, body.code)
      if (error instanceof RevealConflict) return reply.code(409).send({ ...body, progress: error.progress })
      if (error instanceof DailyDayConflict) return reply.code(409).send({ ...body, shanghaiDay: error.shanghaiDay })
      return reply.code(error.statusCode).send(body)
    }
    if (error instanceof IdentityError) {
      const body = {
        401: { code: 'unauthorized', message: '需要有效会话' },
        403: { code: 'forbidden', message: '请求来源无效' },
        404: notFound,
        409: { code: 'conflict', message: '无法绑定此身份' },
        422: { code: 'invalid_input', message: '输入无效' },
        429: { code: 'throttled', message: '请求过于频繁' },
        503: { code: 'unavailable', message: '验证通道暂时不可用' },
      }[error.statusCode]
      errors.set(request, body.code)
      return reply.code(error.statusCode).send(body)
    }
    if (error && typeof error === 'object' && 'validation' in error) {
      errors.set(request, 'invalid_input')
      return reply.code(422).send({ code: 'invalid_input', message: '输入无效' })
    }
    errors.set(request, 'internal_error')
    return reply.code(500).send({ code: 'internal_error', message: '服务暂时不可用' })
  })
  // 牌桌和历史服务共用同一份目录和牌面解析器。
  const service = sessions && createSessionService(published, sessions)
  if (delivery && !delivery.releases.resolveContent(published)) {
    throw new TypeError('Active catalog release is unavailable')
  }
  const resolveContent = readingContent ?? delivery?.releases.resolveContent ?? (() => undefined)
  const reading = sessions && service && createReadingService(published, service, sessions, resolveContent)
  const history = sessions && service && reading && createHistoryService(published, service, reading, resolveContent, sessions)
  const charts = sessions && createChartRecords(sessions)
  // 按配置挂载牌图和身份路由。
  if (delivery) installPublished(api, delivery, identity, sessions?.now)
  if (identity) installIdentity(api, identity, history && charts ? { history, charts, now: sessions?.now ?? Date.now } : undefined)
  api.get(apiPrefix + routes.capabilities.path, { schema: routes.capabilities.schema }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return {
      login: { email: Boolean(identity?.challenges?.email), sms: Boolean(identity?.challenges?.sms) },
      ai: interpretationAvailable ? await interpretationAvailable() : false,
    }
  })
  // 提供兑换码密钥时才注册额度相关路由，并要求同时配置身份服务。
  if (grantCodeKey !== undefined) {
    if (!identity) throw new TypeError('Grants require identity')
    const service = createGrantService(identity.transaction, grantCodeKey)
    api.post<{ Body: Static<typeof routes.grantRedeem.schema.body> }>(
      apiPrefix + routes.grantRedeem.path, { schema: routes.grantRedeem.schema }, request =>
        identity.transaction(async tx => {
          const actor = await lockRequestActor(tx, request)
          return service.redeemInTransaction(tx, actor, request.body.code, request.headers['idempotency-key'])
        }))
    api.get(apiPrefix + routes.grantBalance.path, { schema: routes.grantBalance.schema }, request =>
      identity.transaction(async tx => {
        const actor = await lockRequestActor(tx, request)
        const grant = await lockEligibleGrant(tx, actor)
        return grant ? { remaining: grant.remaining, followUpRemaining: grant.followUpRemaining } : null
      }))
  }
  // 牌局相关路由共用身份服务提供的事务入口。
  if (sessions && service && reading && history && charts) {
    if (!identity) throw new TypeError('Sessions require identity')
    installPrivacy(api, identity, sessions.commandKey, sessions.now)
    const { transaction } = identity
    // 擦除预览/确认/feed：先返回 scope + proof，客户端再以同一 proof 确认删除。
    api.get(apiPrefix + routes.erasureFeed.path, { schema: routes.erasureFeed.schema }, request => {
      const actor = requireActor(request)
      return transaction(tx => createErasure(tx, sessions.commandKey).feed(actor))
    })
    api.get<{ Params: EraseRef }>(
      apiPrefix + routes.deletionPreview.path, { schema: routes.deletionPreview.schema }, request => {
        const actor = requireActor(request)
        return transaction(tx => createErasure(tx, sessions.commandKey).deletionPreview(actor, request.params))
      })
    api.delete<{ Params: EraseRef; Body: Static<typeof routes.erase.schema.body> }>(
      apiPrefix + routes.erase.path, { schema: routes.erase.schema }, request => {
        const actor = requireActor(request)
        const key = request.headers['idempotency-key'] as string
        return transaction(tx => createErasure(tx, sessions.commandKey).erase(actor, {
          ...request.body, ref: request.params, key,
        }))
      })
    // 八字：历法换算只做纯本地计算；创建/更正/恢复/回执分别写入或读取盘面，删除复用擦除服务。
    api.post<{ Body: Static<typeof routes.chartCalendar.schema.body> }>(
      apiPrefix + routes.chartCalendar.path, { schema: routes.chartCalendar.schema }, request => {
        requireActor(request)
        try { return convertBirthDate(request.body, new Date((sessions.now ?? Date.now)())) }
        catch (error) {
          if (error instanceof RangeError) throw new SessionError(422)
          throw error
        }
      })
    api.post<{ Body: Static<typeof routes.birth.schema.body> }>(
      apiPrefix + routes.birth.path, { schema: routes.birth.schema }, async (request, reply) => {
        const actor = requireActor(request)
        const key = request.headers['idempotency-key'] as string
        const result = await transaction(tx => charts.createChart(tx, actor, request.body, key))
        return reply.code(201).send(result)
      })
    api.get<{ Params: { id: string } }>(apiPrefix + routes.chart.path, { schema: routes.chart.schema }, request => {
      const actor = requireActor(request)
      return transaction(tx => charts.readChart(tx, actor, request.params.id))
    })
    api.get<{ Params: { id: string } }>(
      apiPrefix + routes.chartCorrections.path, { schema: routes.chartCorrections.schema }, request => {
        const actor = requireActor(request)
        return transaction(tx => charts.corrections(tx, actor, request.params.id))
      })
    api.post<{ Params: { id: string }; Body: Static<typeof routes.chartCorrection.schema.body> }>(
      apiPrefix + routes.chartCorrection.path, { schema: routes.chartCorrection.schema }, async (request, reply) => {
        const actor = requireActor(request)
        const key = request.headers['idempotency-key'] as string
        const { birth, version } = request.body
        const result = await transaction(tx => charts.createChart(tx, actor, birth, key, { id: request.params.id, version }))
        return reply.code(201).send(result)
      })
    api.post<{ Params: { id: string }; Body: Static<typeof routes.chartResume.schema.body> }>(
      apiPrefix + routes.chartResume.path, { schema: routes.chartResume.schema }, request => {
        const actor = requireActor(request)
        const original = 'receipt' in request.body ? request.body : undefined
        return transaction(tx => charts.resume(tx, actor, request.params.id, original))
      })
    api.post<{ Params: { id: string }; Body: Static<typeof routes.chartReceiptAccept.schema.body> }>(
      apiPrefix + routes.chartReceiptAccept.path, { schema: routes.chartReceiptAccept.schema }, request => {
        const actor = requireActor(request)
        return transaction(tx => charts.acceptReceipt(tx, actor, request.params.id, request.body))
      })
    api.delete<{ Params: { id: string }; Body: Static<typeof routes.deleteChart.schema.body> }>(
      apiPrefix + routes.deleteChart.path, { schema: routes.deleteChart.schema }, async (request, reply) => {
        const actor = requireActor(request)
        const key = request.headers['idempotency-key'] as string
        await transaction(tx => createErasure(tx, sessions.commandKey).erase(actor, {
          ...request.body, ref: { kind: 'chart', id: request.params.id }, key,
        }))
        return reply.code(204).send()
      })
    // 将牌局、历史和命盘服务交给任务队列，用于校验输入和保存结果。
    const jobs = createJobQueue(transaction, sessions.commandKey, createJobResources(sessions, history, reading, charts),
      sessions.now, admitInterpretation)
    // 用 IP 的 HMAC 作为来源限流标识，避免在计费表中存储明文 IP。
    const sourceKey = (ip: string) => createHmac('sha256', sessions.commandKey).update('night-ferry:model-source:v1\0').update(ip).digest('hex')
    api.post<{ Body: Static<typeof routes.interpret.schema.body> }>(
      apiPrefix + routes.interpret.path, {schema:routes.interpret.schema}, async (request, reply) => {
        const enqueue = (signal?: AbortSignal) => transaction(async tx => {
          signal?.throwIfAborted()
          const actor = await lockRequestActor(tx, request)
          signal?.throwIfAborted()
          const job = await jobs.enqueue(tx, actor, request.body, request.headers['idempotency-key'] as string,
            sourceKey(request.ip), shortSettlementWaitMs !== undefined)
          signal?.throwIfAborted()
          return job
        })
        // 仅在启用结算等待的合读请求中处理尚未结算的分组任务。
        if (shortSettlementWaitMs === undefined || request.body.purpose !== 'final') {
          const job = await enqueue()
          return reply.code(202).send({ jobId: job.jobId })
        }
        // 断开连接时中止等待，并在入队事务的检查点检测取消信号。
        const disconnected = new AbortController()
        const abort = () => disconnected.abort()
        reply.raw.once('close', abort)
        if (reply.raw.destroyed) abort()
        try {
          try {
            const job = await enqueue(disconnected.signal)
            return reply.code(202).send({ jobId: job.jobId })
          } catch (error) {
            if (!(error instanceof SupersededShortPending)) throw error
            const deadline = AbortSignal.timeout(shortSettlementWaitMs)
            const signal = AbortSignal.any([disconnected.signal, deadline])
            try {
              await waitForShortSettlement(transaction, error.target, signal)
              const job = await enqueue(signal)
              return reply.code(202).send({ jobId: job.jobId })
            } catch (error) {
              if (deadline.aborted && !disconnected.signal.aborted) throw new AdmissionError(429)
              throw error
            }
          }
        } catch (error) {
          if (disconnected.signal.aborted) return reply.hijack()
          throw error
        } finally {
          reply.raw.removeListener('close', abort)
        }
      })
    api.get<{ Params: {id:string} }>(apiPrefix + routes.job.path, {schema:routes.job.schema}, request =>
      transaction(async tx => jobs.get(tx, await lockRequestActor(tx,request), request.params.id)))
    api.post<{ Params: {id:string} }>(apiPrefix + routes.retry.path, {schema:routes.retry.schema}, async (request, reply) => {
      const job = await transaction(async tx => jobs.retry(tx, await lockRequestActor(tx,request), request.params.id,
        request.headers['idempotency-key'] as string, sourceKey(request.ip)))
      return job.status === 'complete' ? reply.code(200).send(job) : reply.code(202).send({jobId:job.jobId})
    })
    // 用 attempt:sequence 续传事件。当前没有新事件时，followEvents 等待 300ms 再查。
    api.get<{ Params: {id:string} }>(apiPrefix + routes.events.path, {schema:routes.events.schema}, async (request, reply) => {
      const cursor = request.headers['last-event-id'] as string | undefined
      const read = (after?: string) => transaction(async tx =>
        jobs.readEvents(tx, await lockRequestActor(tx, request), request.params.id, after))
      // 在写入 SSE 响应头之前读取首个事件页，以便正常返回鉴权或游标错误。
      const first = await read(cursor)
      const controller = new AbortController()
      reply.raw.once('close', () => controller.abort())
      async function* stream() {
        for await (const event of followEvents(first, read, cursor, controller.signal)) {
          const id = event.attempt + ':' + event.sequence
          yield 'id: ' + id + '\nevent: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n'
        }
      }
      // X-Accel-Buffering: no 告诉 Nginx 不要缓冲 SSE；连接关闭时 abort 轮询循环。
      return reply.type('text/event-stream').header('X-Accel-Buffering','no').send(Readable.from(stream()))
    })
    api.delete<{ Params: { id: string }; Body: Static<typeof routes.deleteReading.schema.body> }>(
      apiPrefix + routes.deleteReading.path, { schema: routes.deleteReading.schema }, async (request, reply) => {
        const actor = requireActor(request)
        const key = request.headers['idempotency-key'] as string
        await transaction(tx => createErasure(tx, sessions.commandKey).erase(actor, {
          ...request.body, ref: { kind: 'reading', id: request.params.id }, key,
        }))
        return reply.code(204).send()
      })
    /** 仅为账号尝试归档，并通过响应头告知客户端是否保存成功。 */
    async function archiveAccount(tx: Tx, actor: Actor, id: string, reply: FastifyReply) {
      if (actor.kind === 'account') {
        const { saved } = await history!.tryArchive(tx, actor, id)
        reply.header('X-NF-History-Saved', String(saved))
      }
    }
    api.post<{ Params:{id:string}; Body:{turn:string} }>(apiPrefix+routes.closeReading.path,{schema:routes.closeReading.schema},async (request,reply)=>{
      await transaction(async tx=>{
        const actor=await lockRequestActor(tx,request)
        const view=await reading.getReading(tx,actor,request.params.id)
        const id=request.params.id
        const turn=request.body.turn
        const key=request.headers['idempotency-key'] as string
        if(Buffer.byteLength(key)>255)throw new SessionError(422)
        await once(tx,{
          actor:actor.id,action:'reading.close',key,digest:commandDigest(sessions.commandKey,{id,turn}),
          reference:()=>({id,version:view.reading.version}),
          replay:async (_tx,_actor,ref)=>ref.id===id ? true : undefined,
        },async ()=>{
          if(view.reading.turn!==turn)throw new SessionError(409)
          await closeReadingJobs(tx,actor,id)
          return true
        })
      })
      return reply.code(204).send()
    })
    const daily = createDailyService(published, service, reading, sessions)
    api.get(apiPrefix + routes.history.path, { schema: routes.history.schema }, request => {
      const actor = requireActor(request)
      return transaction(tx => listSaved(tx, actor))
    })
    api.get<{ Params: { id: string } }>(apiPrefix + routes.historyItem.path, { schema: routes.historyItem.schema }, request => {
      const actor = requireActor(request)
      return transaction(async tx => (await getSaved(tx, actor, request.params.id)).snapshot)
    })
    api.post<{ Params: { id: string }; Body: Static<typeof routes.historySave.schema.body> }>(
      apiPrefix + routes.historySave.path, { schema: routes.historySave.schema }, request => {
        const actor = requireActor(request)
        return transaction(async tx => await charts.exists(tx, actor, request.params.id)
          ? charts.save(tx, actor, request.params.id, request.body.version) : history.tryArchive(tx, actor, request.params.id, request.body.version))
      })
    api.get<{ Params: { id: string } }>(
      apiPrefix + routes.historyPromotion.path, { schema: routes.historyPromotion.schema }, request => {
        const actor = requireActor(request)
        return transaction(async tx => await charts.exists(tx, actor, request.params.id)
          ? charts.preview(tx, actor, request.params.id) : history.preview(tx, actor, request.params.id))
      })
    api.post<{ Params: { id: string }; Body: Static<typeof routes.historyPromote.schema.body> }>(
      apiPrefix + routes.historyPromote.path, { schema: routes.historyPromote.schema }, request => {
        const actor = requireActor(request)
        const key = request.headers['idempotency-key'] as string
        const { version, confirmation } = request.body
        return transaction(async tx => await charts.exists(tx, actor, request.params.id)
          ? charts.promote(tx, actor, request.params.id, version, confirmation, key) : history.promote(tx, actor, request.params.id, version, confirmation, key))
      })
    api.get<{ Params: { id: string } }>(
      apiPrefix + routes.historyReceipt.path, { schema: routes.historyReceipt.schema }, request => {
        const actor = requireActor(request)
        return transaction(async tx => await charts.exists(tx, actor, request.params.id)
          ? charts.receipt(tx, actor, request.params.id) : history.issueReceipt(tx, actor, request.params.id))
      })
    api.post<{ Params: { id: string }; Body: Static<typeof routes.historyResume.schema.body> }>(
      apiPrefix + routes.historyResume.path, { schema: routes.historyResume.schema }, (request, reply) => {
        const actor = requireActor(request)
        const key = request.headers['idempotency-key'] as string
        const receipt = 'receipt' in request.body ? request.body : undefined
        return transaction(async tx => {
          const view = await history.resume(tx, actor, request.params.id, key, receipt,
            'save' in request.body ? request.body.save : undefined)
          await archiveAccount(tx, actor, view.id, reply)
          return view
        })
      })
    api.post<{ Body: Static<typeof routes.daily.schema.body> }>(
      apiPrefix + routes.daily.path, { schema: routes.daily.schema }, (request, reply) => {
        const actor = requireActor(request)
        const key = request.headers['idempotency-key'] as string
        return transaction(async tx => {
          const result = await daily.claimDaily(tx, actor, request.body.expectedDay, key, request.body.save)
          if ('reading' in result && actor.kind === 'account') {
            if (request.body.save === false) reply.header('X-NF-History-Saved', 'false')
            else await archiveAccount(tx, actor, result.reading.id, reply)
          }
          return result
        })
      })
    api.delete<{ Params: Static<typeof routes.clearDaily.schema.params>; Body: Static<typeof routes.clearDaily.schema.body> }>(
      apiPrefix + routes.clearDaily.path, { schema: routes.clearDaily.schema }, async (request, reply) => {
        const actor = requireActor(request)
        const key = request.headers['idempotency-key'] as string
        await transaction(tx => daily.clearDaily(tx, actor, request.params.day, request.body.keepFace, key))
        return reply.code(204).send()
      })
    api.post<{ Body: StartInput }>(apiPrefix + routes.start.path, { schema: routes.start.schema }, async (request, reply) => {
      const actor = requireActor(request)
      const key = request.headers['idempotency-key'] as string
      const view = await transaction(tx => service.createSession(tx, actor, request.body, key))
      return reply.code(201).send(view)
    })
    api.get<{ Params: { id: string } }>(apiPrefix + routes.session.path, { schema: routes.session.schema }, request => {
      const actor = requireActor(request)
      return transaction(tx => service.getSession(tx, actor, request.params.id))
    })
    api.post<{ Params: { id: string } }>(apiPrefix + routes.reshuffle.path, { schema: routes.reshuffle.schema }, async (request, reply) => {
      const actor = requireActor(request)
      const key = request.headers['idempotency-key'] as string
      const view = await transaction(tx => service.reshuffle(tx, actor, request.params.id, key))
      return reply.code(201).send(view)
    })
    api.post<{ Params: { id: string }; Body: RevealCommand }>(apiPrefix + routes.reveal.path, { schema: routes.reveal.schema }, (request, reply) => {
      const actor = requireActor(request)
      const key = request.headers['idempotency-key'] as string
      return transaction(async tx => {
        const result = await reading.reveal(tx, actor, { ...request.body, sessionId: request.params.id, key })
        await archiveAccount(tx, actor, result.id, reply)
        return result
      })
    })
    api.get<{ Params: { id: string } }>(apiPrefix + routes.reading.path, { schema: routes.reading.schema }, request => {
      const actor = requireActor(request)
      return transaction(async tx => {
        const recovery = await reading.getReading(tx, actor, request.params.id)
        const currentJobId = await latestActiveJob(tx, actor, {kind:'reading',id:request.params.id}, recovery.reading.version)
        return {...recovery,reading:{...recovery.reading,currentJobId}}
      })
    })
    api.post<{ Params: { id: string }; Body: TurnCommand }>(apiPrefix + routes.turn.path, { schema: routes.turn.schema }, (request, reply) => {
      const actor = requireActor(request)
      const key = request.headers['idempotency-key'] as string
      const { turn, ...body } = request.body
      return transaction(async tx => {
        await lockActor(tx, actor)
        let readingId = request.params.id
        if (body.save === false && !await isPrivate(tx, actor, readingId)) {
          if (actor.kind === 'guest' || await hasSavedReading(tx, actor, readingId)) {
            readingId = (await history.privateCopy(tx, actor, readingId)).id
          } else {
            await markPrivate(tx, readingId)
          }
        }
        const result = await reading.advance(tx, actor, { ...body, readingId, expectedTurn: turn, key })
        await archiveAccount(tx, actor, result.reading.id, reply)
        return result
      })
    })
  }
  api.get(apiPrefix + routes.catalog.path, { schema: routes.catalog.schema }, (request, reply) => {
    reply.header('ETag', etag)
    const matches = request.headers['if-none-match']?.split(',').some((tag) => {
      const candidate = tag.trim().replace(/^W\//, '')
      return candidate === '*' || candidate === etag
    })
    return matches ? reply.code(304).send() : reply.send(published)
  })
  return api
}
