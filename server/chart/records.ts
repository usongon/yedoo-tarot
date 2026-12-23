/**
 * 八字命盘持久化与生命周期。
 *
 * 创建派生 ChartView、保存/恢复/更正、初读封存（sealInitial）、fork 与游客 receipt 提升；所有版本与所有权栅栏都在事务内完成。
 */

import { canReadJobResult } from '../jobs/visibility.js'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { Value } from '@sinclair/typebox/value'
import type { RowDataPacket } from 'mysql2/promise'
import { CompletedTextSchema, type BirthInput, type ChartView, type CompletedText } from '../../contracts/models.js'
import { unsaved, type ChartReceipt, type SaveResult } from '../../contracts/history.js'
import { commandDigest, once, type Tx } from '../../db/client.js'
import { saveSnapshot } from '../history/snapshots.js'
import { historyTemporaryNotice } from '../../contracts/history.js'
import { temporaryLifetime } from '../history/temporary.js'
import { assertOwner, IdentityError, lockActor, registerResource, updateResource } from '../identity/guard.js'
import type { Actor } from '../identity/session.js'
import { SessionError } from '../table/errors.js'
import { calculate } from './calendar.js'
import { CURRENT_RULES } from './rules.js'

interface ChartRow extends RowDataPacket {
  body: ChartView | null
  actor_id: string
  expires_ms: number | null
  fork_id: string | null
  fork_version: number | null
  turn_id: string
  pending_initial: number
  receipt_digest: Buffer | null
  receipt_claim: ChartReceipt['claim'] | null
}

const createAction = 'chart.create.v2'

function scopedCreationDigest(commandKey: Buffer, actor: Actor, key: string, birth: BirthInput,
  correction?: { id: string; version: number }) {
  const inner = commandDigest(commandKey, { birth, correction: correction ?? null })
  const fields = [Buffer.from(actor.id), Buffer.from(createAction), Buffer.from(key), inner]
  return createHash('sha256').update('night-ferry:chart-create:v2:')
    .update(fields.map(field => field.toString('hex').toUpperCase()).join(':')).digest()
}

const chartRef = (id: string) => ({ kind: 'chart' as const, id })
const snapshot = (chart: ChartView) => ({ kind: 'chart' as const, version: chart.version, chart })
const clock = () => Date.now()

async function load(tx: Tx, actor: Actor, id: string) {
  await lockActor(tx, actor)
  await assertOwner(tx, actor, chartRef(id))
  const [[row]] = await tx.execute<ChartRow[]>('SELECT * FROM chart_records WHERE id = ? FOR UPDATE', [id])
  if (!row) throw new IdentityError(404)
  return row
}

function visible(row: ChartRow, now: number): ChartView {
  if (!row.body || (row.expires_ms !== null && row.expires_ms <= now)) throw new SessionError(410)
  return row.body
}

async function assertCurrentSource(tx: Tx, actor: Actor, row: ChartRow) {
  if (row.fork_id && row.fork_version !== null) {
    try {
      await assertOwner(tx, actor, { ...chartRef(row.fork_id), version: row.fork_version })
    } catch (error) {
      if (error instanceof IdentityError && error.statusCode === 404) throw new SessionError(409)
      throw error
    }
  }
}

async function loadForWorker(tx: Tx, actor: Actor, id: string) {
  const row = await load(tx, actor, id)
  if (actor.kind === 'guest' && !row.fork_id) throw new SessionError(409)
  await assertCurrentSource(tx, actor, row)
  return row
}

async function attemptArchive<T>(tx: Tx, work: () => Promise<T>): Promise<T | undefined> {
  await tx.query('SAVEPOINT chart_archive')
  try {
    const result = await work()
    await tx.query('RELEASE SAVEPOINT chart_archive')
    return result
  } catch (error) {
    if (!(error instanceof Error && 'sqlState' in error && 'errno' in error) ||
        error.errno === 1205 || error.errno === 1213) throw error
    await tx.query('ROLLBACK TO SAVEPOINT chart_archive')
    await tx.query('RELEASE SAVEPOINT chart_archive')
    return undefined
  }
}

async function insert(tx: Tx, actor: Actor, chart: ChartView, timestamp: number, fork?: ChartView) {
  await registerResource(tx, actor, { ...chartRef(chart.chartId), version: chart.version })
  await tx.execute(`
    INSERT INTO chart_records (id, actor_id, body, expires_ms, fork_id, fork_version, turn_id, correction_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `, [chart.chartId, actor.id, JSON.stringify(chart), timestamp + temporaryLifetime,
    fork?.chartId ?? null, fork?.version ?? null, randomUUID(), chart.sourceId])
}

