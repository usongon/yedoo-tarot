/** 验证擦除后的数据清理、手记保留和账号切换时的视图隔离。 */

import 'fake-indexeddb/auto'
import { expect, test } from 'vitest'
import { createPrivateStorage } from '../web/storage/private.js'

import { randomUUID, randomBytes, createHash } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import { buildApi } from '../apps/api.js'
import { createCatalog } from '../contracts/catalog.js'
import { transactionOn, type Tx } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { cardIdentities } from '../deck/schema.js'
import { cleanTemporary } from '../server/history/cleanup.js'
import { assertDeletionBarrier } from '../server/privacy/erase.js'
import { createPrivacyService } from '../server/privacy/memory.js'
import { putLocal, readLocal } from '../web/storage/local.js'
import { createAccountLifecycle, synchronizeErasure } from '../web/storage/sync.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

test('D04 persists reading deletion across reopened tabs and detaches selected writing', async () => {
  const owner = { kind: 'guest' as const, id: 'D04-device' }
  const scope = { kind: 'reading' as const, id: 'reading-D04' }
  const target = { target: { ...scope, version: 1 }, turn: 'turn-D04', expectedGrantRevision: 0 }
  const store = createPrivateStorage()
  await store.put(owner, 'journal', 'keep', { scope, kind: 'journal', text: 'Synthetic keep' }, 0)
  await store.put(owner, 'journal', 'drop', { scope, kind: 'journal', text: 'Synthetic drop' }, 0)
  await store.put(owner, 'journal', 'local-keep', { scope, kind: 'journal', text: 'Local writing' }, 0)
  const quote = await store.selectQuote(owner, 'keep', 1, 'Synthetic', target)
  await store.applyErasure(owner, {
    tombstones: [{ ...scope, version: 2 }], detachedJournals: [{ id: 'keep', version: 2 }],
  }, ['local-keep'])
  const reopened = createPrivateStorage()
  expect(await reopened.list(owner, 'journal')).toEqual([{
    id: 'keep', version: 2, body: { scope: { kind: 'personal' }, kind: 'journal', text: 'Synthetic keep' },
  }, {
    id: 'local-keep', version: 2, body: { scope: { kind: 'personal' }, kind: 'journal', text: 'Local writing' },
  }])
  expect(await reopened.pending(owner, target)).toEqual([])
  expect(await reopened.acknowledgeQuote(owner, quote)).toBe(false)
  await expect(reopened.put(owner, 'journal', 'stale', { scope, kind: 'journal', text: 'Stale import' }, 0)).rejects.toThrow()
})

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')(
  'D04 erases actual SQL data, revokes commands, and rejects a stale deletion preview and receipt', () =>
    withTestDatabase(async config => {
      await migrate(config)
      const transaction = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(config, work)
      const account = { kind: 'account' as const, id: randomUUID(), roles: ['account'] as const }
      const token = randomBytes(32).toString('base64url')
      await transaction(async tx => {
        await tx.execute("INSERT INTO actors VALUES (?, 'account')", [account.id])
        await tx.execute('INSERT INTO actor_sessions VALUES (?, ?, TIMESTAMPADD(DAY, 1, UTC_TIMESTAMP(6)))',
          [createHash('sha256').update(token).digest(), account.id])
      })
      let time = Date.UTC(2026, 11, 17, 0)
      const origin = 'https://night-ferry.example'
      const api = buildApi({
        catalog: createCatalog({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }),
        identity: { origin, transaction, challenges: { key: Buffer.alloc(32, 1), environment: 'test' } },
        sessions: { keyVersion: 'test', commandKey: Buffer.alloc(32, 2), keys: { test: Buffer.alloc(32, 3) }, now: () => time },
        readingContent: () => cardIdentities.map(card => ({ ...card, cues: [{ id: 'cue', text: card.id }] })),
      })
      const auth = '__Host-nf_session=' + token
      let serial = 0
      const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: object, cookie = auth, key = String(++serial)) =>
        api.inject({ method, url: '/api/v1' + path, ...(payload && { payload }), headers: { origin, cookie, 'idempotency-key': key } })
      const newReading = async (cookie: string, label: string) => {
        const start = { spread: { id: 'single', version: '1' }, question: 'Synthetic question ' + label }
        const session = (await call('POST', '/sessions', start, cookie, 'start-' + label)).json()
        const reveal = { selectionIds: [session.selectionIds[0]] }
        const path = '/sessions/' + session.sessionId + '/reveal'
        const result = await call('POST', path, reveal, cookie, 'reveal-' + label)
        expect(result.statusCode).toBe(200)
        return { session, start, reveal, path, reading: result.json() }
      }
      try {
        const original = await newReading(auth, 'owner')
        const { reading } = original
        const ref = { kind: 'reading' as const, id: reading.id, version: reading.version }
        const path = '/erasure/reading/' + ref.id
        const body = { scope: { kind: 'reading', id: ref.id }, kind: 'journal', text: 'Synthetic private excerpt', sync: true }
        const keep = (await call('POST', '/journals', body)).json()
        const other = await newReading(auth, 'other')
        const otherTurn = { target: { kind: 'reading' as const, id: other.reading.id, version: other.reading.version }, turn: other.reading.turn }
        for (const kind of ['journal', 'memory'] as const) {
          for (const scope of [body.scope, { kind: 'personal' }]) {
            const payload = kind === 'journal' ? { ...body, scope } : {
              scope, mode: 'once', trigger: 'replay marker', text: 'Synthetic deleted text',
              expiresAt: '2027-01-01T00:00:00Z', confirmed: true, sync: true,
            }
            const createPath = kind === 'journal' ? '/journals' : '/memories'
            const key = 'create-' + kind + '-' + scope.kind
            const created = await call('POST', createPath, payload, auth, key)
            expect(created.statusCode).toBe(201)
            const record = created.json()
            expect((await call('POST', createPath, payload, auth, key)).json()).toEqual(record)
            expect((await call('DELETE', createPath + '/' + record.id, { expectedVersion: record.version })).statusCode).toBe(204)
            expect([404, 409]).toContain((await call('POST', createPath, payload, auth, key)).statusCode)
          }
        }
        const preview = await call('GET', path)
        expect(preview.statusCode, preview.body).toBe(200)
        const expectation = preview.json()
        const drop = (await call('POST', '/journals', { ...body, text: 'Synthetic newer writing' })).json()
        const erase = (scope: typeof expectation, key: string, retainJournalIds = [keep.id], alias = path) =>
          call('DELETE', alias, { version: scope.resource.version, proof: scope.proof, retainJournalIds }, auth, key)
        expect((await erase(expectation, 'stale-preview')).statusCode).toBe(409)
        const memory = (await call('POST', '/memories', {
          scope: body.scope, mode: 'once', trigger: 'synthetic topic', text: 'Synthetic memory', confirmed: true,
          expiresAt: '2027-01-01T00:00:00Z', sync: true,
        })).json()
        const turn = { target: ref, turn: reading.turn }
        expect((await call('POST', '/journals/share', {
          ...turn, confirmed: true, expectedGrantRevision: 0,
          quotes: [{ id: keep.id, version: keep.version, text: 'Synthetic private' },
            { id: 'device-only', version: 1, text: 'Synthetic local excerpt', local: true },
            { id: 'Device-only', version: 1, text: 'Synthetic distinct excerpt', local: true }],
        })).statusCode).toBe(200)
        const privacy = <T>(run: (service: ReturnType<typeof createPrivacyService>) => Promise<T>) =>
          transaction(tx => run(createPrivacyService(tx, () => time)))
        const context = await privacy(service => service.contextFor(account, ref, turn.turn, 'synthetic topic'))
        const shareLocal = (target: typeof turn, id: string, expectedGrantRevision: number) => call('POST', '/journals/share', {
          ...target, confirmed: true, expectedGrantRevision,
          quotes: [{ id, version: 1, text: 'Synthetic local excerpt', local: true }],
        })
        expect((await shareLocal(otherTurn, 'device-only', 0)).statusCode).toBe(409)
        expect((await shareLocal(otherTurn, 'local-withdraw', 0)).statusCode).toBe(200)
        expect((await call('POST', '/journals/withdraw-local', { id: 'local-withdraw', version: 1 })).statusCode).toBe(204)
        const [[purged]] = await transaction(tx => tx.execute<RowDataPacket[]>(
          'SELECT quotes, grant_id FROM privacy_turns WHERE reading_id = ?', [otherTurn.target.id]))
        expect(purged).toMatchObject({ quotes: [], grant_id: null })
        // Represent legacy equal-version sharing before the ownership scope check.
        await transaction(tx => tx.execute(`
          UPDATE privacy_turns SET quotes = ?, grant_id = ?
          WHERE reading_id = ?
        `, [JSON.stringify([{ id: 'device-only', version: 1, text: 'Synthetic legacy excerpt', local: true }]),
          randomUUID(), otherTurn.target.id]))
        const another = await newReading(auth, 'another')
        await transaction(tx => tx.execute(`
          INSERT INTO privacy_turns (reading_id, turn_id, quotes, grant_id, grant_revision, expires_ms)
          VALUES (?, ?, ?, ?, 1, ?)
        `, [another.reading.id, another.reading.turn, JSON.stringify([
          { id: 'Device-only', version: 1, text: 'Synthetic distinct legacy excerpt', local: true },
        ]), randomUUID(), time + 1000]))
        const personal = async (trigger: string) => (await call('POST', '/memories', {
          scope: { kind: 'personal' }, mode: 'once', trigger, text: 'Synthetic private prompt',
          expiresAt: '2027-01-01T00:00:00Z', confirmed: true, sync: true,
        })).json()
        const shown = await personal('shown topic')
        const unshown = await personal('unshown keyword')
        const showContext = await privacy(service => service.contextFor(account, ref, turn.turn, 'shown topic'))
        expect(await privacy(service => service.markVisible(account, showContext.memories[0]!.eventId!, 'shown topic'))).toBe(true)
        const reserved = await privacy(service => service.contextFor(account, ref, turn.turn, 'unshown keyword'))
        expect(reserved.memories[0]?.eventId).toBeDefined()
        expect(context.memories[0]?.eventId).toBeDefined()
        await privacy(service => service.markVisible(account, context.memories[0]!.eventId!, 'synthetic topic'))
        const fresh = (await call('GET', path)).json()
        expect(fresh.retainableJournalIds).toEqual(expect.arrayContaining([keep.id, drop.id]))
        expect(JSON.stringify(fresh)).not.toContain('Synthetic')
        const result = await erase(fresh, 'erase-owner')
        expect(result.statusCode, result.body).toBe(200)
        expect(result.json()).toMatchObject({
          tombstones: expect.arrayContaining([expect.objectContaining({ id: reading.id }), expect.objectContaining({ id: memory.id })]),
          detachedJournals: [{ id: keep.id, version: keep.version + 1 }],
        })
        expect((await erase(fresh, 'erase-owner')).json()).toEqual(result.json())
        expect((await erase(fresh, 'erase-owner', [])).statusCode).toBe(409)
        expect((await erase(fresh, 'erase-owner', [keep.id], '/readings/' + ref.id)).statusCode).toBe(204)
        expect((await call('GET', '/journals/' + keep.id)).json()).toMatchObject({ scope: { kind: 'personal' }, text: body.text })
        expect((await call('PATCH', '/journals/' + keep.id, { ...body, expectedVersion: keep.version })).statusCode).toBe(409)
        expect((await call('GET', '/journals/' + drop.id)).statusCode).toBe(404)
        expect((await call('GET', '/memories/' + shown.id)).json().consumed).toBe(true)
        expect((await call('GET', '/memories/' + unshown.id)).json().consumed).toBe(false)
        expect((await privacy(service => service.contextFor(account, otherTurn.target, otherTurn.turn, 'shown topic'))).memories).toEqual([])
        expect((await privacy(service => service.contextFor(account, otherTurn.target, otherTurn.turn, 'unshown keyword'))).memories[0]?.eventId).toBeDefined()
        const [[legacy]] = await transaction(tx => tx.execute<RowDataPacket[]>(
          'SELECT quotes, grant_id FROM privacy_turns WHERE reading_id = ?', [otherTurn.target.id]))
        expect(legacy).toMatchObject({ quotes: [], grant_id: null })
        const [[distinctLegacy]] = await transaction(tx => tx.execute<RowDataPacket[]>(
          'SELECT quotes, grant_id FROM privacy_turns WHERE reading_id = ?', [another.reading.id]))
        expect(distinctLegacy).toMatchObject({ quotes: [], grant_id: null })
        expect((await call('GET', '/history/' + ref.id)).statusCode).toBe(404)
        expect((await call('GET', '/erasure')).headers['cache-control']).toBe('no-store')
        expect((await call('POST', '/sessions', original.start, auth, 'start-owner')).statusCode).toBe(409)
        expect((await call('POST', original.path, original.reveal, auth, 'reveal-owner')).statusCode).toBe(404)
        await expect(transaction(tx => assertDeletionBarrier(tx, account, ref))).rejects.toMatchObject({ statusCode: 404 })
        const adminBody = await transaction(async tx => {
          const [[row]] = await tx.execute<RowDataPacket[]>(`
            SELECT (SELECT COUNT(*) FROM table_readings WHERE id = ?) +
              (SELECT COUNT(*) FROM table_sessions WHERE id = ?) +
              (SELECT COUNT(*) FROM history_snapshots WHERE id = ?) +
              (SELECT COUNT(*) FROM privacy_turns WHERE reading_id = ?) +
              (SELECT COUNT(*) FROM privacy_events WHERE reading_id = ?) +
              (SELECT COUNT(*) FROM commands WHERE result_id IN (?, ?)) +
              (SELECT COUNT(*) FROM privacy_sources WHERE actor_id = ? AND body IS NOT NULL AND id NOT IN (?, ?, ?)) AS leaks
          `, [ref.id, original.session.sessionId, ref.id, ref.id, ref.id, ref.id, original.session.sessionId, account.id, keep.id, shown.id, unshown.id])
          return row?.leaks
        })
        expect(adminBody).toBe(0)
        const guest = await call('POST', '/auth/guest', undefined, '')
        const guestCookie = String(guest.headers['set-cookie']).split(';')[0]!
        expect((await call('GET', '/erasure', undefined, guestCookie)).json()).toEqual({ tombstones: [], detachedJournals: [] })
        expect((await call('GET', '/journals/' + keep.id, undefined, guestCookie)).statusCode).toBe(404)
        const local = await newReading(guestCookie, 'guest')
        const history = '/history/' + local.reading.id
        const receipt = (await call('GET', history + '/receipt', undefined, guestCookie)).json()
        const snapshot = { kind: 'tarot' as const, ...receipt }
        expect(await putLocal(snapshot)).toEqual({ saved: true })
        const branch = await call('POST', history + '/resume', { ...receipt, save: false }, guestCookie)
        expect(branch.statusCode).toBe(200)
        time += 86_400_001
        await cleanTemporary(new Date(time), transaction)
        const localErase = '/erasure/reading/' + local.reading.id
        const scope = (await call('GET', localErase, undefined, guestCookie)).json()
        const erased = await call('DELETE', localErase,
          { version: scope.resource.version, proof: scope.proof, retainJournalIds: [] }, guestCookie)
        expect(erased.statusCode, erased.body).toBe(200)
        expect(erased.json().tombstones).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: branch.json().id }), expect.objectContaining({ id: local.session.sessionId }),
        ]))
        expect((await call('POST', history + '/resume', receipt, guestCookie)).statusCode).toBe(404)
        await synchronizeErasure(guest.json(), async () => (await call('GET', '/erasure', undefined, guestCookie)).json(), async () => {
          expect(await readLocal('tarot', local.reading.id)).toBeUndefined()
          expect(await putLocal(snapshot)).toMatchObject({ saved: false })
        })
        expect((await call('POST', '/auth/logout', undefined, auth)).statusCode).toBe(204)
        expect((await call('GET', '/erasure')).statusCode).toBe(401)
      } finally {
        await api.close()
      }
    }),
)

