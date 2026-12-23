/** 验证游客在明确确认前保留原身份，且余额查询只返回当前会话的额度。 */

import { randomUUID } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import { cardIdentities } from '../deck/schema.js'
import { makeActor } from '../server/identity/session.js'
import { createGrantService } from '../server/access/grants.js'
import { expect, test } from 'vitest'
import { buildApi } from '../apps/api.js'
import { createCatalog } from '../contracts/catalog.js'
import { transactionOn } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { cleanTemporary } from '../server/history/cleanup.js'
import { createPrivacyService } from '../server/privacy/memory.js'
import { createMailbox } from './mailbox.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('guest verification preserves the active guest until confirmation', async () =>
  withTestDatabase(async config => {
    await migrate(config)
    const origin = 'https://night-ferry.example'
    const { messages, port } = createMailbox()
    const transaction = <T>(work: Parameters<typeof transactionOn<T>>[1]) => transactionOn(config, work)
    const admin = makeActor(randomUUID(), 'account')
    await transaction(async tx => {
      await tx.execute("INSERT INTO actors VALUES (?, 'account')", [admin.id])
      await tx.execute('INSERT INTO grant_admins (actor_id) VALUES (?)', [admin.id])
      await tx.execute(`UPDATE model_cost_policy SET enabled = TRUE, budget = 1000, base_quote = 5, follow_up_quote = 5,
        actor_limit = 20, batch_limit = 20, source_limit = 20, site_limit = 20, in_flight_limit = 20`)
    })
    const grantCodeKey = Buffer.alloc(32, 4)
    const grants = createGrantService(transaction, grantCodeKey)
    let now = Date.UTC(2026, 11, 17, 8)
    const api = buildApi({
      catalog: createCatalog({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }),
      sessions: { keyVersion: 'test', commandKey: Buffer.alloc(32, 2), keys: { test: Buffer.alloc(32, 3) }, now: () => now },
      readingContent: () => cardIdentities.map(card => ({ ...card, cues: [{ id: 'cue', text: card.id }] })),
      grantCodeKey,
      identity: { origin, transaction,
        challenges: { environment: 'test', now: () => now, key: Buffer.alloc(32, 1), email: port, sms: port } },
    })
    try {
      const post = (path: string, payload: object, cookie?: string) => api.inject({
        method: 'POST', url: '/api/v1/auth/' + path, payload, headers: { origin, ...(cookie && { cookie }) },
      })
      const pair = (value: unknown) => String(value).split(';')[0]!
      const call = (url: string, cookie: string, payload?: object, key = randomUUID() as string) =>
        api.inject({ method: payload ? 'POST' : 'GET', url: '/api/v1' + url, headers: { origin, cookie, 'idempotency-key': key }, ...(payload && { payload }) })
      const startGuest = async () => {
        const response = await post('guest', {})
        return { id: response.json().id, cookie: pair(response.headers['set-cookie']) }
      }
      const stage = async (cookie: string, destination = 'guest@example.invalid') => {
        now += 61_000
        const challenge = await post('challenges', { channel: 'email', destination, purpose: 'login' }, cookie)
        expect(challenge.statusCode).toBe(201)
        const preview = await post('verify', { id: challenge.json().id, code: messages.at(-1)!.code }, cookie)
        expect(preview.statusCode).toBe(200)
        expect(preview.json().status).toBe('confirmation-required')
        return { view: preview.json(), cookies: cookie + '; ' + pair(preview.headers['set-cookie']) }
      }
      const redeem = async (cookie: string) => {
        const grant = await grants.issueCode({ expiresAt: new Date(Date.now() + 60_000), limit: 8, followUpLimit: 2 }, admin)
        expect((await call('/grants/redeem', cookie, { code: grant.code })).statusCode).toBe(200)
        return grant.id
      }
      const first = await startGuest()
      const grant1 = await redeem(first.cookie)
      const firstDaily = await call('/daily', first.cookie, { expectedDay: '2026-12-17' })
      expect(firstDaily.statusCode).toBe(200)
      const oldTab = await stage(first.cookie, 'other@example.invalid')
      const oldChoice = (await call('/auth/claim/preview', oldTab.cookies, {})).json()
      const registration = await stage(first.cookie)
      expect(registration.view.guestGrant.id).toBe(grant1)
      expect((await call('/auth/session', first.cookie)).json().id).toBe(first.id)
      const confirm = (cookies: string, body = {} as object, key = 'confirm') => call('/auth/claim/confirm', cookies, body, key)
      const replacedReview = (await call('/auth/claim/preview', registration.cookies, {})).json()
      const firstChoice = { confirmation: (await call('/auth/claim/preview', registration.cookies, {})).json().confirmation }
      expect((await call('/auth/claim/confirm', registration.cookies, { confirmation: oldChoice.confirmation })).statusCode).toBe(409)
      expect((await confirm(registration.cookies, { confirmation: replacedReview.confirmation })).statusCode).toBe(409)
      const registered = await confirm(registration.cookies, firstChoice)
      expect(registered.statusCode).toBe(200)
      expect((await call('/auth/session', first.cookie)).statusCode).toBe(401)
      const replay = await confirm(registration.cookies, firstChoice)
      expect(replay.statusCode).toBe(200)
      expect(JSON.stringify(replay.headers['set-cookie']) === JSON.stringify(registered.headers['set-cookie'])).toBe(true)
      expect((await confirm(registration.cookies, firstChoice, 'different')).statusCode).toBe(401)
      const account = pair(replay.headers['set-cookie'])
      const daily = async (cookie: string) => {
        const response = await call('/daily', cookie, { expectedDay: '2026-12-17' })
        expect(response.statusCode).toBe(200)
        return response.json()
      }
      const accountDaily = await daily(account)
      expect(accountDaily.reading.id).toBe(firstDaily.json().reading.id)
      const second = await startGuest()
      const grant2 = await redeem(second.cookie)
      const guestDaily = await daily(second.cookie)
      const local = await call('/history/' + guestDaily.reading.id + '/receipt', second.cookie)
      expect(local.statusCode).toBe(200)
      const session = await call('/sessions', second.cookie, { spread: { id: 'single', version: '1' } })
      const sessionId = session.json().sessionId
      const revealPath = '/sessions/' + sessionId + '/reveal'
      const reveal = { selectionIds: [], fill: true }
      const active = await call(revealPath, second.cookie, reveal)
      expect(active.statusCode).toBe(200)
      const { id: readingId, version: expectedVersion, turn } = active.json()
      const target = (reading: { id: string; version: number; turn: string }) => ({
        target: { kind: 'reading' as const, id: reading.id, version: reading.version }, turn: reading.turn,
      })
      const share = (cookie: string, scope: ReturnType<typeof target>, text: string) => call('/journals/share', cookie, {
        ...scope, confirmed: true, expectedGrantRevision: 0, quotes: [{ local: true, id: 'same-local-id', version: 1, text }],
      })
      expect((await share(account, target(accountDaily.reading), 'account excerpt')).statusCode).toBe(200)
      expect((await share(second.cookie, target(active.json()), 'guest excerpt')).statusCode).toBe(200)
      expect((await call('/memories/pause', second.cookie, target(active.json()))).statusCode).toBe(204)
      const pending = await call('/interpretations', second.cookie, { readingId, expectedVersion, turn, purpose: 'final' })
      expect(pending.statusCode).toBe(202)
      const conflict = await stage(second.cookie)
      expect(conflict.view).toMatchObject({ guestGrant: { id: grant2 }, accountGrant: { id: grant1 }, accountDaily: true, guestDaily: true })
      const birth = { calendar: 'gregorian', year: 2005, month: 12, day: 23, time: { precision: 'unknown' } }
      const newChart = async () => {
        const response = await call('/charts', second.cookie, birth)
        expect(response.statusCode).toBe(201)
        const id = response.json().chartId
        return (await call('/history/' + id + '/receipt', second.cookie)).json()
      }
      const chart = await newChart()
      const removed = await newChart()
      const erasedPath = '/erasure/chart/' + removed.chart.chartId
      const scope = (await call(erasedPath, second.cookie)).json()
      const erased = await api.inject({ method: 'DELETE', url: '/api/v1' + erasedPath,
        headers: { origin, cookie: second.cookie, 'idempotency-key': 'erase' },
        payload: { version: scope.resource.version, proof: scope.proof, retainJournalIds: [] } })
      expect(erased.statusCode).toBe(200)
      expect((await call('/auth/claim/preview', conflict.cookies, { selected: [removed] })).statusCode).toBe(404)
      await call('/auth/claim/preview', conflict.cookies, {})
      expect((await confirm(conflict.cookies, { selected: [removed], confirmation: '0'.repeat(64) })).statusCode).toBe(404)
      const parentSession = (await call('/sessions', second.cookie, { spread: { id: 'three', version: '1' } })).json()
      const parent = (await call('/sessions/' + parentSession.sessionId + '/reveal', second.cookie, reveal)).json()
      const parentPath = '/history/' + parent.id
      const parentReceipt = (await call(parentPath + '/receipt', second.cookie)).json()
      const fork = (await call(parentPath + '/resume', second.cookie, { ...parentReceipt, save: false })).json()
      const forkPath = '/history/' + fork.id
      const { version, confirmation } = (await call(forkPath + '/promotion', second.cookie)).json()
      const forkReceipt = (await call(forkPath + '/promote', second.cookie, { version, confirmation })).json()
      const choice = { sessionId, selected: [local.json(), chart, forkReceipt] }
      expect((await confirm(conflict.cookies, { ...choice, unselectedNote: 'not submitted' })).statusCode).toBe(422)
      const validated = await call('/auth/claim/preview', conflict.cookies, choice)
      expect(validated.json()).toMatchObject({ accountId: registered.json().id, sessionId, selectedIds: [guestDaily.reading.id, chart.chart.chartId, fork.id] })
      const reviewed = { ...choice, confirmation: validated.json().confirmation }
      expect((await confirm(conflict.cookies, { ...reviewed, selected: [chart] })).statusCode).toBe(409)
      const result = await confirm(conflict.cookies, reviewed)
      expect(result.statusCode).toBe(200)
      const cookies = (result.headers['set-cookie'] as string[]).map(pair)
      const renewed = cookies[0]!
      expect((await confirm(conflict.cookies, { selected: choice.selected, sessionId, confirmation: reviewed.confirmation })).statusCode).toBe(200)
      expect((await call('/charts/' + chart.chart.chartId, renewed)).json()).toEqual(chart.chart)
      expect((await daily(renewed)).reading.id).toBe(accountDaily.reading.id)
      expect((await call('/jobs/' + pending.json().jobId, renewed)).statusCode).toBe(404)
      const [[job]] = await transaction(tx => tx.execute<RowDataPacket[]>('SELECT disposed, input_body FROM interpretation_jobs WHERE id = ?', [pending.json().jobId]))
      expect(job).toMatchObject({ disposed: 1, input_body: null })
      const [saved] = await transaction(tx => tx.execute<RowDataPacket[]>('SELECT id FROM history_snapshots WHERE actor_id = ?', [result.json().id]))
      expect(saved.map(row => row.id.toString())).toContain(guestDaily.reading.id)
      expect(saved.map(row => row.id.toString())).not.toContain(readingId)
      expect((await call('/auth/claim/switch-back', renewed, {})).statusCode).toBe(401)
      expect((await call(revealPath, renewed, reveal)).json()).toMatchObject({ id: readingId, turn })
      const [[consent]] = await transaction(tx => tx.execute<RowDataPacket[]>('SELECT quotes, grant_revision, grant_id, paused FROM privacy_turns WHERE reading_id = ? AND turn_id = ?', [readingId, turn]))
      expect(consent).toMatchObject({ quotes: [], grant_revision: 0, grant_id: null, paused: 1 })
      expect((await transaction(tx => createPrivacyService(tx, () => now).contextFor(makeActor(result.json().id, 'account'),
        target(active.json()).target, turn))).quotes).toEqual([])
      expect((await call(parentPath, renewed)).statusCode).toBe(404)
      expect((await call(forkPath, renewed)).json().original.reading.cards).toEqual(fork.cards)
      const restored = await call('/auth/claim/switch-back', cookies.join('; '), {})
      expect(restored.statusCode).toBe(200)
      expect(restored.json().id).toBe(second.id)
      expect((await call('/auth/session', renewed)).statusCode).toBe(401)
      const switchReplay = await call('/auth/claim/switch-back', cookies.join('; '), {})
      expect(switchReplay.statusCode).toBe(200)
      expect(JSON.stringify(switchReplay.headers['set-cookie']) === JSON.stringify(restored.headers['set-cookie'])).toBe(true)
      const restoredGuest = pair((restored.headers['set-cookie'] as string[])[0])
      expect((await daily(restoredGuest)).face.id).toBe(guestDaily.reading.cards[0].id)
      now += 86_400_001
      await cleanTemporary(new Date(now), transaction)
      const forkNext = await call(forkPath + '/resume', account, {})
      const parentNext = await call(parentPath + '/resume', restoredGuest, parentReceipt)
      expect(forkNext.statusCode).toBe(200)
      expect(parentNext.statusCode).toBe(200)
      for (const [cookie, reading] of [[account, forkNext.json()], [restoredGuest, parentNext.json()]] as const) {
        const advanced = await call('/readings/' + reading.id + '/turns', cookie, { action: 'next', turn: reading.turn })
        expect(advanced.statusCode).toBe(200)
        expect(advanced.json().reading.cards[0]).toEqual(parent.cards[0])
      }
      const renewedParent = (await call(parentPath + '/receipt', restoredGuest)).json()
      now += 86_400_001
      await cleanTemporary(new Date(now), transaction)
      expect((await call(parentPath + '/resume', restoredGuest, renewedParent)).statusCode).toBe(200)
      const privateCopy = await call(forkPath + '/resume', account, { save: false })
      expect(privateCopy.statusCode).toBe(200)
      const copy = privateCopy.json()
      const next = await call('/readings/' + copy.id + '/turns', account, { action: 'next', turn: copy.turn })
      expect(next.statusCode).toBe(200)
      const history = '/history/' + copy.id
      const promotion = (await call(history + '/promotion', account)).json()
      const promoted = await call(history + '/promote', account, { version: promotion.version, confirmation: promotion.confirmation })
      expect(promoted.statusCode).toBe(200)
      expect(promoted.json()).toEqual({ saved: true })
      const savedCards = next.json().reading.cards
      expect((await call(forkPath, account)).json().original.reading.cards).toEqual(savedCards)
      const finalParent = (await call(parentPath + '/receipt', restoredGuest)).json()
      now += 86_400_001
      await cleanTemporary(new Date(now), transaction)
      expect((await call(parentPath + '/resume', restoredGuest, finalParent)).statusCode).toBe(200)
      expect((await call(forkPath + '/resume', account, {})).json().cards).toEqual(savedCards)
      expect((await confirm(conflict.cookies, reviewed)).statusCode).toBe(401)
    } finally {
      await api.close()
    }
  }))

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('serves only the session owner’s current grant balance', () =>
  withTestDatabase(async config => {
    await migrate(config)
    const origin = 'https://night-ferry.example'
    const transaction = <T>(work: Parameters<typeof transactionOn<T>>[1]) => transactionOn(config, work)
    const admin = makeActor(randomUUID(), 'account')
    await transaction(async tx => {
      await tx.execute("INSERT INTO actors VALUES (?, 'account')", [admin.id])
      await tx.execute('INSERT INTO grant_admins (actor_id) VALUES (?)', [admin.id])
    })
    const grantCodeKey = Buffer.alloc(32, 4)
    const grants = createGrantService(transaction, grantCodeKey)
    const api = buildApi({
      catalog: createCatalog({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }),
      grantCodeKey,
      identity: { origin, transaction },
    })
    try {
      const guestCookie = async () => {
        const guest = await api.inject({ method: 'POST', url: '/api/v1/auth/guest', headers: { origin } })
        expect(guest.statusCode).toBe(201)
        return String(guest.headers['set-cookie']).split(';')[0]!
      }
      const balance = (cookie?: string) => api.inject({
        method: 'GET', url: '/api/v1/grants/balance', headers: { origin, ...(cookie && { cookie }) },
      })
      const expectBalance = async (cookie: string, expected: { remaining: number; followUpRemaining: number } | null) => {
        const response = await balance(cookie)
        expect(response.statusCode).toBe(200)
        expect(response.headers['cache-control']).toBe('no-store')
        expect(response.headers['content-type']).toMatch(/^application\/json/)
        expect(response.json()).toEqual(expected)
      }
      const unauthorized = await balance()
      expect(unauthorized.statusCode).toBe(401)
      expect(unauthorized.headers['cache-control']).toBe('no-store')
      const cookie = await guestCookie()
      await expectBalance(cookie, null)
      const grant = await grants.issueCode({ expiresAt: new Date(Date.now() + 60_000), limit: 1, followUpLimit: 2 }, admin)
      const redeemed = await api.inject({
        method: 'POST', url: '/api/v1/grants/redeem', payload: { code: grant.code },
        headers: { origin, cookie, 'idempotency-key': randomUUID() },
      })
      expect(redeemed.statusCode).toBe(200)
      await expectBalance(cookie, { remaining: 1, followUpRemaining: 2 })
      await expectBalance(await guestCookie(), null)
      await transaction(tx => tx.execute('UPDATE model_grants SET remaining = 0 WHERE id = ?', [grant.id]))
      await expectBalance(cookie, { remaining: 0, followUpRemaining: 2 })
      await transaction(tx => tx.execute('UPDATE model_grants SET expires_at = UTC_TIMESTAMP(6) WHERE id = ?', [grant.id]))
      await expectBalance(cookie, null)
    } finally {
      await api.close()
    }
  }))
