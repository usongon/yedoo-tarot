/** 验证私密草稿的身份隔离、摘录授权版本和跨标签页的一次性记忆预留。 */

import 'fake-indexeddb/auto'

import { indexedDB } from 'fake-indexeddb'
import { expect, test } from 'vitest'
import { createPrivateStorage } from '../web/storage/private.js'

test('private drafts isolate owners and queue only selected lines', async () => {
  const owner = { kind: 'guest' as const, id: 'device-a' }
  const scope = { kind: 'reading' as const, id: 'reading-a' }
  let time = Date.UTC(2026, 11, 17)
  const store = createPrivateStorage(indexedDB, undefined, () => time)
  const target = { target: { ...scope, version: 1 }, turn: 'turn-a', expectedGrantRevision: 0 }
  const draft = await store.put(owner, 'journal', 'draft', {
    scope, kind: 'journal', text: 'An excerpt. A private ending.',
  }, 0)
  const selection = await store.selectQuote(owner, draft.id, draft.version, 'An excerpt.', target)
  expect(selection).toEqual({ ...target, localRevision: 1, quote: { id: 'draft', version: 1, text: 'An excerpt.', local: true } })
  expect(await store.pending(owner, { ...target, turn: 'other' })).toEqual([])
  expect(await store.pending(owner, { ...target, expectedGrantRevision: 1 })).toEqual([])
  await store.acknowledgeQuote(owner, selection)
  expect(await store.pending(owner, target)).toEqual([])
  expect(await store.list(owner, 'journal')).toHaveLength(1)
  await store.selectQuote(owner, draft.id, draft.version, 'An excerpt.', { ...target, expectedGrantRevision: 1 })
  expect(await store.list({ ...owner, id: 'device-b' }, 'journal')).toEqual([])
  await store.remove(owner, 'journal', draft.id, draft.version)
  expect(await store.pending(owner, target)).toEqual([])
  await expect(store.selectQuote(owner, draft.id, draft.version, 'An excerpt.', target)).rejects.toThrow()
  const account = { kind: 'account' as const, id: owner.id }
  expect(await store.getSync(account, 'journal')).toBe(false)
  expect(await store.getSync(account, 'memory')).toBe(false)
  await store.setSync(account, 'journal', true)
  expect(await store.getSync(account, 'journal')).toBe(true)
  expect(await store.getSync(account, 'memory')).toBe(false)
  expect(await store.getSync(owner, 'journal')).toBe(false)
  await store.put(account, 'memory', 'once', {
    scope: { kind: 'personal' }, mode: 'once', text: 'How is my model?', trigger: 'card model',
    confirmed: true, expiresAt: '2027-01-01T00:00:00Z',
  }, 0)
  expect(await store.matchingMemories(account, target, 'discard modeling')).toEqual([])
  await store.pauseMemory(account, { ...target, target: { ...target.target, id: 'paused' } })
  const refreshed = createPrivateStorage(indexedDB, undefined, () => time)
  expect(await refreshed.matchingMemories(account, { target: { ...target.target, id: 'paused', version: 2 }, turn: 'new' }, 'my card model')).toEqual([])
  await store.put(owner, 'journal', 'expiry', { scope, kind: 'afterword', text: 'expires' }, 0)
  const expiryTarget = { ...target, expectedGrantRevision: 2 }
  await store.selectQuote(owner, 'expiry', 1, 'expires', expiryTarget)
  time += 86_400_000
  expect(await refreshed.pending(owner, expiryTarget)).toEqual([])
  time -= 86_400_000
  expect(await refreshed.pending(owner, expiryTarget)).toEqual([])
  const [selected] = await store.matchingMemories(account, target, 'my card model')
  expect(selected?.eventId).toBeDefined()
  await store.markLocalMemoryVisible(account, target, selected!.eventId!, 'my card model')
  await store.acknowledgeLocalMemory(account, target, selected!.eventId!)
  expect(await store.matchingMemories(account, target, 'my card model')).toEqual([])

})