test('account logout clears rendered and subscription state across return and switch', async () => {
  const first = { kind: 'account' as const, id: 'D04-first' }
  const second = { ...first, id: 'D04-second' }
  const privateStorage = createPrivateStorage()
  const draft = { scope: { kind: 'personal' as const }, kind: 'journal' as const, text: 'Synthetic original kept locally' }
  await privateStorage.put(first, 'journal', 'draft', draft, 0)
  await privateStorage.setSync(first, 'journal', true)
  await privateStorage.setSync(second, 'journal', true)
  let current: typeof first | undefined = first
  const cached = new Map([[first.id, draft.text], [second.id, 'Second owner']])
  let screen = draft.text
  let subscribed = true
  const lifecycle = createAccountLifecycle({
    clearView: () => { screen = '' },
    clearCache: owner => { cached.delete(owner.id) },
    verifyOwner: async () => current,
  })
  await lifecycle.restore()
  const lateRender = lifecycle.guard(first)
  lifecycle.subscribe(first, () => { subscribed = false })
  await lifecycle.logout(async () => { current = undefined })
  await lifecycle.restore()
  expect([screen, lateRender(), subscribed, lifecycle.guard(first)()]).toEqual(['', false, false, false])
  expect(cached.has(first.id)).toBe(false)
  expect(cached.has(second.id)).toBe(true)
  expect(await privateStorage.getSync(first, 'journal')).toBe(false)
  expect(await privateStorage.getSync(second, 'journal')).toBe(true)
  current = second
  await lifecycle.restore()
  expect(lifecycle.guard(second)()).toBe(true)
  expect(lifecycle.guard(first)()).toBe(false)
  expect(await privateStorage.list(second, 'journal')).toEqual([])
  expect(await privateStorage.list(first, 'journal')).toMatchObject([{ body: draft }])
})

