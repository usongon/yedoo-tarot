/** 验证离线读取命盘、账号历史留存和游客从回执恢复原选牌。 */

import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import type { ChartView } from '../contracts/models.js'
import { expect, test, vi } from 'vitest'
import { putLocal, readLocal } from '../web/storage/local.js'

import { buildApi } from '../apps/api.js'
import { createCatalog } from '../contracts/catalog.js'
import type { Receipt } from '../contracts/history.js'
import { transactionOn } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { cardIdentities } from '../deck/schema.js'
import { getSaved, saveSnapshot } from '../server/history/snapshots.js'
import { cleanTemporary } from '../server/history/cleanup.js'
import { deriveChoices } from '../server/table/shuffle.js'
import { createMailbox } from './mailbox.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'
import type { RowDataPacket } from 'mysql2/promise'

test('D01 can save and reread the original chart through IndexedDB offline', async () => {
  const storage = new IDBFactory()
  const pillar = { stem: 'stem', branch: 'branch', tenGod: null, hiddenStems: [] }
  const result: ChartView['results'][number] = {
    pillars: { year: pillar, month: pillar, day: pillar, hour: null },
    dayMaster: 'original', elements: { wood: 1, fire: 1, earth: 1, metal: 1, water: 2 },
    knownCharacters: 6, luckStart: null, luckCycles: [],
  }
  const original = {
    kind: 'chart' as const, version: 1, chart: {
      version: 1, sourceId: null, initial: null, followUps: [],
      chartId: 'chart-id', referenceDay: '2026-12-17', algorithmVersion: 'algo',
      rulesVersion: 'rules', results: [result],
      uncertainties: [],
    },
  }
  const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
    throw new DOMException('disk full', 'QuotaExceededError')
  })
  try {
    expect(await putLocal(original, storage)).toEqual({ saved: false, message: '尚未保存' })
    expect(await readLocal('chart', 'chart-id', storage)).toBeUndefined()
  } finally {
    put.mockRestore()
  }
  expect(await putLocal(original, storage)).toEqual({ saved: true })
  expect(await putLocal(original, storage)).toEqual({ saved: true })
  const changed = { ...original, chart: { ...original.chart, uncertainties: ['changed'] } }
  expect(await putLocal(changed, storage)).toEqual({ saved: false, message: '尚未保存' })
  expect(await putLocal({ ...changed, chart: { ...original.chart, referenceDay: '2026-02-30' } }, storage))
    .toEqual({ saved: false, message: '尚未保存' })
  expect(await readLocal('chart', 'chart-id', storage)).toEqual(original)

  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    get() { throw new DOMException('storage disabled', 'SecurityError') },
  })
  try {
    expect(await putLocal(original)).toEqual({ saved: false, message: '尚未保存' })
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'indexedDB', descriptor)
    else Reflect.deleteProperty(globalThis, 'indexedDB')
  }
})

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')(
  'D01 retains account history and reconstructs original guest selections after cleanup', async () => {
    await withTestDatabase(async config => {
      await migrate(config)
      const transaction = <T>(work: Parameters<typeof transactionOn<T>>[1]) => transactionOn(config, work)
      const origin = 'https://night-ferry.example'
      const mailbox = createMailbox()
      const oldKey = Buffer.alloc(32, 5)
      let now = Date.UTC(2026, 11, 17, 4)
      let calls = 0
      const make = (keyVersion: 'old' | 'new') => buildApi({
        catalog: createCatalog({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }),
        identity: { origin, transaction, challenges: { key: Buffer.alloc(32, 1), environment: 'test', email: mailbox.port } },
        sessions: { keyVersion, commandKey: Buffer.alloc(32, 6), keys: { old: oldKey, new: Buffer.alloc(32, 8) }, now: () => now },
        readingContent: versions => {
          expect(versions).toEqual({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' })
          calls++
          return cardIdentities.map(card => ({ ...card, cues: [{ id: 'cue', text: card.id }] }))
        },
      })
      let api = make('old')
      try {
        let serial = 0
        const call = (method: 'GET' | 'POST' | 'DELETE', path: string, cookie = '', payload?: object, key = String(++serial)) =>
          api.inject({ method, url: '/api/v1' + path, ...(payload && { payload }), headers: { origin, cookie, 'idempotency-key': key } })
        const getCookie = (response: { headers: Record<string, unknown> }) => String(response.headers['set-cookie']).split(';')[0]!
        const guest = getCookie(await call('POST', '/auth/guest'))
        const stranger = getCookie(await call('POST', '/auth/guest'))
        const challenge = await call('POST', '/auth/challenges', '', { channel: 'email', destination: 'account@example.invalid', purpose: 'login' })
        expect(challenge.statusCode).toBe(201)
        const verify = await call('POST', '/auth/verify', '', { id: challenge.json().id, code: mailbox.messages[0]!.code })
        expect(verify.statusCode).toBe(200)
        const account = getCookie(verify)
        async function start(cookie: string) {
          const session = (await call('POST', '/sessions', cookie, { spread: { id: 'three', version: '1' }, question: 'private question' })).json()
          const positions = [66, 9, 21]
          const reveal = await call('POST', '/sessions/' + session.sessionId + '/reveal', cookie,
            { selectionIds: positions.map(position => session.selectionIds[position]) })
          expect(reveal.statusCode).toBe(200)
          const reading = reveal.json()
          const path = '/readings/' + reading.id
          const advance = await call('POST', path + '/turns', cookie,
            { turn: reading.turn, action: 'stay', answer: 'original answer' })
          expect(advance.statusCode).toBe(200)
          const { reading: advanced } = advance.json()
          const expected = positions.map(position => deriveChoices(oldKey, 'old', session.sessionId)[position]?.cardId)
          return { reading: advanced, savedHeader: advance.headers['x-nf-history-saved'], path, history: '/history/' + reading.id, expected }
        }
        const game = await start(guest)
        await transaction(async tx => {
          await tx.query(`
            CREATE TRIGGER d01_fail_history_write BEFORE INSERT ON history_snapshots FOR EACH ROW
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'simulated history write failure'
          `)
        })
        const saved = await start(account)
        expect((await call('GET', saved.history, account)).statusCode).toBe(404)
        expect(saved.savedHeader).toBe('false')
        const callsBeforeRetry = calls
        expect((await call('POST', saved.history + '/save', account, { version: saved.reading.version })).json())
          .toEqual({ saved: false, message: '尚未保存' })
        await transaction(tx => tx.query('DROP TRIGGER d01_fail_history_write'))
        expect((await call('POST', saved.history + '/save', account, { version: saved.reading.version })).json())
          .toEqual({ saved: true })
        expect(calls).toBe(callsBeforeRetry)
        await call('POST', '/sessions', guest, { spread: { id: 'single', version: '1' } })
        await transaction(tx => tx.execute('DELETE FROM reading_selections WHERE reading_id = ?', [game.reading.id]))
        const receiptResponse = await call('GET', game.history + '/receipt', guest)
        expect(receiptResponse.statusCode).toBe(200)
        expect(receiptResponse.headers['cache-control']).toBe('no-store')
        const local = receiptResponse.json<Receipt>()
        expect(local.receipt.split('.').slice(0, 2)).toEqual(['v1', 'old'])
        const renewed = (await call('GET', game.history + '/receipt', guest)).json<Receipt>()
        expect(renewed.original).toEqual(local.original)
        expect(renewed.receipt).not.toEqual(local.receipt)
        expect(local.original.reading.cards.map(card => card.id)).toEqual(game.expected.slice(0, 1))
        const storage = new IDBFactory()
        const localItem = { kind: 'tarot' as const, ...local }
        expect(await putLocal(localItem, storage)).toEqual({ saved: true })
        const damagedStorage = new IDBFactory()
        expect(await putLocal(localItem, damagedStorage)).toEqual({ saved: true })
        await new Promise<void>((resolve, reject) => {
          const request = damagedStorage.open('night-ferry-history', 1)
          request.onerror = () => reject(request.error)
          request.onsuccess = () => {
            const db = request.result
            const tx = db.transaction('snapshots', 'readwrite')
            tx.oncomplete = () => { db.close(); resolve() }
            tx.onabort = () => { db.close(); reject(tx.error) }
            tx.objectStore('snapshots').put({ ...localItem, receipt: local.receipt.slice(0, -5) },
              ['tarot', game.reading.id])
          }
        })
        expect(await readLocal('tarot', game.reading.id, damagedStorage))
          .toEqual({ kind: 'tarot', original: local.original })


        const daily = (await call('POST', '/daily', account, { expectedDay: '2026-12-17' })).json()
        const strayDaily = (await call('POST', '/daily', stranger, { expectedDay: '2026-12-17' })).json()
        const strayDailyPath = '/history/' + strayDaily.reading.id
        const strayDailyReceipt = (await call('GET', strayDailyPath + '/receipt', stranger)).json()
        const removed = (await call('POST', '/daily', guest, { expectedDay: '2026-12-17' })).json()
        const invalidDailyPath = '/history/' + removed.reading.id
        const invalidDailyReceipt = (await call('GET', invalidDailyPath + '/receipt', guest)).json()
        expect((await call('POST', invalidDailyPath + '/resume', guest, invalidDailyReceipt)).statusCode).toBe(200)
        expect((await call('DELETE', '/daily/2026-12-17', guest, { keepFace: true })).statusCode).toBe(204)
        expect((await call('POST', invalidDailyPath + '/resume', guest, invalidDailyReceipt)).statusCode).toBe(404)
        expect((await call('GET', saved.history, guest)).statusCode).toBe(404)

        now += 25 * 60 * 60 * 1000
        expect(await cleanTemporary(new Date(now), transaction)).toEqual({ readings: 4, sessions: 5 })
        await transaction(async tx => {
          for (const table of ['table_readings', 'table_reading_turns', 'table_sessions', 'reading_selections', 'daily_claims']) {
            const [[row]] = await tx.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM ??', [table])
            expect(row?.n).toBe(0)
          }
          const [[row]] = await tx.execute<RowDataPacket[]>('SELECT COUNT(*) AS n FROM history_snapshots WHERE id = ?', [saved.reading.id])
          expect(row?.n).toBe(1)
        })
        const beforeReads = calls
        expect(await readLocal('tarot', game.reading.id, storage)).toEqual(localItem)
        expect((await call('GET', game.path, guest)).statusCode).toBe(404)
        const accountOriginal = (await call('GET', saved.history, account)).json()
        expect(accountOriginal.original.reading).toEqual(saved.reading)
        expect(accountOriginal.original.answers[0].answer).toBe('original answer')
        expect((await call('GET', '/history', account)).json()).toHaveLength(2)
        expect((await call('GET', '/history/' + daily.reading.id, account)).statusCode).toBe(200)
        expect(calls).toBe(beforeReads)

        await api.close()
        api = make('new')
        const mod = structuredClone(local)
        mod.original.answers[0]!.answer = 'tampered answer'
        expect((await call('POST', game.history + '/resume', guest, mod)).statusCode).toBe(422)
        const parts = local.receipt.split('.')
        const ciphertext = parts[3]!
        parts[3] = (ciphertext[0] === 'A' ? 'B' : 'A') + ciphertext.slice(1)
        const tampered = { ...local, receipt: parts.join('.') }
        expect((await call('POST', game.history + '/resume', guest, tampered)).statusCode).toBe(422)
        expect((await call('POST', game.history + '/resume', stranger, local)).statusCode).toBe(404)
        const resume = await call('POST', game.history + '/resume', guest, local, 'resume')
        expect(resume.statusCode).toBe(200)
        const resumed = resume.json()
        expect(resumed.cards).toEqual(game.reading.cards)
        expect(resumed.turn).not.toBe(game.reading.turn)
        expect((await call('POST', game.history + '/resume', guest, local, 'resume')).json()).toEqual(resumed)
        expect((await call('POST', game.history + '/resume', guest, local)).statusCode).toBe(409)
        const finished = await call('POST', game.path + '/turns', guest, { turn: resumed.turn, action: 'finish' })
        expect(finished.statusCode).toBe(200)
        expect(finished.json().reading.cards.map((card: { id: string }) => card.id)).toEqual(game.expected)

        const completeReceipt = (await call('GET', game.history + '/receipt', guest)).json()
        const completeResume = await call('POST', game.history + '/resume', guest, completeReceipt)
        expect(completeResume.statusCode).toBe(200)
        for (const action of ['next', 'finish']) {
          expect((await call('POST', game.path + '/turns', guest,
            { turn: completeResume.json().turn, action })).statusCode).toBe(409)
        }
        expect((await call('POST', strayDailyPath + '/resume', stranger, strayDailyReceipt)).statusCode).toBe(200)
        const removedAccount = (await call('POST', '/daily', account, { expectedDay: '2026-12-18' })).json()
        const removedAccountPath = '/history/' + removedAccount.reading.id
        expect((await call('GET', removedAccountPath, account)).statusCode).toBe(200)
        expect((await call('POST', removedAccountPath + '/resume', account, {})).statusCode).toBe(200)
        expect((await call('DELETE', '/daily/2026-12-18', account, { keepFace: false })).statusCode).toBe(204)
        expect((await call('GET', removedAccountPath, account)).statusCode).toBe(404)
        expect((await call('POST', removedAccountPath + '/save', account, { version: 1 })).statusCode).toBe(404)
        expect((await call('POST', removedAccountPath + '/resume', account, {})).statusCode).toBe(404)
        await transaction(async tx => {
          const [[row]] = await tx.execute<RowDataPacket[]>(
            "SELECT COUNT(*) AS n FROM commands WHERE action = 'history.resume' AND result_id IN (?, ?)",
            [removed.reading.id, removedAccount.reading.id])
          expect(row?.n).toBe(0)
          const owner = { id: verify.json().id, kind: 'account', roles: ['account'] } as const
          const { snapshot, continuation } = await getSaved(tx, owner, saved.reading.id)
          if (snapshot.kind !== 'tarot') throw new Error('Expected tarot')
          const reordered = { original: snapshot.original, kind: 'tarot' } as const
          expect(await saveSnapshot(tx, owner, reordered, continuation ?? undefined)).toEqual({ saved: true })
          const modified = { ...reordered, original: { ...reordered.original, answers: [] } }
          expect(await saveSnapshot(tx, owner, modified, continuation ?? undefined))
            .toEqual({ saved: false, message: '尚未保存' })
          expect((await getSaved(tx, owner, saved.reading.id)).snapshot).toEqual(snapshot)
        })
        const accountResumed = await call('POST', saved.history + '/resume', account, {})
        expect(accountResumed.statusCode).toBe(200)
        expect(accountResumed.json().cards).toEqual(saved.reading.cards)
        const accountFinished = await call('POST', saved.path + '/turns', account,
          { turn: accountResumed.json().turn, action: 'finish' })
        expect(accountFinished.json().reading.cards.map((card: { id: string }) => card.id)).toEqual(saved.expected)
        expect((await call('POST', saved.history + '/save', account, { version: saved.reading.version })).statusCode).toBe(409)
        await transaction(async tx => {
          const [[row]] = await tx.execute<RowDataPacket[]>('SELECT COUNT(*) AS n FROM history_snapshots WHERE id = ?', [saved.reading.id])
          expect(row?.n).toBe(3)
        })
      } finally {
        await api.close()
      }
    })
  }, 15000)