test('reopened queue rejects delayed selections below the current grant revision', async () => {
  const owner = { kind: 'guest' as const, id: 'queue-replay' }
  const target = { target: { kind: 'reading' as const, id: 'queued-reading', version: 1 }, turn: 'turn-a', expectedGrantRevision: 1 }
  const otherTab = createPrivateStorage(indexedDB)
  const store = createPrivateStorage(indexedDB)
  await store.put(owner, 'journal', 'draft', { scope: { kind: 'reading', id: target.target.id }, kind: 'journal', text: 'old new' }, 0)
  await store.selectQuote(owner, 'draft', 1, 'old', target)
  await store.selectQuote(owner, 'draft', 1, 'new', { ...target, expectedGrantRevision: 2 })
  await expect(otherTab.selectQuote(owner, 'draft', 1, 'old', target)).rejects.toThrow()
  expect(await otherTab.pending(owner, target)).toEqual([])
  const current = { ...target, expectedGrantRevision: 2 }
  const [queued] = await otherTab.pending(owner, current)
  expect(queued?.quote.text).toBe('new')
  expect(await otherTab.discardQuotes(owner, current, queued!.localRevision)).toBe(true)
  await expect(store.selectQuote(owner, 'draft', 1, 'old', current, queued!.localRevision)).rejects.toThrow()
  expect(await otherTab.pending(owner, current)).toEqual([])
  const localRevision = await store.quoteState(owner, current)
  const again = await store.selectQuote(owner, 'draft', 1, 'new', current, localRevision)
  expect(await otherTab.acknowledgeQuote(owner, queued!)).toBe(false)
  expect(await store.pending(owner, current)).toEqual([again])
  expect(await otherTab.acknowledgeQuote(owner, again)).toBe(true)
  expect(await store.pending(owner, current)).toEqual([])
  const next = { target: { ...target.target, version: 2 }, turn: 'fresh-turn', expectedGrantRevision: 0 }
  expect((await otherTab.selectQuote(owner, 'draft', 1, 'new', next)).expectedGrantRevision).toBe(0)
  await expect(store.selectQuote(owner, 'draft', 1, 'old', current)).rejects.toThrow()
})