test('browser return waits for revocation and stays closed if logout fails', async () => {
  const account = { kind: 'account' as const, id: 'D04-return' }
  let authenticated = true
  let verifies = 0
  const lifecycle = createAccountLifecycle({
    clearView: () => {},
    clearCache: () => {},
    verifyOwner: async () => {
      verifies++
      return authenticated ? account : undefined
    },
  })
  const target = new EventTarget()
  const unbind = lifecycle.bindPageLifecycle(target)
  await lifecycle.restore()
  const lateRender = lifecycle.guard(account)
  let finishRevoke!: () => void
  const pending = new Promise<void>(resolve => { finishRevoke = resolve })
  const logout = lifecycle.logout(async () => {
    await pending
    authenticated = false
  })
  target.dispatchEvent(new Event('pagehide'))
  target.dispatchEvent(new Event('pageshow'))
  const back = lifecycle.restore()
  await Promise.resolve()
  expect(verifies).toBe(1)
  expect(lifecycle.guard(account)()).toBe(false)
  finishRevoke()
  await Promise.all([logout, back])
  expect(lifecycle.guard(account)()).toBe(false)
  expect(lateRender()).toBe(false)
  authenticated = true
  await lifecycle.restore()
  expect(lifecycle.guard(account)()).toBe(true)
  await expect(lifecycle.logout(async () => { throw new Error('Offline') })).rejects.toThrow('Offline')
  await expect(lifecycle.restore()).rejects.toThrow('Offline')
  expect(lifecycle.guard(account)()).toBe(false)
  await lifecycle.logout(async () => { authenticated = false })
  await lifecycle.restore()
  expect(lifecycle.guard(account)()).toBe(false)
  unbind()
})

