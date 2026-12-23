/**
 * 持久化解读任务队列。
 *
 * 覆盖 enqueue / claim / lease renew / prepare / publish / unknown / finish / retry：入队时预占额度，Worker 用 `FOR UPDATE SKIP LOCKED` 领取，完成时物化结果并结算。
 * API 与 Worker 通过 MySQL 共享任务、事件、计费及资源状态。
 */

import { randomUUID } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import { commandDigest, once, type Tx } from '../../db/client.js'
import type { Lease, WorkerQueue } from '../../apps/worker.js'
import { SessionError } from '../table/errors.js'

import type { CompletedText, JobInput, JobView } from '../../contracts/models.js'
import { AdmissionError, release, settle, trim } from '../access/ledger.js'
import { dispatch, reserve } from '../access/admission.js'
import { lockEligibleGrant } from '../access/grants.js'
import { IdentityError, lockActor } from '../identity/guard.js'
import { makeActor, type Actor, type IdentityDeps } from '../identity/session.js'
import { assertDeletionBarrier } from '../privacy/erase.js'
import type { AllowedContext, PrivacyRef } from '../privacy/memory.js'
import { canReadJobResult } from './visibility.js'
import { disposeRow } from './disposal.js'
import { SupersededShortPending, supersededShortStatus } from './short-settlement.js'
export { disposeJobs, disposeSupersededJobs, disposeExpiredJobs } from './disposal.js'
import { parseEventCursor, appendEvent, followEvents } from './events.js'

/**
 * 领取一个可执行任务。
 *
 * 用 FOR UPDATE SKIP LOCKED 跳过其他事务已锁定的行，领取排队任务或租约到期的运行中、核对中任务。
 * 已派发的任务被重新领取时进入 reconciling，避免重复发送。常规写入需要核对租约令牌。
 */
export async function claim(tx: Tx, workerId: string): Promise<Lease | undefined> {
  if (!workerId || workerId.length > 128) throw new TypeError('Invalid worker identifier')
  const [[job]] = await tx.query<RowDataPacket[]>(`
    SELECT id, attempt, attempt_id, status, disposed FROM interpretation_jobs
    WHERE status = 'queued' OR (status IN ('running','reconciling') AND lease_until <= UTC_TIMESTAMP(6))
    ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
  `)
  if (!job) return undefined
  const token = randomUUID()
  await tx.execute(`
    UPDATE interpretation_jobs SET status = IF(attempt_id IS NULL, 'running', 'reconciling'),
      worker_id = ?, lease_token = ?, lease_until = UTC_TIMESTAMP(6) + INTERVAL 60 SECOND WHERE id = ?
  `, [workerId, token, job.id])
  const status = job.attempt_id ? 'reconciling' : 'running'
  if (job.status !== status && !job.disposed) await appendEvent(tx, job.id, { type: 'status', status })
  return { jobId: job.id, attempt: job.attempt, token }
}

/**
 * 在事务内锁定并验证 Worker 当前租约。
 *
 * `drainDisposedAttempt` 允许已作废但仍有 `attempt_id` 的任务完成一次“迟到账单”结算；
 * 正常路径还会在读时钟后确认 lease 未过期（先拿锁再读时间，避免等待期间租约已失效）。
 */
export async function lockLease(tx: Tx, lease: Lease, drainDisposedAttempt = false) {
  const [[row]] = await tx.execute<RowDataPacket[]>(`
    SELECT * FROM interpretation_jobs WHERE id = ? AND attempt = ? AND (
      (lease_token = ? AND status IN ('running','reconciling')) OR
      (? AND disposed AND attempt_id IS NOT NULL)
    ) FOR UPDATE
  `, [lease.jobId, lease.attempt, lease.token, drainDisposedAttempt])
  if (!row) throw new SessionError(409)
  if (drainDisposedAttempt && row.disposed) return row
  // Read the clock after acquiring the lock, including any wait.
  const [[valid]] = await tx.execute<RowDataPacket[]>(
    'SELECT 1 FROM interpretation_jobs WHERE id = ? AND lease_until > UTC_TIMESTAMP(6)', [lease.jobId])
  if (!valid) throw new SessionError(409)
  return row
}