test('reopened tabs share the once-memory reservation', async () => {
  const owner = { kind: 'account' as const, id: 'local-once' }
  const first = { target: { kind: 'reading' as const, id: 'first-reading', version: 1 }, turn: 'first-turn' }
  const second = { target: { kind: 'reading' as const, id: 'second-reading', version: 1 }, turn: 'second-turn' }
  const topic = 'card model'
  const now = () => Date.UTC(2026, 11, 17)
  const a = createPrivateStorage(indexedDB, undefined, now)
  const b = createPrivateStorage(indexedDB, undefined, now)
  await a.put(owner, 'memory', 'source', {
    scope: { kind: 'personal' }, mode: 'once', confirmed: true, text: 'What do you think?', trigger: topic,
    expiresAt: '2027-01-01T00:00:00Z',
  }, 0)
  const [selected] = await a.matchingMemories(owner, first, topic)
  expect(selected?.body?.text).toBe('What do you think?')
  expect(await b.matchingMemories(owner, second, topic)).toEqual([])
  expect((await b.matchingMemories(owner, first, topic))[0]?.eventId).toBe(selected?.eventId)
  expect(await b.acknowledgeLocalMemory(owner, first, selected!.eventId!)).toBe(false)
  expect(await b.releaseLocalMemory(owner, first, selected!.eventId!)).toBe(true)
  const [next] = await b.matchingMemories(owner, second, topic)
  expect(next?.eventId).not.toBe(selected?.eventId)
  expect(await a.markLocalMemoryVisible(owner, second, next!.eventId!, 'unrelated')).toBe(false)
  await b.pauseMemory(owner, second)
  expect(await a.markLocalMemoryVisible(owner, second, next!.eventId!, topic)).toBe(false)
  const [retry] = await a.matchingMemories(owner, first, topic)
  expect(await b.markLocalMemoryVisible(owner, first, retry!.eventId!, topic)).toBe(true)
  expect(await b.matchingMemories(owner, first, topic)).toEqual([])
  expect(await b.acknowledgeLocalMemory(owner, second, retry!.eventId!)).toBe(false)
  const firstAdvanced = { target: { ...first.target, version: 2 }, turn: 'advanced-first' }
  expect(await b.matchingMemories(owner, firstAdvanced, 'unrelated')).toEqual([])
  await b.pauseMemory(owner, firstAdvanced)
  expect(await a.acknowledgeLocalMemory(owner, first, retry!.eventId!)).toBe(true)
  expect(await b.acknowledgeLocalMemory(owner, first, retry!.eventId!)).toBe(true)
  const third = { target: { ...first.target, id: 'third-reading' }, turn: 'third-turn' }
  expect(await b.matchingMemories(owner, third, topic)).toEqual([])
  await a.put(owner, 'memory', 'revoked', {
    scope: { kind: 'personal' }, mode: 'once', confirmed: true, text: 'Should not appear', trigger: topic,
    expiresAt: '2027-01-01T00:00:00Z',
  }, 0)
  const fourth = { target: { ...first.target, id: 'fourth-reading' }, turn: 'fourth-turn' }
  const [stale] = await a.matchingMemories(owner, third, topic)
  expect(stale?.eventId).toBeDefined()
  const advanced = { target: { ...third.target, version: 2 }, turn: 'next-turn' }
  expect(await b.matchingMemories(owner, advanced, 'unrelated')).toEqual([])
  expect(await a.markLocalMemoryVisible(owner, third, stale!.eventId!, topic)).toBe(false)
  expect(await a.matchingMemories(owner, third, topic)).toEqual([])
  const [released] = await b.matchingMemories(owner, fourth, topic)
  expect(released?.eventId).toBeDefined()
  expect(await b.releaseLocalMemory(owner, fourth, released!.eventId!)).toBe(true)
  const [active] = await a.matchingMemories(owner, advanced, topic)
  expect(active?.eventId).toBeDefined()
  expect(await a.releaseLocalMemory(owner, advanced, active!.eventId!)).toBe(true)
  const contenders = [advanced, fourth]
  const reservations = await Promise.all([a.matchingMemories(owner, advanced, topic), b.matchingMemories(owner, fourth, topic)])
  expect(reservations.flat()).toHaveLength(1)
  const winner = reservations.findIndex(items => items.length > 0)
  const [revoked] = reservations[winner]!
  await a.remove(owner, 'memory', 'revoked', 1)
  expect(await b.markLocalMemoryVisible(owner, contenders[winner]!, revoked!.eventId!, topic)).toBe(false)
})

