/**
 * 游客资源到账号的领取（claim）。
 *
 * 验证游客选中的牌局和命盘并转移归属。会话切换与额度转移由身份路由协调。
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { commandDigest, type Tx } from '../../db/client.js'
import { lockEligibleGrant } from '../access/grants.js'
import type { Actor } from './session.js'
import { IdentityError, lockActor } from './guard.js'

import type { Static } from '@sinclair/typebox'
import type { RowDataPacket } from 'mysql2/promise'
import type { ClaimChoiceSchema } from '../../contracts/routes.js'
import type { createHistoryService } from '../history/receipt.js'
import type { createChartRecords } from '../chart/records.js'
import { saveSnapshot } from '../history/snapshots.js'
import { canReadJobResult } from '../jobs/visibility.js'
import { isPrivate, getFork } from '../history/temporary.js'
import { disposePendingJobs } from '../jobs/disposal.js'
import { assertDeletionBarrier } from '../privacy/erase.js'
import { shanghaiDay } from '../table/daily.js'

/** 将双方的额度和当日抽牌状态纳入摘要，供预览与确认时检测变化。 */
export async function claimState(tx: Tx, guest: Actor, account: Actor, now: () => number) {
  for (const actor of [guest, account].sort((a, b) => a.id.localeCompare(b.id))) await lockActor(tx, actor)
  const sourceGrant = await lockEligibleGrant(tx, guest, { withBalance: true })
  const destinationGrant = await lockEligibleGrant(tx, account, { withBalance: true })
  const day = shanghaiDay(new Date(now()))
  const [rows] = await tx.execute<RowDataPacket[]>('SELECT actor_id, reading_id, face FROM daily_claims WHERE actor_id IN (?, ?) AND shanghai_day = ? FOR UPDATE', [guest.id, account.id, day])
  const guestDaily = rows.some(row => row.actor_id === guest.id)
  const accountDaily = rows.some(row => row.actor_id === account.id)
  const view = { status: 'confirmation-required' as const, accountId: account.id, guestGrant: sourceGrant ?? null,
    accountGrant: destinationGrant ?? null, shanghaiDay: day, guestDaily, accountDaily }
  return { view, digest: createHash('sha256').update(JSON.stringify([view, rows.map(row => [row.actor_id, row.reading_id, row.face]).sort()])).digest() }
}

/**
 * 验证账号后为当前游客创建十分钟有效的领取凭据。
 *
 * 返回供路由设置的领取 cookie，保留当前游客会话，等待用户选择并确认。
 */
export async function previewClaim(tx: Tx, guest: Actor, account: Actor, sessionDigest: Buffer, now: () => number) {
  const { view, digest } = await claimState(tx, guest, account, now)
  const proof = randomBytes(32).toString('base64url')
  await tx.execute('DELETE FROM identity_claims WHERE session_digest = ?', [sessionDigest])
  await tx.execute(`
    INSERT INTO identity_claims (proof_digest, session_digest, guest_id, account_id, preview_digest, expires_at)
    VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(6) + INTERVAL 10 MINUTE)
  `, [createHash('sha256').update(proof).digest(), sessionDigest, guest.id, account.id, digest])
  return {
    cookie: '__Host-nf_claim=' + proof + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600',
    view,
  }
}

export interface ClaimServices {
  history: ReturnType<typeof createHistoryService>
  charts: ReturnType<typeof createChartRecords>
  now: () => number
}

/**
 * 校验用户选择的 session/reading/chart 是否仍可转移，并绑定一次性 review nonce。
 *
 * 确认摘要绑定双方身份、当前状态、所选内容、活动牌局进度和本次预览的随机数。
 */