test('delayed account sync does not upload after logout and all subscriptions are cancelled', async () => {
  const account = { kind: 'account' as const, id: 'D04-sync' }
  let serverOwner: typeof account | undefined = account
  let cancelled = false
  let cleared = false
  const lifecycle = createAccountLifecycle({
    clearView: () => {},
    clearCache: () => { cleared = true },
    verifyOwner: async () => serverOwner,
  })
  await lifecycle.restore()
  const gate = lifecycle.guard(account)
  let finish!: () => void
  const held = new Promise<void>(resolve => { finish = resolve })
  let uploaded = false
  const sync = synchronizeErasure(account, async () => {
    await held
    return { tombstones: [], detachedJournals: [] }
  }, async () => { uploaded = true }, { isCurrent: gate })
  lifecycle.subscribe(account, () => { throw new Error('Unable to close one subscriber') })
  lifecycle.subscribe(account, () => { cancelled = true })
  await lifecycle.logout(async () => { serverOwner = undefined })
  finish()
  await sync
  expect([cancelled, cleared, uploaded, serverOwner]).toEqual([true, true, false, undefined])
})

test('failed account view clear rejects logout and blocks restoration until the view clears', async () => {
  const first = { kind: 'account' as const, id: 'D04-view-first' }
  const second = { ...first, id: 'D04-view-second' }
  let serverOwner: typeof first | undefined = first
  let screen = ''
  let canClear = true
  let cancelled = false
  let cacheCleared = false
  const lifecycle = createAccountLifecycle({
    clearView: () => {
      if (!canClear) throw new Error('View could not be cleared')
      screen = ''
    },
    clearCache: () => { cacheCleared = true },
    verifyOwner: async () => serverOwner,
  })
  await lifecycle.restore()
  screen = 'Synthetic first account view'
  lifecycle.subscribe(first, () => { cancelled = true })
  canClear = false
  await expect(lifecycle.logout(async () => { serverOwner = undefined })).rejects.toThrow('View could not be cleared')
  expect([cancelled, cacheCleared, serverOwner, lifecycle.guard(first)()]).toEqual([true, true, undefined, false])
  serverOwner = second
  await expect(lifecycle.restore()).rejects.toThrow('View could not be cleared')
  expect(lifecycle.guard(second)()).toBe(false)
  expect(screen).toBe('Synthetic first account view')
  canClear = true
  await lifecycle.restore()
  expect([screen, lifecycle.guard(second)()]).toEqual(['', true])
})