import { buildApi } from '../apps/api.js'
import { createCatalog } from '../contracts/catalog.js'
import { transactionOn } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { cleanTemporary } from '../server/history/cleanup.js'
import type { RowDataPacket } from 'mysql2/promise'
import { cardIdentities } from '../deck/schema.js'
import { createPrivacyService } from '../server/privacy/memory.js'
import { createMailbox } from './mailbox.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')(
  'D03 shares exact excerpts, consumes once on acknowledgement, and filters withdrawal', async () => {
    await withTestDatabase(async config => {
      await migrate(config)
      const transaction = <T>(work: Parameters<typeof transactionOn<T>>[1]) => transactionOn(config, work)
      let time = Date.UTC(2026, 11, 17, 4)
      const now = () => time
      const origin = 'https://night-ferry.example'
      const mailbox = createMailbox()
      const api = buildApi({
        catalog: createCatalog({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }),
        identity: { origin, transaction, challenges: { key: Buffer.alloc(32, 10), environment: 'test', email: mailbox.port } },
        sessions: { keyVersion: 'test', commandKey: Buffer.alloc(32, 11), keys: { test: Buffer.alloc(32, 12) }, now },
        readingContent: () => cardIdentities.map(card => ({ ...card, cues: [{ id: 'cue', text: card.id }] })),
      })
      try {
        let serial = 0
        const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, cookie = '', payload?: object, key = String(++serial)) =>
          api.inject({ method, url: '/api/v1' + path, ...(payload && { payload }), headers: { origin, cookie, 'idempotency-key': key } })
        const getCookie = (response: { headers: Record<string, unknown> }) => String(response.headers['set-cookie']).split(';')[0]!
        const challenge = await call('POST', '/auth/challenges', '', { channel: 'email', destination: 'account@example.invalid', purpose: 'login' })
        const verified = await call('POST', '/auth/verify', '', { id: challenge.json().id, code: mailbox.messages[0]!.code })
        expect(verified.statusCode).toBe(200)
        const owner = verified.json()
        const account = getCookie(verified)
        const guest = await call('POST', '/auth/guest')
        const stranger = getCookie(guest)
        const start = async (cookie: string, save = true) => {
          const session = (await call('POST', '/sessions', cookie, { spread: { id: 'three', version: '1' } })).json()
          const result = await call('POST', '/sessions/' + session.sessionId + '/reveal', cookie,
            { selectionIds: [1, 5, 12].map(position => session.selectionIds[position]), save })
          expect(result.statusCode).toBe(200)
          const { id, version, turn } = result.json()
          return { target: { kind: 'reading' as const, id, version }, turn }
        }
        const service = <T>(work: (privacy: ReturnType<typeof createPrivacyService>) => Promise<T>) =>
          transaction(tx => work(createPrivacyService(tx, now)))
        const reading = await start(account)
        const otherReading = await start(account)
        const privateReading = await start(account, false)
        const topic = '纸牌模型'
        const context = (turn = reading, latestText?: string) =>
          service(p => p.contextFor(owner, turn.target, turn.turn, latestText))
        const source = {
          scope: { kind: 'reading', id: reading.target.id },
          kind: 'journal', text: '朋友每天玩，私密的结尾。', sync: true,
        }
        const created = await call('POST', '/journals', account, source)
        expect(created.statusCode).toBe(201)
        const journal = created.json()
        expect(created.headers['cache-control']).toBe('no-store')
        expect(await context()).toEqual({ quotes: [], memories: [] })
        expect((await call('POST', '/journals', account, { ...source, sync: false })).statusCode).toBe(422)
        expect((await call('POST', '/journals', account, { ...source, scope: { kind: 'reading', id: privateReading.target.id } })).statusCode).toBe(404)
        expect((await call('GET', '/journals/' + journal.id, stranger)).statusCode).toBe(404)

        const share = (text: string, cookie = account, turn = reading, expectedGrantRevision = 0) =>
          call('POST', '/journals/share', cookie, { ...turn, confirmed: true, expectedGrantRevision, quotes: [{ id: journal.id, version: journal.version, text }] })
        expect((await share('朋友每天玩', stranger)).statusCode).toBe(404)
        expect((await share('朋友每天玩', account, otherReading)).statusCode).toBe(404)
        expect((await share('未在手记中出现')).statusCode).toBe(422)
        expect((await share('朋友每天玩')).json()).toEqual({ grantRevision: 1 })
        const [line] = (await context()).quotes
        expect(line?.text).toBe('朋友每天玩')
        expect((await share('朋友每天玩')).json()).toEqual({ grantRevision: 1 })
        expect((await context()).quotes[0]?.source).toEqual(line?.source)
        expect(await service(p => p.canOutput(owner, otherReading, [line!.source]))).toBe(false)
        expect((await share('朋友', account, reading, 1)).json()).toEqual({ grantRevision: 2 })
        expect((await share('朋友每天玩')).statusCode).toBe(409)
        expect(await service(p => p.canOutput(owner, reading, [line!.source]))).toBe(false)
        const cleared = await call('POST', '/journals/share', account, {
          ...reading, confirmed: true, expectedGrantRevision: 2, quotes: [],
        })
        expect(cleared.json()).toEqual({ grantRevision: 3 })
        expect((await share('朋友', account, reading, 1)).statusCode).toBe(409)
        expect((await context()).quotes).toEqual([])
        const afterEdit = await call('PATCH', '/journals/' + journal.id, account, { ...source, text: '修订内容', expectedVersion: journal.version })
        expect(afterEdit.statusCode).toBe(200)
        expect((await share('朋友', account, reading, 3)).statusCode).toBe(409)
        expect((await context()).quotes).toEqual([])
        expect((await share('修订内容', account, reading, 3)).statusCode).toBe(409)
        const freshQuote = await call('POST', '/journals/share', account, {
          ...reading, confirmed: true, expectedGrantRevision: 3,
          quotes: [{ id: journal.id, version: afterEdit.json().version, text: '修订内容' }],
        })
        expect(freshQuote.json()).toEqual({ grantRevision: 4 })
        const [updatedQuote] = (await context()).quotes
        const advancedQuote = await call('POST', '/readings/' + reading.target.id + '/turns', account,
          { turn: reading.turn, action: 'stay' })
        expect(advancedQuote.statusCode).toBe(200)
        const next = { target: { ...reading.target, version: advancedQuote.json().reading.version }, turn: advancedQuote.json().reading.turn }
        const oldQuoteSegment = { references: [updatedQuote!.source], text: updatedQuote!.text }
        expect(await service(p => p.filterSegments(owner, [oldQuoteSegment], next))).toEqual([])
        expect(await service(p => p.canOutput(owner, next, oldQuoteSegment.references))).toBe(false)
        const journalDelete = { expectedVersion: afterEdit.json().version }
        expect((await call('DELETE', '/journals/' + journal.id, account, journalDelete, 'delete-test')).statusCode).toBe(204)
        expect((await call('DELETE', '/journals/' + journal.id, account, journalDelete, 'delete-test')).statusCode).toBe(204)

        const memoryPayload = {
          scope: { kind: 'personal' }, mode: 'once', text: '做它还好玩吗？', trigger: topic,
          expiresAt: new Date(time + 86_400_000 * 3).toISOString(), confirmed: true, sync: true,
        }
        const memorized = await call('POST', '/memories', account, memoryPayload)
        expect(memorized.statusCode).toBe(201)
        const memory = memorized.json()
        expect((await context(next, '最近好多项目')).memories).toEqual([])
        expect((await context(otherReading, topic + ' 今天先不聊')).memories).toEqual([])
        expect((await call('POST', '/memories/pause', account, otherReading)).statusCode).toBe(204)
        const advanced = await call('POST', '/readings/' + otherReading.target.id + '/turns', account,
          { turn: otherReading.turn, action: 'stay' })
        expect(advanced.statusCode).toBe(200)
        const pausedTurn = { target: { ...otherReading.target, version: advanced.json().reading.version }, turn: advanced.json().reading.turn }
        expect((await context(pausedTurn, topic)).memories).toEqual([])
        await expect(context(otherReading, topic)).rejects.toMatchObject({ statusCode: 409 })

        const [once] = (await context(next, '上周那个' + topic + '进展顺利')).memories
        expect(once?.text).toBe(memoryPayload.text)
        const ack = '/memories/events/' + once!.eventId + '/ack'
        expect((await call('POST', ack, account, next)).statusCode).toBe(409)
        expect((await call('POST', ack, stranger, next)).statusCode).toBe(404)
        const waitingReading = await start(account)
        expect((await context(waitingReading, topic)).memories).toEqual([])
        expect(await service(p => p.markVisible(owner, once!.eventId!, topic))).toBe(true)
        expect((await context(waitingReading, topic)).memories).toEqual([])
        expect((await call('POST', '/memories/pause', account, next)).statusCode).toBe(204)
        expect((await call('POST', ack, account, next)).statusCode).toBe(204)
        expect((await call('POST', ack, account, next)).statusCode).toBe(204)
        expect((await context(next, topic)).memories).toEqual([])

        const fresh = await start(account)
        const sustained = await call('POST', '/memories', account, { ...memoryPayload, mode: 'continuous' })
        const [used] = (await context(fresh, topic)).memories
        const segment = { text: '整个派生段', references: [used!.source] }
        const original = { text: '无引用的另一段', references: [] }
        expect(await service(p => p.filterSegments(owner, [segment, original], fresh, topic))).toEqual([segment, original])
        expect(await service(p => p.filterSegments(owner, [segment, original], fresh, '别的话题'))).toEqual([original])
        expect(await service(p => p.filterSegments(owner, [segment, original], undefined!))).toEqual([])
        expect(await service(p => p.canOutput(owner, fresh, segment.references, "别的话题"))).toBe(false)
        expect(await service(p => p.canOutput(owner, fresh, segment.references, topic))).toBe(true)
        expect((await call('DELETE', '/memories/' + sustained.json().id, account, { expectedVersion: 1 })).statusCode).toBe(204)
        expect(await service(p => p.filterSegments(owner, [segment, original], fresh, topic))).toEqual([original])
        expect(await service(p => p.canOutput(owner, fresh, segment.references))).toBe(false)
        expect((await context(next, topic)).memories).toEqual([])
        expect((await call('GET', '/memories/' + memory.id, account)).json().consumed).toBe(true)
        const skipTopic = '纸船舞台'
        const unshownMemory = await call('POST', '/memories', account, { ...memoryPayload, trigger: skipTopic })
        expect(unshownMemory.statusCode).toBe(201)
        const [skipped] = (await context(fresh, skipTopic)).memories
        expect((await context(waitingReading, skipTopic)).memories).toEqual([])
        await service(p => p.releaseUnshown(owner, skipped!.eventId!))
        const [retry] = (await context(waitingReading, skipTopic)).memories
        expect(retry?.text).toBe(memoryPayload.text)
        expect((await call('POST', '/memories/pause', account, waitingReading)).statusCode).toBe(204)
        expect(await service(p => p.markVisible(owner, retry!.eventId!, skipTopic))).toBe(false)
        expect((await context(fresh, skipTopic)).memories).toHaveLength(1)
        const guestReading = await start(stranger)
        expect((await service(p => p.contextFor(guest.json(), guestReading.target, guestReading.turn, topic))).memories).toEqual([])
        const localQuote = { id: 'device-quote', version: 1, text: '仅发这一句', local: true }
        const localShare = (expectedGrantRevision = 0) => call('POST', '/journals/share', stranger, { ...guestReading, confirmed: true, expectedGrantRevision, quotes: [localQuote] })
        expect((await localShare()).json()).toEqual({ grantRevision: 1 })
        const localContext = () => service(p => p.contextFor(guest.json(), guestReading.target, guestReading.turn))
        expect((await localContext()).quotes.map(quote => quote.text)).toEqual([localQuote.text])
        expect((await call('POST', '/journals/withdraw-local', stranger, { id: localQuote.id, version: 1 })).statusCode).toBe(204)
        expect((await localContext()).quotes).toEqual([])
        expect((await localShare(1)).statusCode).toBe(409)
        time += 86_400_001
        await cleanTemporary(new Date(time), transaction)
        const [[remaining]] = await transaction(tx => tx.query<RowDataPacket[]>('SELECT COUNT(*) AS total FROM privacy_turns'))
        expect(remaining?.total).toBe(0)
      } finally {
        await api.close()
      }
    })
  },
)
