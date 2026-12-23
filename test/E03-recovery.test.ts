/** 验证已完成的解读分段和游客回执可恢复，同时保持未翻开牌面不可见。 */

import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { createCatalog } from '../contracts/catalog.js'
import { transactionOn, type Tx } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { cardIdentities } from '../deck/schema.js'
import { createChartRecords } from '../server/chart/records.js'
import { cleanTemporary } from '../server/history/cleanup.js'
import { createHistoryService } from '../server/history/receipt.js'
import { getSaved } from '../server/history/snapshots.js'
import { makeActor } from '../server/identity/session.js'
import { createJobResources } from '../server/jobs/recovery.js'
import { createPrivacyService } from '../server/privacy/memory.js'
import { createReadingService } from '../server/table/reveal.js'
import { createSessionService } from '../server/table/session.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')(
  'E03 saves completed reading sections and recovers guest receipts without leaking unseen cards', () =>
  withTestDatabase(async db => {
    await migrate(db)
    const run = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(db, work)
    const account = makeActor(randomUUID(), 'account')
    const guest = makeActor(randomUUID(), 'guest')
    await run(tx => tx.execute("INSERT INTO actors VALUES (?, 'account'), (?, 'guest')", [account.id, guest.id]))
    let now = Date.parse('2026-12-17T08:00:00Z')
    const deps = { commandKey: Buffer.alloc(32, 4), keyVersion: 'test', keys: { test: Buffer.alloc(32, 5) }, now: () => now }
    const catalog = createCatalog({ deckVersion: 'test', meaningVersion: 'test', imageManifestVersion: 'test' })
    const content = () => cardIdentities.map(card => ({ ...card, cues: [{ id: 'cue', text: card.id }] }))
    const sessions = createSessionService(catalog, deps)
    const readings = createReadingService(catalog, sessions, deps, content)
    const history = createHistoryService(catalog, sessions, readings, content, deps)
    const charts = createChartRecords(deps)
    const resources = createJobResources(deps, history, readings, charts)
    const completed = { text: '固定测试结果。', generatedAt: '2026-12-17', modelVersion: 'offline', promptVersion: 'test' }
    const open = async (actor: typeof account, save = true) => {
      const session = await run(tx => sessions.createSession(tx, actor, {
        spread: { id: 'three', version: '1' }, question: '重开夜渡计划',
      }, randomUUID()))
      if (!('selectionIds' in session)) throw new Error('Expected a new selection')
      return run(tx => readings.reveal(tx, actor, {
        sessionId: session.sessionId, selectionIds: session.selectionIds.slice(0, 3), save, key: randomUUID(),
      }))
    }
    const first = await open(account)
    expect(await run(tx => history.tryArchive(tx, account, first.id))).toEqual({ saved: true })
    const once = await run(tx => createPrivacyService(tx, deps.now).sources.write(account, 'memory', {
      scope: { kind: 'personal' }, mode: 'once', text: '只在相关的这次提醒', trigger: '夜渡计划',
      expiresAt: '2027-01-01T00:00:00Z', confirmed: true,
    }))
    const group = { readingId: first.id, turn: first.turn, purpose: 'group', expectedVersion: first.version } as const
    const stage = await run(tx => resources.inspect(tx, account, group, 'dispatch'))
    expect(stage.remainingCalls).toBe(3)
    expect(stage.context.kind === 'reading' && stage.context.reading.cards).toEqual(first.cards)
    const [memory] = stage.context.allowed.memories
    expect(memory?.source.id).toBe(once.id)
    expect(memory?.eventId).toBeDefined()
    const refs = [memory!]
    await run(tx => resources.validateOutput(tx, account, group, refs, [memory!.eventId!]))
    await run(tx => resources.validateOutput(tx, account, group, refs))
    expect((await run(tx => resources.inspect(tx, account, group, 'dispatch'))).context.allowed.memories[0]?.source.id).toBe(once.id)
    expect(await run(tx => resources.materialize(tx, account, group, completed, randomUUID(), refs))).toMatchObject({ durable: true })
    await run(tx => createPrivacyService(tx, deps.now).revoke(account, once.id))
    const updated = (await run(tx => readings.getReading(tx, account, first.id))).reading
    const { reading: revealed } = await run(tx => readings.advance(tx, account, {
      readingId: first.id, expectedTurn: updated.turn, action: 'finish', key: randomUUID(),
    }))
    const final = { readingId: revealed.id, turn: revealed.turn, purpose: 'final', expectedVersion: revealed.version } as const
    const finalStage = await run(tx => resources.inspect(tx, account, final, 'dispatch'))
    expect(finalStage.context.kind === 'reading' && finalStage.context.prior).toEqual([])
    const finalJob = randomUUID()
    expect(await run(tx => resources.materialize(tx, account, final, completed, finalJob))).toMatchObject({ resultId: finalJob, durable: true })
    const followQuestion = '能结合上一轮再说说吗？'
    const followQuestion2 = '继续谈谈这份选择'
    let parentJobId = finalJob
    for (const question of [followQuestion, followQuestion2]) {
      const current = (await run(tx => readings.getReading(tx, account, final.readingId))).reading
      const follow = {
        readingId: current.id, expectedVersion: current.version, turn: current.turn, purpose: 'follow_up' as const,
        parentJobId, answer: question
      }
      const id = randomUUID()
      expect(await run(tx => resources.validateParent(tx, account, follow))).toBe(true)
      await run(tx => resources.materialize(tx, account, follow, completed, id, []))
      parentJobId = id
    }
    const pending = await open(account)
    const scoped = await run(tx => createPrivacyService(tx, deps.now).sources.write(account, 'memory', {
      scope: { kind: 'reading', id: pending.id }, mode: 'continuous', text: '撤回后不能再写入', trigger: '夜渡计划',
      expiresAt: '2027-01-01T00:00:00Z', confirmed: true,
    }))
    const pendingGroup = { readingId: pending.id, turn: pending.turn, purpose: 'group', expectedVersion: pending.version } as const
    const pendingRefs = (await run(tx => resources.inspect(tx, account, pendingGroup, 'dispatch'))).context.allowed.memories
    expect(pendingRefs[0]?.source.id).toBe(scoped.id)
    await run(tx => createPrivacyService(tx, deps.now).revoke(account, scoped.id))
    await expect(run(tx => resources.validateOutput(tx, account, pendingGroup, pendingRefs))).rejects.toMatchObject({ statusCode: 409 })
    const noSave = await open(account, false)
    await run(tx => resources.materialize(tx, account, {
      readingId: noSave.id, expectedVersion: noSave.version, turn: noSave.turn, purpose: 'group',
    }, completed, randomUUID()))
    await expect(run(tx => getSaved(tx, account, noSave.id))).rejects.toMatchObject({ statusCode: 404 })
    const onDevice = await open(guest)
    await run(tx => resources.materialize(tx, guest, {
      readingId: onDevice.id, expectedVersion: onDevice.version, turn: onDevice.turn, purpose: 'group',
    }, completed, randomUUID()))
    const receipt = await run(tx => history.issueReceipt(tx, guest, onDevice.id))
    expect(receipt.original.interpretations?.[0]?.completed).toEqual(completed)
    const birth = { calendar: 'gregorian', year: 1997, month: 4, day: 2, time: { precision: 'unknown' } } as const
    const guestChart = await run(tx => charts.createChart(tx, guest, birth, randomUUID()))
    const guestProof = await run(tx => charts.receipt(tx, guest, guestChart.chartId))
    const firstChartCopy = (await run(tx => charts.resume(tx, guest, guestChart.chartId, guestProof))).chart
    const chartJob = randomUUID()
    await run(tx => resources.materialize(tx, guest, {
      chartId: firstChartCopy.chartId, expectedVersion: firstChartCopy.version, purpose: 'initial',
    }, completed, chartJob))
    let chartParent = chartJob
    for (const [index, answer] of [followQuestion, followQuestion2].entries()) {
      const current = await run(tx => charts.readChart(tx, guest, firstChartCopy.chartId))
      const follow = { chartId: current.chartId, expectedVersion: current.version, purpose: 'follow_up' as const, parentJobId: chartParent, answer }
      expect(await run(tx => resources.validateParent(tx, guest, follow))).toBe(true)
      const id = randomUUID()
      await run(tx => resources.materialize(tx, guest, follow, completed, id, index === 0 ? [] : undefined))
      chartParent = id
    }
    const preview = await run(tx => charts.preview(tx, guest, firstChartCopy.chartId))
    const chartProof = await run(tx => charts.promote(tx, guest, firstChartCopy.chartId, preview.version, preview.confirmation, randomUUID()))
    if (!('receipt' in chartProof)) throw new Error('Expected guest chart receipt')
    await run(tx => charts.acceptReceipt(tx, guest, guestChart.chartId, chartProof))
    now += 25 * 3600 * 1000
    await cleanTemporary(new Date(now), run)
    const saved = (await run(tx => getSaved(tx, account, final.readingId))).snapshot
    expect(saved.kind === 'tarot' && saved.original.interpretations?.map(result => result.completed)).toEqual([completed, completed, completed, completed])
    expect(saved.kind === 'tarot' && saved.original.interpretations?.slice(2).map(item => item.followUp?.question))
      .toEqual([followQuestion, followQuestion2])
    expect(saved.kind === 'tarot' && saved.original.interpretations?.[2]?.followUp?.parentJobId).toBe(finalJob)
    await run(tx => history.resume(tx, guest, onDevice.id, randomUUID(), receipt))
    const restored = await run(tx => readings.getReading(tx, guest, onDevice.id))
    expect(restored.interpretations).toEqual(receipt.original.interpretations)
    const secondChartCopy = (await run(tx => charts.resume(tx, guest, guestChart.chartId, chartProof))).chart
    const question = { chartId: secondChartCopy.chartId, expectedVersion: secondChartCopy.version,
      purpose: 'follow_up', parentJobId: chartJob, answer: '能讲讲依据吗？' } as const
    expect(await run(tx => resources.validateParent(tx, guest, question))).toBe(true)
    expect(await run(tx => resources.validateParent(tx, guest, { ...question, parentJobId: randomUUID() }))).toBe(false)
    const followUp = await run(tx => resources.inspect(tx, guest, question, 'dispatch'))
    expect(secondChartCopy.followUps.map(response => response.followUp?.question)).toEqual([followQuestion, followQuestion2])
    expect(secondChartCopy.followUps[0]?.followUp?.parentJobId).toBe(chartJob)
    expect(followUp.context.kind === 'chart' && followUp.context.prior).toEqual([{ question: followQuestion, response: completed }])
    expect(followUp.context.kind === 'chart' && followUp.context.initial).toEqual(completed)
  }),
)