/** 任务指向的业务资源；reading 与 chart 共享同一套队列，但物化与可见性规则不同。 */
export interface ResourceRef {
  kind: 'reading' | 'chart'
  id: string
}

/** 模型输出中可引用的一行隐私来源；eventId 用于恢复/交付可见性。 */
export interface DispatchLine { source: PrivacyRef; eventId?: string }
/**
 * 任务与领域服务之间的端口（由 `jobs/recovery.ts` 实现）。
 *
 * `inspect` 在入队/派发/输出三个时刻校验并构造上下文；`validateOutput`、`materialize` 在发布/完成时保护引用与结果。
 */
export interface JobResources<Context extends { allowed: AllowedContext }> {
  inspect(tx: Tx, actor: Actor, input: JobInput, phase: 'admit' | 'dispatch' | 'output'): Promise<{
    resource: ResourceRef
    turnKey: string
    remainingCalls: number
    expiresAt?: number
    context: Context
  }>
  validateOutput(tx: Tx, actor: Actor, input: JobInput, lines: readonly DispatchLine[], visibleEventIds?: readonly string[]): Promise<void>
  validateParent?(tx: Tx, actor: Actor, input: Extract<JobInput, { purpose: 'follow_up' }>): Promise<boolean>
  assertResultVisible?(tx: Tx, actor: Actor, resource: ResourceRef, link: { resourceVersion?: number; chartId?: string }, durable: boolean): Promise<void>
  materialize(tx: Tx, actor: Actor, input: JobInput, result: CompletedText, jobId: string, lines?: readonly DispatchLine[]): Promise<{ resultId?: string; resourceVersion?: number; chartId?: string; durable?: boolean }>
}

const resourceOf = (input: JobInput): ResourceRef => 'readingId' in input
  ? { kind: 'reading', id: input.readingId } : { kind: 'chart', id: input.chartId }

async function ownerRow(tx: Tx, actor: Actor, id: string) {
  await lockActor(tx, actor)
  const [[row]] = await tx.execute<RowDataPacket[]>(
    'SELECT * FROM interpretation_jobs WHERE actor_id = ? AND id = ? FOR UPDATE', [actor.id, id])
  if (!row) throw new IdentityError(404)
  await assertDeletionBarrier(tx, actor, { kind: row.resource_kind, id: row.resource_id })
  return row
}

async function assertReplayRevision(tx: Tx, actor: Actor, job: RowDataPacket) {
  if (!job.resource_link?.resourceVersion) return
  const id = job.resource_link.chartId ?? job.resource_id
  const [[current]] = await tx.execute<RowDataPacket[]>(`
    SELECT version FROM actor_resources WHERE actor_id = ? AND kind = ? AND id = ? AND NOT deleted
  `, [actor.id, job.resource_kind, id])
  if (!current || current.version !== job.resource_link.resourceVersion) throw new SessionError(409)
}

function jobView(row: RowDataPacket): JobView {
  // 任务错误统一由 status/事件表达；公共 JobView 的 error 字段保持 null，避免泄露内部异常文本。
  return { jobId: row.id, attempt: row.attempt, status: row.status, result: row.result ?? null, error: null, ...row.resource_link }
}

/**
 * 同一资源版本不能并行处理多个任务。共享去重资源 ID 的任务也要等已派发或结果未知的调用结算。
 * 注意 `ownJob` 在 retry 时排除当前行，否则重试会被自己挡住。
 */
async function assertSlotAvailable(tx: Tx, resource: ResourceRef, version: number, canonical: string, ownJob = '') {
  const [[busy]] = await tx.execute<RowDataPacket[]>(`
    SELECT 1 FROM interpretation_jobs j LEFT JOIN model_cost_attempts a ON a.id = j.attempt_id
    WHERE j.resource_kind = ? AND j.id <> ? AND (
      (j.resource_id = ? AND j.resource_version = ? AND NOT j.disposed AND j.status IN ('queued','running','reconciling'))
      OR (j.dedupe_resource_id = ? AND a.status IN ('dispatched','unknown'))
    ) LIMIT 1`, [resource.kind, ownJob, resource.id, version, canonical])
  if (busy) throw new SessionError(409)
}