async function replace(tx: Tx, actor: Actor, row: ChartRow, next: ChartView) {
  await updateResource(tx, actor, { ...chartRef(next.chartId), version: next.version - 1 }, { version: next.version })
  await tx.execute('UPDATE chart_records SET body = ?, turn_id = ? WHERE id = ?',
    [JSON.stringify(next), randomUUID(), next.chartId])
  await tx.execute('DELETE FROM chart_branch_proposals WHERE id = ? OR copy_id = ?', [next.chartId, next.chartId])
  if (row.expires_ms === null && actor.kind === 'account') {
    const result = await saveSnapshot(tx, actor, snapshot(next))
    if (!result.saved) throw new SessionError(409)
  }
  return next
}

function validateCompletion(reading: CompletedText) {
  if (!Value.Check(CompletedTextSchema, reading) || !reading.text.trim()) throw new SessionError(422)
}

export async function sealInitial(tx: Tx, id: string, reading: CompletedText, now: () => number = clock) {
  validateCompletion(reading)
  const [[owner]] = await tx.execute<(RowDataPacket & { id: string; kind: Actor['kind'] })[]>(`
    SELECT a.id, a.kind FROM actors a JOIN chart_records c ON c.actor_id = a.id WHERE c.id = ?
  `, [id])
  if (!owner) throw new IdentityError(404)
  const actor: Actor = owner.kind === 'account'
    ? { id: owner.id, kind: 'account', roles: ['account'] }
    : { id: owner.id, kind: 'guest', roles: [] }
  const row = await loadForWorker(tx, actor, id)
  const chart = visible(row, now())
  if (chart.initial || reading.generatedAt < chart.referenceDay) throw new SessionError(409)
  const timestamp = now()
  const [[pending]] = await tx.execute<RowDataPacket[]>(`
    SELECT 1 FROM chart_records WHERE actor_id = ? AND fork_id = ?
    AND fork_version = ? AND expires_ms > ? AND pending_initial LIMIT 1
  `, [actor.id, id, chart.version, timestamp])
  if (pending) throw new SessionError(409)
  const proposed = { ...chart, initial: reading, version: chart.version + 1 }
  const next = row.expires_ms === null
    ? await attemptArchive(tx, () => replace(tx, actor, row, proposed))
    : await replace(tx, actor, row, proposed)
  if (next) {
    await tx.execute('UPDATE chart_records SET pending_initial = TRUE WHERE id = ?', [id])
    return { chart: next, saved: row.expires_ms === null }
  }
  const copy = { ...proposed, chartId: randomUUID() }
  await insert(tx, actor, copy, timestamp, chart)
  await tx.execute('UPDATE chart_records SET pending_initial = TRUE WHERE id = ?', [copy.chartId])
  return { chart: copy, ...unsaved }
}