export async function preflightChoice(tx: Tx, guest: Actor, account: Actor, proof: string, state: Buffer, nonce: Buffer,
  choice: Static<typeof ClaimChoiceSchema>, services?: ClaimServices) {
  const now = services?.now ?? Date.now
  const ids = new Set<string>()
  let active = null
  async function check(kind: 'chart' | 'reading' | 'session', id: string, version?: number) {
    await assertDeletionBarrier(tx, guest, { kind, id, ...(version !== undefined && { version }) })
    const [[marker]] = await tx.execute<RowDataPacket[]>('SELECT 1 FROM erasure_markers WHERE actor_id = ? AND kind = ? AND id = ?', [account.id, kind, id])
    if (marker) throw new IdentityError(404)
  }
  if (choice.sessionId) {
    await check('session', choice.sessionId)
    const [[row]] = await tx.execute<RowDataPacket[]>(`SELECT s.reading_id, s.replaced, r.revision, r.current_turn, COALESCE(r.expires_ms, s.expires_ms) AS expires_ms
      FROM table_sessions s LEFT JOIN table_readings r ON r.session_id = s.id WHERE s.id = ? FOR UPDATE`, [choice.sessionId])
    if (!row || row.replaced || now() >= row.expires_ms) throw new IdentityError(409)
    active = { id: row.reading_id?.toString() ?? null, revision: row.revision ?? null, turn: row.current_turn ?? null }
    if (row.reading_id) {
      const id = row.reading_id.toString()
      await check('reading', id)
      if (await getFork(tx, id)) throw new IdentityError(409)
    }
  }
  for (const item of choice.selected ?? []) {
    if (!services) throw new IdentityError(422)
    if ('original' in item) {
      const id = item.original.reading.id
      if (ids.has(id)) throw new IdentityError(422)
      ids.add(id)
      const claims = services.history.verify(guest, id, item)
      await check('reading', id, claims.revision)
      await check('session', claims.sessionId)
      const fork = await getFork(tx, id)
      if (await isPrivate(tx, guest, id) || (fork && !fork.guest_confirmed)) throw new IdentityError(409)
      for (const part of item.original.interpretations ?? []) {
        if (part.contextRestricted && !(await canReadJobResult(tx, guest, part.id, now))) throw new IdentityError(409)
      }
    } else {
      const id = item.chart.chartId
      if (ids.has(id)) throw new IdentityError(422)
      ids.add(id)
      await check('chart', id, item.version)
      await services.charts.guestChart(tx, guest, id, item)
      for (const part of item.chart.followUps) {
        if (part.sourceJobId && part.followUp?.contextRestricted !== false &&
            !(await canReadJobResult(tx, guest, part.sourceJobId, now))) throw new IdentityError(409)
      }
    }
  }
  const confirmation = commandDigest(Buffer.from(proof, 'base64url'), {
    purpose: 'claim-choice-v1', nonce: nonce.toString('hex'), guest: guest.id, account: account.id, state: state.toString('hex'), choice, active,
  }).toString('hex')
  return { sessionId: choice.sessionId ?? null, selectedIds: [...ids], confirmation }
}

/**
 * 执行游客到账号的最终转移（单事务）。
 *
 * 迁移所选资源和关联会话，保存选中的历史。若账号当天尚未抽牌，同时迁移游客的每日记录。
 * 调用方负责核对确认凭据、处理额度冲突和设置登录 cookie。
 */