async function admitHold(tx: Tx, actor: Actor, input: JobInput, id: string, remainingCalls: number, sourceKey: string, available?: (tx: Tx) => Promise<boolean>) {
  const grant = await lockEligibleGrant(tx, actor)
  if (!grant) throw new AdmissionError(410)
  if (available && !await available(tx)) throw new AdmissionError(429)
  const follow = input.purpose === 'follow_up'
  const hold = await reserve(tx, {
    actor, grant, resource: resourceOf(input), remainingCalls, sourceKey,
    bucket: follow ? 'followUp' : 'base', purpose: follow ? id : 'base'
  })
  if (hold.state !== 'open') throw new SessionError(409)
  const [[pending]] = await tx.execute<RowDataPacket[]>(`SELECT 1 FROM model_cost_attempts
    WHERE hold_id = ? AND status IN ('dispatched', 'unknown') LIMIT 1`, [hold.id])
  if (pending) throw new SessionError(409)
  return hold
}

/**
 * 构造任务队列门面。
 *
 * Worker 操作通过 run 开启事务。入队、查询和重试使用调用方的事务。
 * resources 负责校验资源与保存结果，available 用于额外检查模型是否可用。
 */
export function createJobQueue<Context extends { allowed: AllowedContext }>(run: IdentityDeps['transaction'], commandKey: Buffer, resources: JobResources<Context>, now: () => number = Date.now,
  available?: (tx: Tx) => Promise<boolean>) {
  async function enqueue(tx: Tx, actor: Actor, input: JobInput, key: string, sourceKey: string, waitForShort = false) {
    if (!key || Buffer.byteLength(key) > 255) throw new SessionError(422)
    const resource = resourceOf(input)
    await assertDeletionBarrier(tx, actor, resource)
    if (input.purpose === 'follow_up' && input.parentJobId && !await resources.validateParent?.(tx, actor, input)) {
      const parent = await ownerRow(tx, actor, input.parentJobId)
      if (parent.disposed || parent.status !== 'complete' || parent.resource_kind !== resource.kind ||
        parent.resource_id !== resource.id) throw new SessionError(409)
    }
    const digest = commandDigest(commandKey, input)
    return once(tx, {
      actor: actor.id, action: 'interpretation.enqueue', key, digest,
      reference: (view: JobView) => ({ id: view.jobId, version: 1 }),
      replay: async (_tx, _actor, ref) => {
        const row = await readable(tx, actor, ref.id)
        if (row.status !== 'complete') await resources.inspect(tx, actor, input, 'admit')
        else await assertReplayRevision(tx, actor, row)
        return jobView(row)
      },
    }, async () => {
      const [[completed]] = await tx.execute<RowDataPacket[]>(`SELECT id FROM interpretation_jobs
        WHERE actor_id = ? AND resource_kind = ? AND resource_id = ? AND input_digest = ?
          AND status = 'complete' AND NOT disposed LIMIT 1`, [actor.id, resource.kind, resource.id, digest])
      if (completed) {
        const row = await readable(tx, actor, completed.id)
        await assertReplayRevision(tx, actor, row)
        return jobView(row)
      }
      const stage = await resources.inspect(tx, actor, input, 'admit')
      const [[existing]] = await tx.execute<RowDataPacket[]>(`
        SELECT * FROM interpretation_jobs WHERE resource_kind = ? AND dedupe_resource_id = ?
          AND turn_key = ? AND purpose = ? AND live_purpose = 1 FOR UPDATE
      `, [stage.resource.kind, stage.resource.id, stage.turnKey, input.purpose])
      if (existing && input.purpose === 'initial' && !existing.durable && existing.expires_ms <= now()) {
        await disposeRow(tx, existing, true)
      } else if (existing) {
        if (existing.actor_id !== actor.id || !existing.input_digest.equals(digest)) throw new SessionError(409)
        return jobView(await readable(tx, actor, existing.id))
      }
      if (waitForShort && input.purpose === 'final' && 'readingId' in input) {
        const target = { actorId: actor.id, readingId: input.readingId, version: input.expectedVersion }
        const status = await supersededShortStatus(tx, target)
        if (status === 'dispatched') throw new SupersededShortPending(target)
        if (status === 'unknown') throw new AdmissionError(429)
      }
      await assertSlotAvailable(tx, resource, input.expectedVersion, stage.resource.id)
      const id = randomUUID()
      const hold = await admitHold(tx, actor, input, id, stage.remainingCalls, sourceKey, available)
      await tx.execute(`
        INSERT INTO interpretation_jobs (id, actor_id, resource_kind, resource_id, dedupe_resource_id, resource_version,
          turn_key, purpose, input_digest, input_body, hold_id, expires_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(6))
      `, [id, actor.id, resource.kind, resource.id, stage.resource.id, input.expectedVersion, stage.turnKey, input.purpose, digest,
        JSON.stringify(input), hold.id, Math.min(stage.expiresAt ?? Infinity, now() + 86_400_000)])
      await appendEvent(tx, id, { type: 'status', status: 'queued' })
      return jobView(await ownerRow(tx, actor, id))
    })
  }

  async function deliveryFields(tx: Tx, job: RowDataPacket, ids?: readonly string[], official = false) {
    if (!ids?.length) return {}
    const lines: DispatchLine[] = job.authorized_refs ?? []
    if (ids.length > 128 || new Set(ids).size !== ids.length || ids.some(id => !lines.some(line => line.eventId === id))) {
      throw new SessionError(422)
    }
    const [[event]] = await tx.execute<RowDataPacket[]>(`SELECT turn_id FROM privacy_events WHERE id = ?
      AND actor_id = ? AND reading_id = ? AND reading_version = ?`, [ids[0], job.actor_id, job.resource_id, job.resource_version])
    if (!event) throw new SessionError(409)
    for (const id of ids) {
      await tx.execute(`INSERT INTO interpretation_deliveries (event_id,job_id,attempt,official) VALUES (?,?,?,?)
        ON DUPLICATE KEY UPDATE official = official OR ?`, [id, job.id, job.attempt, official, official])
    }
    return {
      eventIds: [...ids], ackTarget: {
        turn: event.turn_id, target: { kind: job.resource_kind, id: job.resource_id, version: job.resource_version },
      }
    }
  }

  async function workerOwner(tx: Tx, lease: Lease, drainDisposedAttempt = false) {
    const [[row]] = await tx.execute<RowDataPacket[]>(`
      SELECT a.id, a.kind FROM actors a JOIN interpretation_jobs j ON j.actor_id = a.id WHERE j.id = ?
    `, [lease.jobId])
    if (!row) throw new IdentityError(404)
    const actor = makeActor(row.id, row.kind)
    await lockActor(tx, actor)
    const job = await lockLease(tx, lease, drainDisposedAttempt)
    return { actor, job }
  }

  const worker: WorkerQueue<Context> = {
    claim: workerId => run(tx => claim(tx, workerId)),
    renew: lease => run(async tx => {
      const { actor, job } = await workerOwner(tx, lease, true)
      if (job.disposed) return
      if (job.status === 'running' && job.attempt_id) {
        try {
          await assertDeletionBarrier(tx, actor, resourceOf(job.input_body))
          await resources.inspect(tx, actor, job.input_body, 'output')
          await resources.validateOutput(tx, actor, job.input_body, job.authorized_refs ?? [])
        } catch (error) {
          if (!(error instanceof IdentityError || error instanceof SessionError)) throw error
          // The content lease is revoked. Its existing provider response can still supply the invoice.
          await disposeRow(tx, job, true)
          return
        }
      }
      await tx.execute('UPDATE interpretation_jobs SET lease_until = UTC_TIMESTAMP(6) + INTERVAL 60 SECOND WHERE id = ?', [lease.jobId])
    }),
    prepare: lease => run(async tx => {
      const { actor, job } = await workerOwner(tx, lease)
      if (job.attempt_id) return { kind: 'lookup', attemptId: job.attempt_id }
      const input: JobInput = job.input_body
      await tx.query('SAVEPOINT job_dispatch')
      try {
        if (job.expires_ms !== null && job.expires_ms <= now()) throw new SessionError(410)
        await assertDeletionBarrier(tx, actor, resourceOf(input))
        const { context } = await resources.inspect(tx, actor, input, 'dispatch')
        const attemptId = randomUUID()
        const result = await dispatch(tx, { actor, holdId: job.hold_id, attemptId })
        if (input.purpose === 'final') await trim(tx, job.hold_id, 0)
        if (!result.dispatched) throw new SessionError(409)
        await tx.execute('INSERT INTO attempt_metering(attempt_id,purpose,queued_at) SELECT ?,?,created_at FROM interpretation_jobs WHERE id=?',[attemptId,input.purpose,job.id])
        const lines = [...context.allowed.quotes, ...context.allowed.memories].map(({ source, eventId }) => ({ source, eventId }))
        await tx.execute('UPDATE interpretation_jobs SET attempt_id = ?, authorized_refs = ? WHERE id = ?', [attemptId, JSON.stringify(lines), job.id])
        return { kind: 'send' as const, attemptId, context }
      } catch (error) {
        if (!(error instanceof SessionError || error instanceof IdentityError || error instanceof AdmissionError)) throw error
        await tx.query('ROLLBACK TO SAVEPOINT job_dispatch')
        if (error instanceof AdmissionError && error.statusCode === 429) {
          await release(tx, job.hold_id)
          await tx.execute("UPDATE interpretation_jobs SET status = 'failed', lease_token = NULL WHERE id = ?", [job.id])
          await appendEvent(tx, job.id, { type: 'status', status: 'failed' })
        } else {
          await disposeRow(tx, job, true)
        }
        return undefined
      }
    }),
    selected: (lease,attemptId,tag)=>run(async tx=>{
      const {job}=await workerOwner(tx,lease)
      if(job.attempt_id!==attemptId || job.disposed || job.status!=='running') throw new SessionError(409)
      const allowed=tag.provider==='bailian' ? ['qwen4-max'] : ['deepseek-flash','deepseek-v4-pro']
      if(!allowed.includes(tag.model)) throw new SessionError(422)
      // Hash the configuration version so arbitrary deployment strings never enter reports.
      await tx.execute('UPDATE attempt_metering SET provider=?,model=?,price_version=SHA2(?,256) WHERE attempt_id=?',
        [tag.provider,tag.model,tag.priceVersion,attemptId])
    }),
    publish: (lease, part) => run(async tx => {
      const { actor, job } = await workerOwner(tx, lease)
      if (job.expires_ms !== null && job.expires_ms <= now()) throw new SessionError(410)
      if (job.status !== 'running' || !job.attempt_id || !part.text || part.text.length > 4096 || job.sequence_number >= 128) {
        throw new SessionError(409)
      }
      await assertDeletionBarrier(tx, actor, resourceOf(job.input_body))
      await resources.inspect(tx, actor, job.input_body, 'output')
      await resources.validateOutput(tx, actor, job.input_body, job.authorized_refs ?? [])
      const delivery = await deliveryFields(tx, job, part.visibleEventIds)
      await appendEvent(tx, job.id, { type: 'section', text: part.text, ...delivery })
    }),
    unknown: (lease, attemptId, usage) => run(async tx => {
      const { job } = await workerOwner(tx, lease, true)
      if (job.attempt_id !== attemptId) throw new SessionError(409)
      if (job.disposed) {
        // Disposal revokes events even while a skipped short's invoice is pending.
        if (job.status === 'reconciling') await settle(tx, { holdId: job.hold_id, attemptId, status: 'unknown', usage })
        return
      }
      await settle(tx, { holdId: job.hold_id, attemptId, status: 'unknown', usage })
      if (job.status !== 'reconciling') await appendEvent(tx, job.id, { type: 'status', status: 'reconciling' })
      await tx.execute(`UPDATE interpretation_jobs SET status = 'reconciling', worker_id = NULL,
        lease_token = NULL, lease_until = UTC_TIMESTAMP(6) + INTERVAL 60 SECOND WHERE id = ?`, [job.id])
    }),
    finish: (lease, attemptId, outcome) => run(async tx => {
      // An erased job may still receive a real, late invoice. Accounting alone
      // survives erasure. The discarded lease cannot publish any job content.
      const [[owner]] = await tx.execute<RowDataPacket[]>(`
        SELECT a.id, a.kind FROM actors a JOIN interpretation_jobs j ON j.actor_id = a.id WHERE j.id = ?
      `, [lease.jobId])
      if (!owner) throw new IdentityError(404)
      const actor = makeActor(owner.id, owner.kind)
      await lockActor(tx, actor)
      const [[disposed]] = await tx.execute<RowDataPacket[]>(`SELECT * FROM interpretation_jobs
        WHERE id = ? AND attempt = ? AND attempt_id = ? AND disposed FOR UPDATE`, [lease.jobId, lease.attempt, attemptId])
      const job = disposed ?? await lockLease(tx, lease)
      if (attemptId !== job.attempt_id) throw new SessionError(409)
      const invoice = { holdId: job.hold_id, attemptId, status: outcome.status, actual: outcome.actual, usage:outcome.usage }
      if (job.disposed) {
        await settle(tx, invoice)
        await tx.execute("UPDATE interpretation_jobs SET status = 'cancelled', lease_token = NULL WHERE id = ?", [job.id])
        return
      }
      if (outcome.status === 'failed') {
        await settle(tx, invoice)
        if (job.resource_kind === 'chart') {
          // Keep the sequence high-water mark so the failure follows even a deleted section cursor.
          await tx.execute(`DELETE FROM interpretation_events
            WHERE job_id = ? AND attempt = ? AND JSON_UNQUOTE(JSON_EXTRACT(body, '$.type')) = 'section'`, [job.id, job.attempt])
        }
        await tx.execute("UPDATE interpretation_jobs SET status = 'failed', lease_token = NULL WHERE id = ?", [job.id])
        await appendEvent(tx, job.id, { type: 'status', status: 'failed' })
        return
      }
      await tx.query('SAVEPOINT job_completion')
      try {
        if (job.expires_ms !== null && job.expires_ms <= now()) throw new SessionError(410)
        await assertDeletionBarrier(tx, actor, resourceOf(job.input_body))
        await resources.inspect(tx, actor, job.input_body, 'output')
        await resources.validateOutput(tx, actor, job.input_body, job.authorized_refs ?? [], outcome.visibleEventIds)
        const delivery = await deliveryFields(tx, job, outcome.visibleEventIds, true)
        const { resultId, resourceVersion, chartId, durable } = await resources.materialize(tx, actor, job.input_body, outcome.result, job.id, job.authorized_refs ?? [])
        const result = { text: outcome.result.text, generatedAt: new Date(now()).toISOString() }
        await tx.execute("UPDATE interpretation_jobs SET status = 'complete', result = ?, resource_link = ?, durable = ?, lease_token = NULL WHERE id = ?",
          [JSON.stringify(result), JSON.stringify({ resourceVersion, chartId, ...delivery }), durable ?? false, job.id])
        const debit = await settle(tx, { ...invoice, ...(resultId && { resultId }) })
        if (resultId && !debit.userCompleted) {
          // Discard the candidate but retain the canonical accounting identity.
          await tx.query('ROLLBACK TO SAVEPOINT job_completion')
          await settle(tx, { ...invoice, resultId })
          await tx.execute(`UPDATE interpretation_jobs SET status = 'cancelled', disposed = TRUE, lease_token = NULL,
            input_body = NULL, authorized_refs = NULL WHERE id = ?`, [job.id])
          await tx.execute('DELETE FROM interpretation_events WHERE job_id = ?', [job.id])
          return
        }
        await appendEvent(tx, job.id, { type: 'complete', result, ...delivery })
      } catch (error) {
        if (!(error instanceof IdentityError || error instanceof SessionError)) throw error
        await tx.query('ROLLBACK TO SAVEPOINT job_completion')
        await settle(tx, invoice)
        await release(tx, job.hold_id)
        await tx.execute(`UPDATE interpretation_jobs SET status = 'cancelled', disposed = TRUE, lease_token = NULL,
          input_body = NULL, authorized_refs = NULL WHERE id = ?`, [job.id])
        await tx.execute('DELETE FROM interpretation_events WHERE job_id = ?', [job.id])
      }
    }),
  }
  async function readable(tx: Tx, actor: Actor, id: string) {
    const row = await ownerRow(tx, actor, id)
    if (row.disposed || (!row.durable && row.expires_ms !== null && row.expires_ms <= now())) throw new SessionError(410)
    if (row.status === 'complete') {
      if (!await canReadJobResult(tx, actor, id, now)) throw new SessionError(410)
      await resources.assertResultVisible?.(tx, actor, { kind: row.resource_kind, id: row.resource_id }, row.resource_link ?? {}, Boolean(row.durable))
    } else {
      await resources.inspect(tx, actor, row.input_body, 'output')
      if (row.authorized_refs) await resources.validateOutput(tx, actor, row.input_body, row.authorized_refs)
    }
    return row
  }
  async function get(tx: Tx, actor: Actor, id: string) {
    return jobView(await readable(tx, actor, id))
  }
  async function readEvents(tx: Tx, actor: Actor, id: string, cursor?: string) {
    const row = await readable(tx, actor, id)
    let position
    try { position = parseEventCursor(cursor) } catch { throw new SessionError(422) }
    if (position.attempt > row.attempt || (position.attempt === row.attempt && position.sequence > row.sequence_number)) {
      throw new SessionError(422)
    }
    const [items] = await tx.execute<RowDataPacket[]>(`SELECT body FROM interpretation_events
      WHERE job_id = ? AND attempt = ? AND sequence_number > ? ORDER BY sequence_number LIMIT 1`,
      [id, row.attempt, position.attempt === row.attempt ? position.sequence : 0])
    const event: import('../../contracts/models.js').JobEvent | undefined = items[0]?.body
    if (row.status !== 'complete' && event?.type === 'section' && event.eventIds?.length) {
      await resources.validateOutput(tx, actor, row.input_body, row.authorized_refs ?? [], event.eventIds)
    }
    const skipPrivateSections = row.status === 'complete' && row.authorized_refs?.length > 0 && event?.type === 'section'
    if ((!event || skipPrivateSections) && row.status === 'complete' && row.result && (position.attempt !== row.attempt || position.sequence < row.sequence_number)) {
      return {
        event: {
          type: 'complete' as const, attempt: row.attempt, sequence: row.sequence_number, result: row.result,
          ...(row.resource_link?.eventIds && { eventIds: row.resource_link.eventIds, ackTarget: row.resource_link.ackTarget })
        }, done: true
      }
    }
    return { event, done: !event && !['queued', 'running'].includes(row.status) }
  }
  async function retry(tx: Tx, actor: Actor, id: string, key: string, sourceKey: string) {
    if (!key || Buffer.byteLength(key) > 255) throw new SessionError(422)
    const row = await readable(tx, actor, id)
    const digest = commandDigest(commandKey, { id })
    return once(tx, {
      actor: actor.id, action: 'interpretation.retry', key, digest,
      reference: (view: JobView) => ({ id, version: view.attempt }),
      replay: async (_tx, _actor, ref) => ref.id === id && ref.version === row.attempt ? jobView(row) : undefined,
    }, async () => {
      if (row.status === 'complete') return jobView(row)
      if (row.status !== 'failed' || row.disposed) throw new SessionError(409)
      const input: JobInput = row.input_body
      const stage = await resources.inspect(tx, actor, input, 'admit')
      await assertSlotAvailable(tx, resourceOf(input), input.expectedVersion, stage.resource.id, row.id)
      const hold = await admitHold(tx, actor, input, row.id, stage.remainingCalls, sourceKey, available)
      await tx.execute(`UPDATE interpretation_jobs SET attempt = attempt + 1, attempt_id = NULL,
        status = 'queued', created_at = UTC_TIMESTAMP(6), sequence_number = 0, hold_id = ?, worker_id = NULL, lease_until = NULL, authorized_refs = NULL WHERE id = ?`,
        [hold.id, id])
      await tx.execute('DELETE FROM interpretation_events WHERE job_id = ?', [id])
      await appendEvent(tx, id, { type: 'status', status: 'queued' })
      return jobView(await ownerRow(tx, actor, id))
    })
  }
  async function* events(actor: Actor, id: string, cursor?: string, signal?: AbortSignal) {
    const read = (after?: string) => run(tx => readEvents(tx, actor, id, after))
    yield* followEvents(await read(cursor), read, cursor, signal)
  }
  return { worker, enqueue, get, readEvents, events, retry }
}

export async function latestActiveJob(tx: Tx, actor: Actor, resource: ResourceRef, version: number): Promise<string | null> {
  const [[job]] = await tx.execute<RowDataPacket[]>(`SELECT id FROM interpretation_jobs
    WHERE actor_id = ? AND resource_kind = ? AND resource_id = ? AND resource_version = ?
      AND NOT disposed AND status IN ('queued','running','reconciling') ORDER BY created_at DESC, id DESC LIMIT 1`,
    [actor.id, resource.kind, resource.id, version])
  return job?.id ?? null
}
