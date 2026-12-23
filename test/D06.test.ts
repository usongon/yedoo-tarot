/** 验证跨月回看仍使用原盘与初读，删除后旧游客回执无法恢复命盘。 */

import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { buildApi } from '../apps/api.js'
import { createCatalog } from '../contracts/catalog.js'
import type { ChartReceipt } from '../contracts/history.js'
import type { ChartView } from '../contracts/models.js'
import { calculate } from '../server/chart/calendar.js'
import type { RowDataPacket } from 'mysql2/promise'
import { createErasure } from '../server/privacy/erase.js'
import { createPrivacyService } from '../server/privacy/memory.js'
import type { Actor } from '../server/identity/session.js'
import {
  applyLocalErasure, confirmGuestChartReceipt, putLocal, readLocal, readStagedGuestChartReceipt, stageGuestChartReceipt,
} from '../web/storage/local.js'
import { expect, test, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { migrate } from '../db/migrate.js'
import { commandDigest, transactionOn, type Tx } from '../db/client.js'
import { createChartRecords } from '../server/chart/records.js'
import { cleanTemporary } from '../server/history/cleanup.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('D06 replays an immutable chart and its single initial across months', () =>
  withTestDatabase(async config => {
    await migrate(config)
    const run = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(config, work)
    const actor = { id: randomUUID(), kind: 'account', roles: ['account'] } as const
    await run(async tx => { await tx.execute("INSERT INTO actors VALUES (?, 'account')", [actor.id]) })
    let time = Date.UTC(2026, 11, 17)
    let calculatorCalls = 0
    const commandKey = Buffer.alloc(32, 6)
    const charts = createChartRecords({ now: () => time, commandKey,
      calculator: (...args) => { calculatorCalls++; return calculate(...args) } })
    const birth = { calendar: 'gregorian', year: 2005, month: 12, day: 23, time: { precision: 'unknown' } } as const
    const create = () => run(tx => charts.createChart(tx, actor, birth, 'new'))
    const [chart, replay] = await Promise.all([create(), create()])
    expect(chart).toEqual(replay)
    const scope = { kind: 'chart', id: chart.chartId } as const
    const note = { scope, kind: 'journal', text: 'Synthetic related note' } as const
    const writeNote = () => run(tx => createPrivacyService(tx, () => time).sources.write(actor, 'journal', note))
    await expect(writeNote()).rejects.toMatchObject({ statusCode: 404 })
    await run(async tx => {
      await tx.execute('ALTER TABLE history_snapshots ADD CONSTRAINT reject_d06_archive CHECK (version > 1)')
    })
    expect(await run(tx => charts.save(tx, actor, chart.chartId, 1))).toEqual({ saved: false, message: '尚未保存' })
    expect(await run(tx => charts.readChart(tx, actor, chart.chartId))).toEqual(chart)
    await run(async tx => { await tx.execute('ALTER TABLE history_snapshots DROP CHECK reject_d06_archive') })
    expect(await run(tx => charts.save(tx, actor, chart.chartId, 1))).toEqual({ saved: true })
    const journal = await writeNote()
    const [[stored]] = await run(tx => tx.execute<RowDataPacket[]>(`
      SELECT body FROM chart_records WHERE id = ?
    `, [chart.chartId]))
    expect(stored?.body).toEqual(chart)
    expect(Object.keys(stored?.body)).not.toContain('birth')
    const december = await run(tx => charts.createChart(tx, actor, birth, 'december'))
    await run(tx => charts.save(tx, actor, december.chartId, december.version))
    const archived = await run(tx => charts.sealInitial(tx, december.chartId, {
      text: 'December full initial', generatedAt: '2026-12-17', modelVersion: 'old-model', promptVersion: 'old-prompt',
    }))
    const anotherActor = { id: randomUUID(), kind: 'account', roles: ['account'] } as const
    await run(async tx => { await tx.execute("INSERT INTO actors VALUES (?, 'account')", [anotherActor.id]) })
    await run(tx => charts.createChart(tx, anotherActor, birth, 'december'))
    const [commands] = await run(tx => tx.execute<RowDataPacket[]>(
      "SELECT HEX(digest) AS digest FROM commands WHERE action = 'chart.create.v2'"))
    expect(commands).toHaveLength(3)
    expect(new Set(commands.map(command => command.digest)).size).toBe(3)
    await cleanTemporary(new Date(time + 90_000_000), run)
    time = Date.UTC(2027, 0, 17)
    const offline = createChartRecords({ commandKey, now: () => time,
      calculator: () => { throw new Error('Replacement calculator unavailable') } })
    const readArchive = () => run(tx => offline.readChart(tx, actor, december.chartId))
    expect(await readArchive()).toEqual(archived.chart)
    expect(await readArchive()).toEqual(archived.chart)
    expect(await run(tx => offline.createChart(tx, actor, birth, 'december'))).toEqual(december)
    const completed = { text: 'Synthetic initial', generatedAt: '2027-01-17', modelVersion: 'model-v1', promptVersion: 'prompt-v1' }
    const retryChart = await run(tx => charts.createChart(tx, actor, birth, 'archive-retry'))
    await run(tx => charts.save(tx, actor, retryChart.chartId, 1))
    await run(async tx => {
      await tx.execute(`ALTER TABLE history_snapshots ADD CONSTRAINT reject_d06_seal
        CHECK (version = 1 OR id = '${december.chartId}')`)
    })
    const pending = await run(tx => charts.sealInitial(tx, retryChart.chartId, completed))
    expect(pending).toMatchObject({ saved: false, message: '尚未保存', chart: { initial: completed } })
    expect((await run(tx => charts.readChart(tx, actor, retryChart.chartId))).initial).toBeNull()
    expect((await run(tx => charts.resume(tx, actor, retryChart.chartId))).chart).toEqual(pending.chart)
    await run(async tx => { await tx.execute('ALTER TABLE history_snapshots DROP CHECK reject_d06_seal') })
    const recovery = await run(tx => charts.preview(tx, actor, pending.chart.chartId))
    expect(await run(tx => charts.promote(tx, actor, pending.chart.chartId,
      recovery.version, recovery.confirmation, 'archive-retry-promote'))).toEqual({ saved: true })
    expect((await run(tx => charts.readChart(tx, actor, retryChart.chartId))).initial).toEqual(completed)
    const writes = await Promise.allSettled([1, 2].map(() => run(tx => charts.sealInitial(tx, chart.chartId, completed))))
    expect(writes.filter(write => write.status === 'fulfilled')).toHaveLength(1)
    const read = () => run(tx => charts.readChart(tx, actor, chart.chartId))
    const original = await read()
    expect(original).toMatchObject({ referenceDay: '2026-12-17', initial: completed, version: 2 })
    expect(await read()).toEqual(original)
    expect(await create()).toEqual(chart)
    expect(calculatorCalls).toBe(4)
    const correction = await run(tx => charts.createChart(tx, actor,
      { ...birth, time: { precision: 'branch', branch: 4 } }, 'corrected', { id: chart.chartId, version: 2 }))
    expect(correction.sourceId).toBe(chart.chartId)
    expect(await run(tx => charts.corrections(tx, actor, chart.chartId))).toEqual([correction.chartId])
    expect(await read()).toEqual(original)
    const updated = await run(tx => charts.appendFollowUp(tx, actor, chart.chartId, 2,
      { ...completed, text: 'Synthetic follow up' }))
    expect(updated.initial).toEqual(original.initial)
    expect(updated.followUps).toHaveLength(1)
    expect(calculatorCalls).toBe(5)
    await run(tx => charts.save(tx, actor, correction.chartId, correction.version))
    const target = await run(tx => charts.followUpTarget(tx, actor, chart.chartId))
    const allowed = await run(tx => createPrivacyService(tx, () => time).share(actor, {
      ...target, expectedGrantRevision: 0, confirmed: true,
      quotes: [{ id: journal.id, version: journal.version, text: 'Synthetic' }],
    }))
    expect(allowed.grantRevision).toBe(1)
    const deletion = await run(tx => createErasure(tx, commandKey).deletionPreview(actor, scope))
    expect(deletion.retainableChartIds).toEqual([correction.chartId])
    const erased = await run(tx => createErasure(tx, commandKey).erase(actor, {
      ref: scope, key: 'erase', version: deletion.resource.version, proof: deletion.proof,
      retainJournalIds: [journal.id], retainChartIds: [correction.chartId],
    }))
    expect(erased.detachedJournals).toEqual([{ id: journal.id, version: 2 }])
    expect(await run(tx => charts.readChart(tx, actor, correction.chartId))).toEqual(correction)
    await expect(read()).rejects.toMatchObject({ statusCode: 404 })
    const [[counts]] = await run(tx => tx.execute<RowDataPacket[]>(
      'SELECT COUNT(*) AS grants FROM privacy_turns WHERE reading_id = ?', [chart.chartId]))
    expect(counts?.grants).toBe(0)
  }))

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')(
  'D06 serves guest charts through Fastify and rejects local receipt resurrection after 25 hours', () =>
    withTestDatabase(async config => {
      await migrate(config)
      const run = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(config, work)
      let time = Date.UTC(2026, 11, 17)
      const now = () => time
      const origin = 'https://night-ferry.example'
      const commandKey = Buffer.alloc(32, 4)
      const api = buildApi({
        catalog: createCatalog({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }),
        identity: { origin, transaction: run, challenges: { key: Buffer.alloc(32, 1), environment: 'test' } },
        sessions: { keyVersion: 'test', commandKey, keys: { test: Buffer.alloc(32, 3) }, now },
      })
      const charts = createChartRecords({ commandKey, now })
      const storage = new IDBFactory()
      const completed = { text: 'Synthetic initial', generatedAt: '2026-12-17', modelVersion: 'm1', promptVersion: 'p1' }
      try {
        const auth = await api.inject({ method: 'POST', url: '/api/v1/auth/guest', headers: { origin }, payload: {} })
        expect(auth.statusCode).toBe(201)
        const actor = auth.json<Actor>()
        const cookie = String(auth.headers['set-cookie']).split(';')[0]!
        const headers = { cookie, origin, 'idempotency-key': 'guest-chart' }
        const create = () => api.inject({ method: 'POST', url: '/api/v1/charts', headers,
          payload: { calendar: 'gregorian', year: 2005, month: 12, day: 23, time: { precision: 'unknown' } } })
        const [created, replay] = await Promise.all([create(), create()])
        expect(created.statusCode).toBe(201)
        expect(replay.json()).toEqual(created.json())
        const { chartId } = created.json<ChartView>()
        const original = (await api.inject({ method: 'GET', url: '/api/v1/history/' + chartId + '/receipt', headers })).json<ChartReceipt>()
        expect(await putLocal(original, storage, actor)).toEqual({ saved: true })
        const resume = () => api.inject({ method: 'POST', url: '/api/v1/charts/' + chartId + '/resume', headers, payload: original })
        await expect(run(tx => charts.sealInitial(tx, chartId, completed))).rejects.toMatchObject({ statusCode: 409 })
        const first = (await resume()).json<{ chart: ChartView }>().chart
        await run(tx => charts.sealInitial(tx, first.chartId, completed))
        const propose = async (copyId: string, key: string) => {
          const url = '/api/v1/history/' + copyId + '/promotion'
          const preview = await api.inject({ method: 'GET', url, headers })
          expect(preview.statusCode).toBe(200)
          const { version, confirmation } = preview.json()
          const promoted = await api.inject({ method: 'POST', url: url.replace('promotion', 'promote'), headers: { ...headers, 'idempotency-key': key },
            payload: { version, confirmation } })
          expect(promoted.statusCode).toBe(200)
          return promoted.json<ChartReceipt>()
        }
        const accept = (receipt: ChartReceipt) => api.inject({ method: 'POST', url: '/api/v1/charts/' + chartId + '/receipt', headers, payload: receipt })
        const confirm = () => confirmGuestChartReceipt(actor, chartId, async candidate => {
          const result = await accept(candidate)
          if (result.statusCode === 200) return 'accepted'
          return [404, 409, 410].includes(result.statusCode) ? 'rejected' : 'retry'
        }, storage)
        async function eraseChart(id: string, key: string) {
          const url = '/api/v1/erasure/chart/' + id
          const preview = await api.inject({ method: 'GET', url, headers })
          expect(preview.statusCode).toBe(200)
          const scope = preview.json()
          const erased = await api.inject({ method: 'DELETE', url, headers: { ...headers, 'idempotency-key': key },
            payload: { version: scope.resource.version, proof: scope.proof, retainJournalIds: [] } })
          expect(erased.statusCode).toBe(200)
          return erased.json()
        }
        const revoked = await propose(first.chartId, 'proposal-revoked')
        expect(await stageGuestChartReceipt(actor, revoked, storage)).toEqual({ saved: true })
        await applyLocalErasure(actor, await eraseChart(first.chartId, 'delete-fork'), storage)
        expect(await readStagedGuestChartReceipt(actor, chartId, storage)).toBeUndefined()
        expect(await stageGuestChartReceipt(actor, revoked, storage)).toEqual({ saved: false, message: '尚未保存' })
        expect((await accept(revoked)).statusCode).toBe(409)
        const abandonedCopy = (await resume()).json<{ chart: ChartView }>().chart
        await run(tx => charts.sealInitial(tx, abandonedCopy.chartId, completed))
        const abandoned = await propose(abandonedCopy.chartId, 'proposal-old')
        expect(await stageGuestChartReceipt(actor, abandoned, storage)).toEqual({ saved: true })
        time += 90_000_000
        await cleanTemporary(new Date(time), run)
        expect(await confirm()).toEqual({ saved: false, message: '尚未保存' })
        expect(await readStagedGuestChartReceipt(actor, chartId, storage)).toBeUndefined()
        expect(await readLocal('chart', chartId, storage, actor)).toEqual(original)
        const reopened = await resume()
        expect(reopened.statusCode).toBe(200)
        const { chart: another, retryNotice } = reopened.json<{ chart: ChartView; retryNotice: string }>()
        expect(retryNotice).toContain('上次初读未留存')
        expect(another.chartId).not.toBe(abandonedCopy.chartId)
        expect(another.initial).toBeNull()
        await run(tx => charts.sealInitial(tx, another.chartId, { ...completed, text: 'New initial', generatedAt: '2026-12-18' }))
        const replacement = await propose(another.chartId, 'proposal-new')
        expect((await accept(abandoned)).statusCode).toBe(409)
        expect(await putLocal(replacement, storage, actor)).toEqual({ saved: false, message: '尚未保存' })
        const failPut = () => vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
          throw new DOMException('Synthetic disk full', 'QuotaExceededError')
        })
        const stagingFailure = failPut()
        try {
          expect(await stageGuestChartReceipt(actor, replacement, storage)).toEqual({ saved: false, message: '尚未保存' })
        } finally {
          stagingFailure.mockRestore()
        }
        expect(await readStagedGuestChartReceipt(actor, chartId, storage)).toBeUndefined()
        expect(await readLocal('chart', chartId, storage, actor)).toEqual(original)
        expect(await stageGuestChartReceipt(actor, replacement, storage)).toEqual({ saved: true })
        expect(await readStagedGuestChartReceipt({ kind: 'guest', id: randomUUID() }, chartId, storage)).toBeUndefined()
        expect(await confirmGuestChartReceipt(actor, chartId, async candidate => {
          expect((await accept(candidate)).statusCode).toBe(200)
          throw new Error('Synthetic lost ACK response')
        }, storage)).toEqual({ saved: false, message: '尚未保存' })
        expect(await readLocal('chart', chartId, storage, actor)).toEqual(original)
        expect(await readStagedGuestChartReceipt(actor, chartId, storage)).toEqual(replacement)
        const promotionFailure = failPut()
        try {
          expect(await confirm()).toEqual({ saved: false, message: '尚未保存' })
        } finally {
          promotionFailure.mockRestore()
        }
        expect(await readLocal('chart', chartId, storage, actor)).toEqual(original)
        expect(await readStagedGuestChartReceipt(actor, chartId, storage)).toEqual(replacement)
        expect(await confirm()).toEqual({ saved: true })
        expect(await readStagedGuestChartReceipt(actor, chartId, storage)).toBeUndefined()
        expect((await accept(abandoned)).statusCode).toBe(409)
        await expect(run(tx => charts.appendFollowUp(tx, actor, chartId, replacement.version,
          { ...completed, generatedAt: '2026-12-18' }))).rejects.toMatchObject({ statusCode: 409 })
        time = Date.UTC(2027, 0, 17)
        await cleanTemporary(new Date(time), run)
        expect(await readLocal('chart', chartId, storage, actor)).toEqual(replacement)
        expect(await readLocal('chart', chartId, storage, actor)).toEqual(replacement)
        const offline = createChartRecords({ commandKey, now,
          calculator: () => { throw new Error('Replacement calculator unavailable') } })
        const continued = await run(tx => offline.resume(tx, actor, chartId, replacement))
        expect({ ...continued.chart, chartId }).toEqual(replacement.chart)
        const contextTarget = await run(tx => offline.followUpTarget(tx, actor, continued.chart.chartId))
        expect(contextTarget.private).toBe(true)
        expect(await run(tx => createPrivacyService(tx, now).contextFor(actor, contextTarget.target, contextTarget.turn)))
          .toEqual({ memories: [], quotes: [] })
        const followUp = { ...completed, text: 'January follow up', generatedAt: '2027-01-17', modelVersion: 'm2', promptVersion: 'p2' }
        await run(tx => offline.appendFollowUp(tx, actor, continued.chart.chartId, continued.chart.version, followUp))
        const stale = await propose(continued.chart.chartId, 'stale-version')
        expect(await stageGuestChartReceipt(actor, stale, storage)).toEqual({ saved: true })
        let lateReject!: () => void
        let started!: () => void
        const startedAck = new Promise<void>(done => { started = done })
        const late = confirmGuestChartReceipt(actor, chartId, async () => {
          started()
          await new Promise<void>(done => { lateReject = done })
          return 'rejected'
        }, storage)
        await startedAck
        await run(tx => offline.appendFollowUp(tx, actor, continued.chart.chartId, continued.chart.version + 1,
          { ...followUp, text: 'New January follow up' }))
        expect(await confirm()).toEqual({ saved: false, message: '尚未保存' })
        expect(await readLocal('chart', chartId, storage, actor)).toEqual(replacement)
        const followUpReceipt = await propose(continued.chart.chartId, 'fresh-version')
        expect(followUpReceipt.chart.initial).toEqual(replacement.chart.initial)
        expect(followUpReceipt.chart.followUps).toHaveLength(2)
        expect(await stageGuestChartReceipt(actor, followUpReceipt, storage)).toEqual({ saved: true })
        lateReject()
        expect(await late).toEqual({ saved: false, message: '尚未保存' })
        expect(await readStagedGuestChartReceipt(actor, chartId, storage)).toEqual(followUpReceipt)
        expect((await accept(followUpReceipt)).statusCode).toBe(200)
        await expect(run(tx => offline.appendFollowUp(tx, actor, continued.chart.chartId, continued.chart.version + 2,
          followUp))).rejects.toMatchObject({ statusCode: 409 })
        // The accepted response was lost. The erasure feed reconciles the exact staged official receipt.
        await eraseChart(continued.chart.chartId, 'delete-accepted-fork')
        const feed = await api.inject({ method: 'GET', url: '/api/v1/erasure', headers })
        expect(feed.statusCode).toBe(200)
        await applyLocalErasure(actor, feed.json(), storage)
        expect(await readStagedGuestChartReceipt(actor, chartId, storage)).toBeUndefined()
        expect(await readLocal('chart', chartId, storage, actor)).toEqual(followUpReceipt)
        await applyLocalErasure(actor, await eraseChart(chartId, 'delete-original'), storage)
        expect(await putLocal(followUpReceipt, storage, actor)).toEqual({ saved: false, message: '尚未保存' })
        expect(await readLocal('chart', chartId, storage, actor)).toBeUndefined()
        expect((await accept(replacement)).statusCode).toBe(404)
      } finally {
        await api.close()
      }
    }))

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')(
  'D06 receipt upgrade wraps legacy digests exactly once with replay and erasure intact', () =>
    withTestDatabase(async config => {
      await migrate(config)
      const run = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(config, work)
      const actor = { id: randomUUID(), kind: 'guest', roles: [] } as const
      const now = () => Date.UTC(2026, 11, 17)
      const commandKey = Buffer.alloc(32, 7)
      const charts = createChartRecords({ commandKey, now })
      const birth = { calendar: 'gregorian', year: 2005, month: 12, day: 23, time: { precision: 'unknown' } } as const
      await run(async tx => { await tx.execute("INSERT INTO actors (id, kind) VALUES (?, 'guest')", [actor.id]) })
      const original = await run(tx => charts.createChart(tx, actor, birth, 'before-upgrade'))
      await run(async tx => {
        await tx.execute('DROP TABLE chart_branch_proposals')
        await tx.execute('ALTER TABLE chart_records DROP COLUMN receipt_claim')
        await tx.execute('INSERT INTO chart_receipt_proposals VALUES (?, ?, ?, ?)', [original.chartId, 2, Buffer.alloc(32), 1])
        await tx.execute(`
          UPDATE commands SET action = 'chart.create', digest = ? WHERE actor = ? AND command_key = 'before-upgrade'
        `, [commandDigest(commandKey, { birth, correction: null }), actor.id])
        await tx.execute(`
          INSERT INTO erased_command_keys VALUES (?, 'chart.create', UNHEX(SHA2('erased-before', 256)))
        `, [actor.id])
      })
      expect(await migrate(config)).toBe(1)
      expect(await migrate(config)).toBe(0)
      const offline = createChartRecords({ commandKey, now,
        calculator: () => { throw new Error('Calculator called during legacy replay') } })
      expect(await run(tx => offline.createChart(tx, actor, birth, 'before-upgrade'))).toEqual(original)
      await expect(run(tx => offline.createChart(tx, actor, { ...birth, day: 24 }, 'before-upgrade'))).rejects.toMatchObject({ statusCode: 409 })
      await expect(run(tx => offline.createChart(tx, actor, birth, 'erased-before'))).rejects.toMatchObject({ statusCode: 409 })
      const scope = { kind: 'chart', id: original.chartId } as const
      const preview = await run(tx => createErasure(tx, commandKey).deletionPreview(actor, scope))
      await run(tx => createErasure(tx, commandKey).erase(actor, {
        ref: scope, key: 'delete-after-upgrade', version: preview.resource.version, proof: preview.proof, retainJournalIds: [],
      }))
      await expect(run(tx => offline.createChart(tx, actor, birth, 'before-upgrade'))).rejects.toMatchObject({ statusCode: 409 })
      const [[state]] = await run(tx => tx.execute<RowDataPacket[]>(`
        SELECT (SELECT COUNT(*) FROM chart_receipt_proposals) AS offers,
          (SELECT COUNT(*) FROM commands) AS commands,
          (SELECT COUNT(*) FROM erased_command_keys WHERE action = 'chart.create.v2') AS retired
      `))
      expect(state).toEqual({ offers: 0, commands: 0, retired: 2 })
    }))
