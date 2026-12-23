/**
 * 解读任务的上下文准备与结果保存。
 *
 * 为牌局和命盘提供统一的资源检查、输出校验和结果保存接口。
 */

import type { RowDataPacket } from 'mysql2/promise'
import { Value } from '@sinclair/typebox/value'
import { CompletedTextSchema, type ChartFields, type CompletedText, type JobInput,
  type ReadingInterpretation, type ReadingRecoveryView } from '../../contracts/models.js'
import type { Tx } from '../../db/client.js'
import type { createChartRecords } from '../chart/records.js'
import type { createHistoryService } from '../history/receipt.js'
import { assertReadingVersion, getFork, isPrivate, temporaryLifetime } from '../history/temporary.js'
import { updateResource } from '../identity/guard.js'
import type { Actor } from '../identity/session.js'
import { assertDeletionBarrier } from '../privacy/erase.js'
import { createPrivacyService, type AllowedContext, type PrivacyRef } from '../privacy/memory.js'
import { SessionError } from '../table/errors.js'
import type { createReadingService } from '../table/reveal.js'
import type { SessionDeps } from '../table/session.js'
import { usableInterpretations } from '../ai/prompts.js'
import { shanghaiDay } from '../table/daily.js'
import { loadReading } from '../table/turn.js'
import type { JobResources } from './queue.js'

type ReadingInput = Extract<JobInput, { readingId: string }>
type ChartInput = Extract<JobInput, { chartId: string }>
type AuthorizedRef = { source: PrivacyRef; eventId?: string }
type Resource = { kind: 'reading' | 'chart'; id: string }

export type JobContext =
  | { kind: 'reading'; purpose: ReadingInput['purpose']; allowed: AllowedContext;
      reading: ReadingRecoveryView['reading']; answers: ReadingRecoveryView['answers'];
      dailyDay?: string; followUpDay?: string; savedAnswerRevision?: number; corrects?: string; prior: ReadingInterpretation[]; answer?: string }
  | { kind: 'chart'; purpose: ChartInput['purpose']; allowed: AllowedContext;
    fields: ChartFields; initial?: CompletedText; prior?: { question: string; response: CompletedText }[]; answer?: string
  }

const emptyContext = (): AllowedContext => ({ quotes: [], memories: [] })

/**
 * 创建任务资源端口（inspect / validateOutput / materialize）。
 *
 * inspect 在入队、派发和输出时复查资源状态，仅在派发阶段收集适用的手记和记忆。
 * validateOutput 复核派发时的授权来源，materialize 将完成的解读写回牌局或命盘。
 */
