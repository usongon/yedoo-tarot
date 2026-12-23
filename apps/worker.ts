/**
 * 解读 Worker 的通用执行循环。
 *
 * 领取任务并定期续租，将已校验的分段和调用结果交给队列。
 * 不直接绑定具体模型或数据库，具体实现由 `production-ai.ts` 与 `server/jobs/` 提供。
 */

import type { CompletedText } from '../contracts/models.js'

import type { Catalog } from '../contracts/catalog.js'
import type { IdentityDeps } from '../server/identity/session.js'
import { createSessionService, type SessionDeps } from '../server/table/session.js'
import { createReadingService, type ReadingContentResolver } from '../server/table/reveal.js'
import { createHistoryService } from '../server/history/receipt.js'
import { createChartRecords } from '../server/chart/records.js'
import { createJobResources, type JobContext } from '../server/jobs/recovery.js'
import { createJobQueue } from '../server/jobs/queue.js'

/** 租约由任务 ID、尝试次数和令牌共同标识，防止旧 Worker 在任务被接管后继续写入。 */
export interface Lease {
  jobId: string
  attempt: number
  token: string
}

/** 可发布的文本分段。visibleEventIds 标识该段涉及的记忆使用事件。 */
export interface CheckedPart {
  text: string
  visibleEventIds?: readonly string[]
}

/** 已知费用的调用结果。成功时还需提供完整解读。 */
export type ConfirmedOutcome = (
  | { status: 'failed', actual: bigint }
  | { status: 'succeeded', actual: bigint, result: CompletedText, visibleEventIds?: readonly string[] }) & { usage?: {input:number,output:number,cached?:number} }

/** Worker 对一次 provider 调用的最终判断；unknown 表示可能已扣费，需要核对而不是直接重试。 */
export type Outcome = ConfirmedOutcome | { status: 'unknown' }

export interface MeteringTag {
  provider: 'deepseek' | 'bailian'
  model: string
  priceVersion: string
}
export interface MeteringObserver {
  selected(tag: MeteringTag): Promise<void>
  measured(usage: {input:number,output:number,cached?:number}):void
}
/** 模型 provider 端口：send 流式生成并发布检查过的片段，lookup 用于对账 unknown attempt。 */
export interface JobProvider<Context> {
  send(attemptId: string, context: Context, publish: (part: CheckedPart) => Promise<void>, signal: AbortSignal, meter?: MeteringObserver): Promise<Outcome>
  lookup(attemptId: string, signal: AbortSignal): Promise<Outcome>
}

/**
 * Worker 与持久化队列之间的端口。
 *
 * claim 未领取到任务时返回 undefined。已领取但无需再调用模型时，prepare 返回 undefined。
 * 发布分段和记录结果都需要携带当前租约。
 */
export interface WorkerQueue<Context> {
  selected?(lease:Lease, attemptId:string, tag:MeteringTag):Promise<void>
  claim(workerId: string): Promise<Lease | undefined>
  renew(lease: Lease): Promise<void>
  prepare(lease: Lease): Promise<
    | { kind: 'send', attemptId: string, context: Context }
    | { kind: 'lookup', attemptId: string }
    | undefined
  >
  publish(lease: Lease, part: CheckedPart): Promise<void>
  unknown(lease: Lease, attemptId: string, usage?: ConfirmedOutcome['usage']): Promise<void>
  finish(lease: Lease, attemptId: string, outcome: ConfirmedOutcome): Promise<void>
}

/**
 * 领取并执行一个任务（测试/单步循环的核心）。
 *
 * 调用期间每隔 15 秒尝试续租，失败时发出取消信号。模型调用抛错按 unknown 处理，
 * 未取消时将已知用量一起交给队列。只有未领到租约时才返回 false。
 */
export async function runWorkerOnce<Context>(workerId: string, queue: WorkerQueue<Context>, provider: JobProvider<Context>) {
  const lease = await queue.claim(workerId)
  if (!lease) return false
  const request = await queue.prepare(lease)
  if (!request) return true
  const controller = new AbortController()
  let heartbeat: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  function scheduleHeartbeat(active: Lease) {
    heartbeat = setTimeout(async () => {
      try { await queue.renew(active) } catch {
        controller.abort()
        return
      }
      if (!stopped) scheduleHeartbeat(active)
    }, 15_000)
  }
  scheduleHeartbeat(lease)
  try {
    let measured: ConfirmedOutcome['usage']
    let outcome: Outcome
    try {
      outcome = request.kind === 'lookup'
        ? await provider.lookup(request.attemptId, controller.signal)
        : await provider.send(request.attemptId, request.context, part => queue.publish(lease, part), controller.signal, {
          selected: async tag => { await queue.selected?.(lease,request.attemptId,tag) },
          measured: usage => { measured=usage },
        })
    } catch {
      outcome = { status: 'unknown' }
    }
    if (outcome.status === 'unknown') {
      if (!controller.signal.aborted) {
        if (measured) await queue.unknown(lease, request.attemptId, measured)
        else await queue.unknown(lease, request.attemptId)
      }
    } else await queue.finish(lease, request.attemptId, measured ? {...outcome,usage:measured} : outcome)
  } finally {
    stopped = true
    clearTimeout(heartbeat)
  }
  return true
}

export interface WorkerDependencies {
  transaction: IdentityDeps['transaction']
  catalog: Catalog
  sessions: SessionDeps
  readingContent: ReadingContentResolver
}

/**
 * 组装 Worker 侧的领域服务与队列。
 *
 * 使用注入的事务入口和模型服务，按与 API 相同的规则读取资源、保存结果。
 * 返回的 runOnce 由进程入口循环调用，进程心跳和定期清理由入口管理。
 */
export function createInterpretationWorker(deps: WorkerDependencies, provider: JobProvider<JobContext>) {
  const sessions = createSessionService(deps.catalog, deps.sessions)
  const reading = createReadingService(deps.catalog, sessions, deps.sessions, deps.readingContent)
  const history = createHistoryService(deps.catalog, sessions, reading, deps.readingContent, deps.sessions)
  const charts = createChartRecords(deps.sessions)
  const resources = createJobResources(deps.sessions, history, reading, charts)
  const queue = createJobQueue(deps.transaction, deps.sessions.commandKey, resources, deps.sessions.now)
  return { runOnce: (workerId: string) => runWorkerOnce(workerId, queue.worker, provider) }
}