export async function confirmClaim(tx: Tx, guest: Actor, account: Actor,
  choice: Static<typeof ClaimChoiceSchema>, services?: ClaimServices) {
  const day = shanghaiDay(new Date((services?.now ?? Date.now)()))
  const [daily] = await tx.execute<RowDataPacket[]>(`
    SELECT actor_id, reading_id, face FROM daily_claims WHERE actor_id IN (?, ?) AND shanghai_day = ? FOR UPDATE
  `, [guest.id, account.id, day])
  const source = daily.find(row => row.actor_id === guest.id)
  const hasDaily = daily.some(row => row.actor_id === account.id)
  const sessions = new Set<string>()
  const readings = new Set<string>()
  if (choice.sessionId) sessions.add(choice.sessionId)
  if (source?.reading_id && !hasDaily) readings.add(source.reading_id)
  const selected = []
  const detachedForks = new Set<string>()
  for (const item of choice.selected ?? []) {
    if (!services) throw new IdentityError(422)
    if ('original' in item) {
      const id = item.original.reading.id
      const claims = services.history.verify(guest, id, item)
      await assertDeletionBarrier(tx, guest, { kind: 'reading', id, version: claims.revision })
      await assertDeletionBarrier(tx, guest, { kind: 'session', id: claims.sessionId })
      const { sessionId, positions, keyVersion, deckVersion, meaningVersion, imageManifestVersion } = claims
      const fork = await getFork(tx, id)
      let workingSessionId: string | undefined
      if (fork) {
        if (!fork.guest_confirmed) throw new IdentityError(409)
        const [[live]] = await tx.execute<RowDataPacket[]>('SELECT session_id FROM table_readings WHERE id = ? FOR UPDATE', [id])
        workingSessionId = live?.session_id ?? randomUUID()
        detachedForks.add(id)
      } else {
        sessions.add(sessionId)
      }
      selected.push({ original: item.original, continuation: { sessionId, ...(workingSessionId && { workingSessionId }),
        positions, keyVersion, deckVersion, meaningVersion, imageManifestVersion } })
      readings.add(id)
    } else {
      const id = item.chart.chartId
      await assertDeletionBarrier(tx, guest, { kind: 'chart', id, version: item.version })
      const chart = await services.charts.guestChart(tx, guest, id, item)
      const [[fork]] = await tx.execute<RowDataPacket[]>('SELECT fork_id FROM chart_records WHERE id = ?', [id])
      if (fork?.fork_id) throw new IdentityError(409)
      await move('chart', id)
      await tx.execute('UPDATE chart_records SET actor_id = ?, body = ?, receipt_claim = NULL, receipt_digest = NULL, expires_ms = NULL WHERE id = ?',
        [account.id, JSON.stringify(chart), id])
      if (!(await saveSnapshot(tx, account, { kind: 'chart', chart, version: item.version })).saved) throw new IdentityError(409)
    }
  }
  async function move(kind: 'session' | 'reading' | 'chart', id: string) {
    await assertDeletionBarrier(tx, guest, { kind, id })
    const [[deleted]] = await tx.execute<RowDataPacket[]>('SELECT 1 FROM erasure_markers WHERE actor_id = ? AND kind = ? AND id = ?', [account.id, kind, id])
    if (deleted) throw new IdentityError(404)
    if (kind !== 'session') {
      // Keep the user's pause choice, but end every grant to the previous owner's sources.
      await tx.execute(`UPDATE privacy_turns SET quotes = JSON_ARRAY(), grant_id = NULL, grant_revision = 0
        WHERE reading_id = ?`, [id])
      await tx.execute('DELETE FROM privacy_events WHERE actor_id = ? AND reading_id = ?', [guest.id, id])
      await tx.execute(`UPDATE privacy_sources SET body = NULL, version = version + 1
        WHERE actor_id = ? AND kind = 'local-journal' AND body->>'$.scope.kind' = ? AND body->>'$.scope.id' = ?`, [guest.id, kind, id])
    }
    await tx.execute('UPDATE actor_resources SET actor_id = ? WHERE actor_id = ? AND kind = ? AND id = ?', [account.id, guest.id, kind, id])
  }
  for (const id of sessions) {
    await assertDeletionBarrier(tx, guest, { kind: 'session', id })
    const [[row]] = await tx.execute<RowDataPacket[]>('SELECT reading_id FROM table_sessions WHERE id = ? FOR UPDATE', [id])
    if (row?.reading_id) readings.add(row.reading_id.toString())
  }
  // Validate the original lineage first, then detach selected confirmed branches together.
  // A selection may include both a parent and its independently saved descendant.
  for (const id of detachedForks) {
    await tx.execute('DELETE FROM history_temporary WHERE reading_id = ?', [id])
  }
  await disposePendingJobs(tx, guest)
  for (const id of readings) {
    const [[row]] = await tx.execute<RowDataPacket[]>('SELECT session_id, snapshot FROM table_readings WHERE id = ? FOR UPDATE', [id])
    if (row) {
      if (!detachedForks.has(id)) sessions.add(row.session_id)
      const allowed = selected.find(item => item.original.reading.id === id)?.original.interpretations ?? []
      if (row.snapshot.interpretations) {
        row.snapshot.interpretations = row.snapshot.interpretations.filter((item: { id: string; contextRestricted?: boolean }) =>
          !item.contextRestricted || allowed.some(saved => saved.id === item.id))
        await tx.execute('UPDATE table_readings SET snapshot = ? WHERE id = ?', [JSON.stringify(row.snapshot), id])
      }
    }
    await move('reading', id)
    const [[original]] = await tx.execute<RowDataPacket[]>(`SELECT digest FROM commands
      WHERE actor = ? AND action = 'reading.reveal' AND result_id = ? AND result_version = 1 LIMIT 1`, [guest.id, id])
    if (original) await tx.execute(`INSERT INTO commands VALUES (?, 'reading.reveal.original', ?, ?, ?, 1)`,
      [account.id, randomUUID(), original.digest, id])
    if (source?.reading_id === id && hasDaily) {
      const card = row?.snapshot.cards[0]
      const face = card && { id: card.id, name: card.name, orientation: card.orientation }
      await tx.execute('UPDATE daily_claims SET reading_id = NULL, face = ? WHERE actor_id = ? AND shanghai_day = ?',
        [face ? JSON.stringify(face) : null, guest.id, day])
      await tx.execute('DELETE FROM erasure_daily_readings WHERE actor_id = ? AND shanghai_day = ?', [guest.id, day])
    }
  }
  for (const id of sessions) await move('session', id)
  for (const { original, continuation } of selected) {
    const copy = { ...original, reading: { ...original.reading, currentJobId: null } }
    if (!(await saveSnapshot(tx, account, { kind: 'tarot', original: copy }, continuation)).saved) throw new IdentityError(409)
  }
  if (source && !hasDaily) {
    await tx.execute(`INSERT INTO daily_claims (actor_id, shanghai_day, reading_id, face)
      SELECT ?, shanghai_day, reading_id, face FROM daily_claims WHERE actor_id = ? AND shanghai_day = ?`, [account.id, guest.id, day])
    for (const table of ['daily_claim_commands', 'daily_clear_commands']) {
      await tx.execute(`UPDATE ${table} SET actor_id = ? WHERE actor_id = ? AND shanghai_day = ?`, [account.id, guest.id, day])
    }
    await tx.execute('UPDATE erasure_daily_readings SET actor_id = ? WHERE actor_id = ? AND shanghai_day = ?', [account.id, guest.id, day])
    // A protected switch-back can restore this guest. Preserve the day's draw fence.
    await tx.execute(`UPDATE daily_claims d LEFT JOIN table_readings r ON r.id = d.reading_id
      SET d.face = IF(r.id IS NULL, d.face, JSON_OBJECT(
        'id', JSON_UNQUOTE(JSON_EXTRACT(r.snapshot, '$.cards[0].id')),
        'name', JSON_UNQUOTE(JSON_EXTRACT(r.snapshot, '$.cards[0].name')),
        'orientation', JSON_UNQUOTE(JSON_EXTRACT(r.snapshot, '$.cards[0].orientation')))),
      d.reading_id = NULL WHERE d.actor_id = ? AND d.shanghai_day = ?`, [guest.id, day])
  }
}