export function createJobResources(
  deps: SessionDeps,
  history: ReturnType<typeof createHistoryService>,
  readings: ReturnType<typeof createReadingService>,
  charts: ReturnType<typeof createChartRecords>,
) {
  const now = deps.now ?? Date.now

  async function checkReadingSource(tx: Tx, actor: Actor, id: string) {
    await assertDeletionBarrier(tx, actor, { kind: 'reading', id })
    const fork = await getFork(tx, id)
    if (fork) await assertReadingVersion(tx, fork.source_id, fork.source_version)
    return loadReading(tx, actor, id, now)
  }

  async function readingTarget(tx: Tx, actor: Actor, input: ReadingInput) {
    const row = await checkReadingSource(tx, actor, input.readingId)
    if (row.revision !== input.expectedVersion || row.current_turn !== input.turn) throw new SessionError(409)
    const target = { kind: 'reading' as const, id: row.id, version: row.revision }
    return { row, target: { target, turn: input.turn } }
  }

  async function chartTarget(tx: Tx, actor: Actor, input: ChartInput) {
    await assertDeletionBarrier(tx, actor, { kind: 'chart', id: input.chartId })
    const follow = await charts.followUpTarget(tx, actor, input.chartId)
    if (follow.target.version !== input.expectedVersion) throw new SessionError(409)
    return { ...follow, target: { kind: 'chart' as const, id: input.chartId, version: input.expectedVersion } }
  }

  const inspect: JobResources<JobContext>['inspect'] = async (tx, actor, input, phase) => {
    const privacy = createPrivacyService(tx, now)
    if (input.purpose === 'follow_up' && !input.answer.trim()) throw new SessionError(422)
    if ('readingId' in input) {
      const { row, target } = await readingTarget(tx, actor, input)
      const completed = row.snapshot.interpretations ?? []
      if (input.purpose === 'group' && (row.final_requested || !row.group_ends.includes(row.shown) ||
          completed.some(previous => previous.purpose === 'group' && previous.shown === row.shown))) throw new SessionError(409)
      if (input.purpose === 'final' && (!row.final_requested || completed.some(previous => previous.purpose === 'final'))) {
        throw new SessionError(409)
      }
      const recover = await readings.getReading(tx, actor, input.readingId)
      if (input.purpose === 'follow_up' && !input.parentJobId && (row.final_requested || completed.length)) throw new SessionError(409)
      if (input.purpose === 'follow_up' && input.parentJobId && !recover.interpretations?.some(p => p.id === input.parentJobId)) throw new SessionError(409)
      const latest = recover.answers.at(-1)
      const saved = input.purpose === 'follow_up' && latest?.revision === row.revision && latest.answer === input.answer ? latest : undefined
      const corrects = saved?.corrects
      if (input.purpose === 'follow_up' && input.corrects !== undefined && input.corrects !== corrects) throw new SessionError(422)
      if (corrects && !recover.interpretations?.some(p => p.id === corrects)) throw new SessionError(422)
      const fork = await getFork(tx, row.id)
      const [[daily]] = await tx.execute<RowDataPacket[]>(
        'SELECT shanghai_day FROM erasure_daily_readings WHERE actor_id = ? AND reading_id = ?', [actor.id, fork?.source_id ?? row.id])
      const answer = input.purpose === 'follow_up' ? input.answer : undefined
      const allowed = phase === 'dispatch' && !await isPrivate(tx, actor, row.id)
        ? await privacy.contextFor(actor, target.target, target.turn, answer)
        : emptyContext()
      return { resource: { kind: 'reading', id: row.id },
        turnKey: input.purpose === 'final' ? 'final' : input.purpose === 'group' ? input.turn : String(row.revision),
        remainingCalls: input.purpose === 'group' ? row.group_ends.filter(end => end >= row.shown).length : 1,
        expiresAt: row.expires_ms,
        context: { kind: 'reading', purpose: input.purpose, allowed, reading: recover.reading,
          ...(input.purpose === 'follow_up' && { followUpDay: shanghaiDay(new Date(now())) }),
          ...(saved && { savedAnswerRevision: row.revision }), ...(corrects && { corrects }), ...(daily && { dailyDay: String(daily.shanghai_day) }), answers: recover.answers, prior: usableInterpretations(completed, recover.answers, corrects),
          ...(answer !== undefined && { answer }) } }
    }
    const resource = { kind: 'chart' as const, id: input.chartId }
    const window = await charts.jobWindow(tx, actor, input.chartId)
    const expiresAt = window.expiresAt ?? now() + temporaryLifetime
    if (input.purpose === 'initial') {
      const fields = await charts.loadInitialContext(tx, actor, input.chartId, input.expectedVersion)
      return { resource: { ...resource, id: window.sourceId ?? resource.id },
        turnKey: 'initial', remainingCalls: 1, expiresAt,
        context: { kind: 'chart', purpose: 'initial', fields, allowed: emptyContext() } }
    }
    const turn = await chartTarget(tx, actor, input)
    const { chartId, version, sourceId, initial, followUps, ...fields } = await charts.readChart(tx, actor, input.chartId)
    if (!initial) throw new SessionError(409)
    const { sourceJobId, followUp: ignoredTurn, ...firstInterpretation } = initial
    const prior = followUps.flatMap(({ sourceJobId: ignoredId, followUp, ...response }) =>
      followUp?.contextRestricted === false ? [{ question: followUp.question, response }] : [])
    const allowed = phase === 'dispatch' && !turn.private
      ? await privacy.contextFor(actor, turn.target, turn.turn, input.answer) : emptyContext()
    return { resource, turnKey: String(turn.target.version), remainingCalls: 1, expiresAt,
      context: { kind: 'chart', purpose: 'follow_up', fields, allowed, initial: firstInterpretation, prior, answer: input.answer }
    }
  }

  async function materialize(
    tx: Tx, actor: Actor, input: JobInput, completed: CompletedText, jobId: string,
    refs?: readonly AuthorizedRef[],
  ) {
    if (!Value.Check(CompletedTextSchema, completed) || !completed.text.trim()) throw new SessionError(422)
    if (completed.sourceJobId !== undefined || completed.followUp !== undefined) throw new SessionError(422)
    const contextRestricted = refs === undefined || refs.length > 0
    const { context } = await inspect(tx, actor, input, 'output')
    if ('chartId' in input) {
      const followUp = input.purpose === 'follow_up' ? { question: input.answer, parentJobId: input.parentJobId, contextRestricted } : undefined
      const official = { ...completed, sourceJobId: jobId, ...(followUp && { followUp }) }
      if (input.purpose === 'initial') {
        const { chart, saved } = await charts.sealInitial(tx, input.chartId, official)
        return { resultId: jobId, resourceVersion: chart.version, chartId: chart.chartId, durable: saved }
      }
      const chart = await charts.appendFollowUp(tx, actor, input.chartId, input.expectedVersion, official)
      const window = await charts.jobWindow(tx, actor, chart.chartId)
      return { resultId: jobId, resourceVersion: chart.version, chartId: chart.chartId, durable: window.expiresAt === null }
    }
    const { row } = await readingTarget(tx, actor, input)
    const resourceVersion = row.revision + 1
    const readingFollowUp = input.purpose === 'follow_up' && context.kind === 'reading' ? {
      question: input.answer, contextRestricted,
      ...(input.parentJobId && { parentJobId: input.parentJobId }),
      ...(context.corrects && { corrects: context.corrects }),
      ...(context.savedAnswerRevision && { savedAnswerRevision: context.savedAnswerRevision }),
    } : undefined
    const item: ReadingInterpretation = {
      id: jobId, revision: resourceVersion, turn: input.turn, purpose: input.purpose, shown: row.shown, completed,
      contextRestricted, ...(readingFollowUp && { followUp: readingFollowUp }),
    }
    const interpretations = [...(row.snapshot.interpretations ?? []), item]
    await updateResource(tx, actor, { kind: 'reading', id: row.id, version: row.revision }, { version: resourceVersion })
    await tx.execute("UPDATE table_readings SET revision = ?, snapshot = JSON_SET(snapshot, '$.interpretations', CAST(? AS JSON)) WHERE id = ?",
      [resourceVersion, JSON.stringify(interpretations), row.id])
    const durable = actor.kind === 'account' && !await isPrivate(tx, actor, row.id) &&
      (await history.tryArchive(tx, actor, row.id, resourceVersion)).saved
    return { ...(input.purpose === 'group' ? {} : { resultId: jobId }), resourceVersion, durable }
  }

  async function validateOutput(
    tx: Tx, actor: Actor, input: JobInput, lines: readonly AuthorizedRef[], visibleEventIds: readonly string[] = [],
  ) {
    if (!lines.length && !visibleEventIds.length) return
    const privacy = createPrivacyService(tx, now)
    const target = 'readingId' in input
      ? (await readingTarget(tx, actor, input)).target
      : input.purpose === 'follow_up' ? await chartTarget(tx, actor, input) : undefined
    if (!target || !await privacy.validateFrozenOutput(actor, target, lines, visibleEventIds,
      input.purpose === 'follow_up' ? input.answer : undefined)) throw new SessionError(409)
  }

  async function assertResultVisible(
    tx: Tx, actor: Actor, resource: Resource, link: { resourceVersion?: number; chartId?: string }, durable: boolean,
  ) {
    await assertDeletionBarrier(tx, actor, resource)
    if (durable && actor.kind === 'account') return
    if (resource.kind === 'chart') {
      const id = link.chartId ?? resource.id
      await assertDeletionBarrier(tx, actor, { kind: 'chart', id })
      const chart = await charts.readChart(tx, actor, id)
      await charts.jobWindow(tx, actor, id)
      if (link.resourceVersion !== undefined && chart.version < link.resourceVersion) throw new SessionError(409)
    } else {
      const row = await checkReadingSource(tx, actor, resource.id)
      if (link.resourceVersion !== undefined && row.revision < link.resourceVersion) throw new SessionError(409)
    }
  }

  async function validateParent(tx: Tx, actor: Actor, input: JobInput) {
    if (input.purpose !== 'follow_up') return false
    if ('readingId' in input) {
      await readingTarget(tx, actor, input)
      const visible = await readings.getReading(tx, actor, input.readingId)
      return Boolean(visible.interpretations?.some(entry => entry.id === input.parentJobId))
    }
    await chartTarget(tx, actor, input)
    const chart = await charts.readChart(tx, actor, input.chartId)
    return chart.initial?.sourceJobId === input.parentJobId ||
      chart.followUps.some(entry => entry.sourceJobId === input.parentJobId)
  }

  return { inspect, materialize, validateOutput, assertResultVisible, validateParent }
}
