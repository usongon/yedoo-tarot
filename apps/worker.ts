import type { CompletedText } from '../contracts/models.js'

import type { Catalog } from '../contracts/catalog.js'
import type { IdentityDeps } from '../server/identity/session.js'
import { createSessionService, type SessionDeps } from '../server/table/session.js'
import { createReadingService, type ReadingContentResolver } from '../server/table/reveal.js'
import { createHistoryService } from '../server/history/receipt.js'
import { createChartRecords } from '../server/chart/records.js'
import { createJobResources, type JobContext } from '../server/jobs/recovery.js'
import { createJobQueue } from '../server/jobs/queue.js'

export interface Lease {
  jobId: string
  attempt: number
  token: string
}

export interface CheckedPart {
  text: string
  visibleEventIds?: readonly string[]
}

export type ConfirmedOutcome = (
  | { status: 'failed', actual: bigint }
  | { status: 'succeeded', actual: bigint, result: CompletedText, visibleEventIds?: readonly string[] }) & { usage?: {input:number,output:number,cached?:number} }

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
export interface JobProvider<Context> {
  send(attemptId: string, context: Context, publish: (part: CheckedPart) => Promise<void>, signal: AbortSignal, meter?: MeteringObserver): Promise<Outcome>
  lookup(attemptId: string, signal: AbortSignal): Promise<Outcome>
}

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

export function createInterpretationWorker(deps: WorkerDependencies, provider: JobProvider<JobContext>) {
  const sessions = createSessionService(deps.catalog, deps.sessions)
  const reading = createReadingService(deps.catalog, sessions, deps.sessions, deps.readingContent)
  const history = createHistoryService(deps.catalog, sessions, reading, deps.readingContent, deps.sessions)
  const charts = createChartRecords(deps.sessions)
  const resources = createJobResources(deps.sessions, history, reading, charts)
  const queue = createJobQueue(deps.transaction, deps.sessions.commandKey, resources, deps.sessions.now)
  return { runOnce: (workerId: string) => runWorkerOnce(workerId, queue.worker, provider) }
}