export function createChartRecords({ commandKey, now = clock, calculator = calculate }: {
  commandKey: Buffer
  now?: () => number
  calculator?: typeof calculate
}) {
  async function workingView(tx: Tx, actor: Actor, row: ChartRow) {
    const chart = visible(row, now())
    if (row.expires_ms === null) return chart
    const followUps: CompletedText[] = []
    for (const response of chart.followUps) {
      if (!response.sourceJobId || response.followUp?.contextRestricted === false ||
        await canReadJobResult(tx, actor, response.sourceJobId, now)) followUps.push(response)
    }
    return { ...chart, followUps }
  }

  async function readChart(tx: Tx, actor: Actor, id: string) {
    return await workingView(tx, actor, await load(tx, actor, id))
  }

  async function createChart(tx: Tx, actor: Actor, birth: BirthInput, key: string, correction?: { id: string; version: number }) {
    await lockActor(tx, actor)
    if (!key || Buffer.byteLength(key) > 255 || Buffer.from(key).toString() !== key) throw new SessionError(422)
    if (correction) {
      const source = await load(tx, actor, correction.id)
      if (source.fork_id) throw new SessionError(409)
    }
    return once(tx, {
      actor: actor.id, action: createAction, key,
      digest: scopedCreationDigest(commandKey, actor, key, birth, correction),
      reference: chart => ({ id: chart.chartId, version: 1 }),
      replay: async (_tx, _actor, ref): Promise<ChartView> => {
        const chart = await readChart(tx, actor, ref.id)
        return { ...chart, initial: null, followUps: [], version: 1 }
      },
    }, async () => {
      if (correction) await assertOwner(tx, actor, { ...chartRef(correction.id), version: correction.version })
      const timestamp = now()
      let fields
      try {
        fields = calculator(birth, new Date(timestamp), CURRENT_RULES)
      } catch (error) {
        if (error instanceof RangeError) throw new SessionError(422)
        throw error
      }
      const chart: ChartView = {
        ...fields, chartId: randomUUID(), version: 1, sourceId: correction?.id ?? null,
        initial: null, followUps: [],
      }
      await insert(tx, actor, chart, timestamp)
      return chart
    })
  }

  async function exists(tx: Tx, actor: Actor, id: string) {
    const [[row]] = await tx.execute<RowDataPacket[]>('SELECT 1 FROM chart_records WHERE id = ? AND actor_id = ?', [id, actor.id])
    return Boolean(row)
  }

  async function persist(tx: Tx, actor: Actor, chart: ChartView) {
    const result = await saveSnapshot(tx, actor, snapshot(chart))
    if (!result.saved) throw new SessionError(409)
    await tx.execute('UPDATE chart_records SET expires_ms = NULL WHERE id = ?', [chart.chartId])
    return result
  }

  async function save(tx: Tx, actor: Actor, id: string, version: number): Promise<SaveResult> {
    const row = await load(tx, actor, id)
    const chart = await workingView(tx, actor, row)
    if (chart.version !== version) throw new SessionError(409)
    if (actor.kind !== 'account' || row.fork_id) return unsaved
    return await attemptArchive(tx, () => persist(tx, actor, chart)) ?? unsaved
  }

  const sign = (actor: Actor, chart: ChartView, claim?: ChartReceipt['claim']) =>
    commandDigest(commandKey, { purpose: 'guest-chart-receipt-v1', actor: actor.id, chart, ...(claim && { claim }) }).toString('hex')

  function matchesReceipt(actor: Actor, receipt: ChartReceipt) {
    if (receipt.version !== receipt.chart.version || !/^[0-9a-f]{64}$/.test(receipt.receipt)) return false
    return timingSafeEqual(Buffer.from(receipt.receipt, 'hex'), Buffer.from(sign(actor, receipt.chart, receipt.claim), 'hex'))
  }

  function makeReceipt(actor: Actor, chart: ChartView, claim?: ChartReceipt['claim']): ChartReceipt {
    return { ...snapshot(chart), receipt: sign(actor, chart, claim), ...(claim && { claim }) }
  }

  async function receipt(tx: Tx, actor: Actor, id: string) {
    if (actor.kind !== 'guest') throw new IdentityError(404)
    const row = await load(tx, actor, id)
    if (row.fork_id) throw new IdentityError(404)
    return makeReceipt(actor, await workingView(tx, actor, row), row.receipt_claim ?? undefined)
  }

  async function guestChart(tx: Tx, actor: Actor, id: string, original: ChartReceipt) {
    const row = await load(tx, actor, id)
    if (actor.kind !== 'guest' || original.chart.chartId !== id ||
        !matchesReceipt(actor, original)) throw new IdentityError(404)
    await assertOwner(tx, actor, { ...chartRef(id), version: original.version })
    if (row.receipt_digest && !row.receipt_digest.equals(Buffer.from(original.receipt, 'hex'))) throw new IdentityError(404)
    return original.chart
  }

  async function resume(tx: Tx, actor: Actor, id: string, original?: ChartReceipt) {
    const row = await load(tx, actor, id)
    if (row.fork_id || (actor.kind === 'guest') !== Boolean(original)) throw new IdentityError(404)
    const source = original ? await guestChart(tx, actor, id, original) : await workingView(tx, actor, row)
    if (!original && row.expires_ms !== null) throw new IdentityError(404)
    const timestamp = now()
    const [[active]] = await tx.execute<ChartRow[]>(`
      SELECT * FROM chart_records WHERE actor_id = ? AND fork_id = ? AND fork_version = ?
      AND expires_ms > ? AND body IS NOT NULL ORDER BY pending_initial DESC, expires_ms DESC LIMIT 1
    `, [actor.id, id, source.version, timestamp])
    const chart = active ? await workingView(tx, actor, active) : { ...source, chartId: randomUUID() }
    const retry = !active && !source.initial && (row.pending_initial || (await expiredInitial(tx, actor, id, timestamp)))
    if (!active) await insert(tx, actor, chart, timestamp, source)
    return {
      chart, notice: historyTemporaryNotice,
      retryNotice: retry ? '上次初读未留存，重新解读可能不同，且会使用新额度。' : null,
    }
  }

  async function expiredInitial(tx: Tx, actor: Actor, id: string, timestamp: number) {
    const [[row]] = await tx.execute<RowDataPacket[]>(`
      SELECT 1 FROM chart_records WHERE actor_id = ? AND fork_id = ?
      AND expires_ms <= ? AND pending_initial LIMIT 1
    `, [actor.id, id, timestamp])
    return Boolean(row)
  }

  const confirmation = (actor: Actor, chart: ChartView, row: ChartRow) =>
    commandDigest(commandKey, { purpose: 'chart.promote', actor: actor.id, chart, sourceVersion: row.fork_version }).toString('hex')

  async function preview(tx: Tx, actor: Actor, id: string) {
    const row = await load(tx, actor, id)
    if (!row.fork_id || row.fork_version === null) throw new IdentityError(404)
    await assertCurrentSource(tx, actor, row)
    const chart = await workingView(tx, actor, row)
    return { version: chart.version, confirmation: confirmation(actor, chart, row),
      sourceId: row.fork_id, sourceVersion: row.fork_version, snapshot: snapshot(chart) }
  }

  async function promote(tx: Tx, actor: Actor, id: string, version: number, proof: string, key: string) {
    if (!key || Buffer.byteLength(key) > 255 || Buffer.from(key).toString() !== key) throw new SessionError(422)
    const row = await load(tx, actor, id)
    const copy = await workingView(tx, actor, row)
    if (!row.fork_id || row.fork_version === null) throw new IdentityError(404)
    if (copy.version !== version || proof !== confirmation(actor, copy, row)) throw new SessionError(409)
    const sourceId = row.fork_id
    const sourceVersion = row.fork_version
    const claim = { id, version }
    let issued: ChartReceipt | undefined
    const chart = await once(tx, {
      actor: actor.id, key, action: 'chart.promote',
      digest: commandDigest(commandKey, { id, version, proof }),
      reference: result => ({ id: result.chartId, version: result.version }),
      replay: async (_tx, _actor, ref) => {
        const current = await readChart(tx, actor, ref.id)
        return current.version === ref.version ? current : undefined
      },
    }, async () => {
      await assertOwner(tx, actor, { ...chartRef(sourceId), version: sourceVersion })
      const source = await load(tx, actor, sourceId)
      if (copy.version <= sourceVersion) throw new SessionError(409)
      if (actor.kind === 'guest') {
        // Deliver a signed proposal for the original before changing its server revision.
        issued = makeReceipt(actor, { ...copy, chartId: sourceId, version: sourceVersion + 1 }, claim)
        const digest = Buffer.from(issued.receipt, 'hex')
        const [[proposal]] = await tx.execute<RowDataPacket[]>(
          'SELECT digest, expires_ms FROM chart_branch_proposals WHERE id = ? AND version = ?', [sourceId, issued.version])
        if (proposal && proposal.expires_ms > now() && !Buffer.from(proposal.digest).equals(digest)) throw new SessionError(409)
        await tx.execute(`
          INSERT INTO chart_branch_proposals (id, version, copy_id, copy_version, digest, expires_ms)
          VALUES (?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE copy_id = ?, copy_version = ?, digest = ?, expires_ms = ?
        `, [sourceId, issued.version, id, version, digest, row.expires_ms, id, version, digest, row.expires_ms])
        return copy
      }
      const current = await workingView(tx, actor, source)
      if (current.initial && !Value.Equal(current.initial, copy.initial)) throw new SessionError(409)
      return replace(tx, actor, source, { ...copy, chartId: sourceId, version: sourceVersion + 1 })
    })
    if (actor.kind === 'guest') {
      if (issued) return issued
      const result = makeReceipt(actor, { ...chart, chartId: sourceId, version: sourceVersion + 1 }, claim)
      const [[proposal]] = await tx.execute<RowDataPacket[]>(
        'SELECT digest FROM chart_branch_proposals WHERE id = ? AND version = ?', [sourceId, result.version])
      const source = await load(tx, actor, sourceId)
      if (!(proposal?.digest ?? source.receipt_digest)?.equals(Buffer.from(result.receipt, 'hex'))) throw new SessionError(409)
      return result
    }
    return { saved: true } as const
  }

  async function acceptReceipt(tx: Tx, actor: Actor, id: string, original: ChartReceipt) {
    const row = await load(tx, actor, id)
    if (actor.kind !== 'guest' || row.fork_id || original.chart.chartId !== id || !matchesReceipt(actor, original)) throw new IdentityError(404)
    const [[resource]] = await tx.execute<RowDataPacket[]>(
      "SELECT version FROM actor_resources WHERE kind = 'chart' AND id = ?", [id])
    const digest = Buffer.from(original.receipt, 'hex')
    if (resource?.version === original.version) {
      if (row.receipt_digest && !row.receipt_digest.equals(digest)) throw new SessionError(409)
      return { saved: true } as const
    }
    if (resource?.version !== original.version - 1 || !original.claim) throw new SessionError(409)
    const [[proposal]] = await tx.execute<RowDataPacket[]>(
      'SELECT digest, copy_id, copy_version FROM chart_branch_proposals WHERE id = ? AND version = ? AND expires_ms > ?',
      [id, original.version, now()])
    if (!proposal || !Buffer.from(proposal.digest).equals(digest) ||
        original.claim.id !== proposal.copy_id || original.claim.version !== proposal.copy_version) throw new SessionError(409)
    const copy = await loadForWorker(tx, actor, proposal.copy_id)
    const chart = await workingView(tx, actor, copy)
    if (copy.fork_id !== id || copy.fork_version !== resource.version || chart.version !== proposal.copy_version) throw new SessionError(409)
    await updateResource(tx, actor, { ...chartRef(id), version: original.version - 1 }, { version: original.version })
    await tx.execute('UPDATE chart_records SET body = ?, receipt_digest = ?, receipt_claim = ?, turn_id = ? WHERE id = ?',
      [row.body && JSON.stringify(original.chart), digest, JSON.stringify(original.claim), randomUUID(), id])
    await tx.execute('DELETE FROM chart_branch_proposals WHERE id = ? AND version = ?', [id, original.version])
    return { saved: true } as const
  }

  async function corrections(tx: Tx, actor: Actor, id: string) {
    await load(tx, actor, id)
    const [rows] = await tx.execute<(RowDataPacket & { id: string })[]>(`
      SELECT c.id FROM chart_records c JOIN actor_resources a
      ON a.kind = 'chart' AND a.id = c.id AND a.actor_id = c.actor_id AND NOT a.deleted
      WHERE c.actor_id = ? AND c.correction_id = ? AND c.fork_id IS NULL
      AND (c.expires_ms IS NULL OR c.expires_ms > ?)
      ORDER BY c.id
    `, [actor.id, id, now()])
    return rows.map(row => row.id)
  }

  async function loadInitialContext(tx: Tx, actor: Actor, id: string, version: number) {
    const { chartId, version: current, sourceId, initial, followUps, ...fields } = await workingView(tx, actor, await loadForWorker(tx, actor, id))
    if (current !== version || initial) throw new SessionError(409)
    return fields
  }

  async function followUpTarget(tx: Tx, actor: Actor, id: string) {
    const row = await loadForWorker(tx, actor, id)
    const chart = await workingView(tx, actor, row)
    if (!chart.initial) throw new SessionError(409)
    return { target: { ...chartRef(id), version: chart.version }, turn: row.turn_id, private: row.fork_id !== null }
  }

  async function jobWindow(tx: Tx, actor: Actor, id: string) {
    const row = await loadForWorker(tx, actor, id)
    await workingView(tx, actor, row)
    return { sourceId: row.fork_id, expiresAt: row.expires_ms }
  }

  async function appendFollowUp(tx: Tx, actor: Actor, id: string, version: number, completed: CompletedText) {
    validateCompletion(completed)
    const row = await loadForWorker(tx, actor, id)
    const chart = await workingView(tx, actor, row)
    const last = chart.followUps.at(-1) ?? chart.initial
    if (chart.version !== version || !chart.initial || !last || completed.generatedAt < last.generatedAt) throw new SessionError(409)
    return replace(tx, actor, row, { ...chart, followUps: [...chart.followUps, completed], version: version + 1 })
  }

  return { guestChart, createChart, readChart, corrections, exists, save, receipt, resume, preview, promote, acceptReceipt,
    loadInitialContext, followUpTarget, appendFollowUp, jobWindow,
    sealInitial: (tx: Tx, id: string, completed: CompletedText) => sealInitial(tx, id, completed, now) }
}
