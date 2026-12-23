/** 验证临时分支与原记录隔离、确认保存的版本检查，以及自动保存偏好。 */

import { expect, test } from 'vitest'

import { buildApi } from '../apps/api.js'
import { createCatalog } from '../contracts/catalog.js'
import { transactionOn } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { cardIdentities } from '../deck/schema.js'
import { promoteInitial, resolveInitial } from '../server/history/temporary.js'
import { getAutoSave, setAutoSave } from '../web/storage/preferences.js'
import { updateResource } from '../server/identity/guard.js'
import { deriveChoices } from '../server/table/shuffle.js'
import { cleanTemporary } from '../server/history/cleanup.js'
import { createMailbox } from './mailbox.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')(
  'D02 isolates private turns, requires promotion, and expires temporary copies', async () => {
    await withTestDatabase(async config => {
      await migrate(config)
      let beforeSql: ((sql: string) => void) | undefined
      let afterSql: ((sql: string) => Promise<void>) | undefined
      const transaction = <T>(work: Parameters<typeof transactionOn<T>>[1]) => transactionOn(config, tx => {
        if (!beforeSql && !afterSql) return work(tx)
        const traced = new Proxy(tx, {
          get(target, property) {
            if (property !== 'execute') return Reflect.get(target, property, target)
            return async (...args: unknown[]) => {
              const sql = String(args[0])
              beforeSql?.(sql)
              const result = await Reflect.apply(target.execute, target, args)
              await afterSql?.(sql)
              return result
            }
          },
        })
        return work(traced)
      })
      const origin = 'https://night-ferry.example'
      const mailbox = createMailbox()
      const oldKey = Buffer.alloc(32, 5)
      let now = Date.UTC(2026, 11, 17, 4)
      const make = (keyVersion: 'old' | 'new') => buildApi({
        catalog: createCatalog({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }),
        identity: { origin, transaction, challenges: { key: Buffer.alloc(32, 1), environment: 'test', email: mailbox.port } },
        sessions: { keyVersion, commandKey: Buffer.alloc(32, 6), keys: { old: oldKey, new: Buffer.alloc(32, 8) }, now: () => now },
        readingContent: versions => {
          expect(versions).toEqual({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' })
          return cardIdentities.map(card => ({ ...card, cues: [{ id: 'cue', text: card.id }] }))
        },
      })
      const api = make('old')
      try {
        let serial = 0
        const call = (method: 'GET' | 'POST' | 'DELETE', path: string, cookie = '', payload?: object, key = String(++serial)) =>
          api.inject({ method, url: '/api/v1' + path, ...(payload && { payload }), headers: { origin, cookie, 'idempotency-key': key } })
        const getCookie = (response: { headers: Record<string, unknown> }) => String(response.headers['set-cookie']).split(';')[0]!

        const challenge = await call('POST', '/auth/challenges', '', { channel: 'email', destination: 'account@example.invalid', purpose: 'login' })
        const verify = await call('POST', '/auth/verify', '', { id: challenge.json().id, code: mailbox.messages[0]!.code })
        expect(verify.statusCode).toBe(200)
        const account = getCookie(verify)
        const stranger = getCookie(await call('POST', '/auth/guest'))
        const start = async (save = true, owner = account) => {
          const session = (await call('POST', '/sessions', owner, { spread: { id: 'three', version: '1' } })).json()
          const result = await call('POST', '/sessions/' + session.sessionId + '/reveal', owner,
            { selectionIds: [66, 9, 21].map(position => session.selectionIds[position]), ...(save ? {} : { save }) })
          expect(result.statusCode).toBe(200)
          return { ...result.json(), sessionId: session.sessionId }
        }
        // Hold a real C03 write open until a D01 receipt request reaches
        // the locked owner. Its response must include the committed answer.
        const overlap = await start(true, stranger)
        let turnInserted!: () => void
        const inserted = new Promise<void>(resolve => { turnInserted = resolve })
        let receiptAtLock!: () => void
        const waiting = new Promise<void>(resolve => { receiptAtLock = resolve })
        afterSql = async sql => {
          if (!sql.includes('INSERT INTO table_reading_turns')) return
          turnInserted()
          await waiting
        }
        const writing = call('POST', '/readings/' + overlap.id + '/turns', stranger,
          { turn: overlap.turn, action: 'stay', answer: 'concurrent answer' })
        await inserted
        beforeSql = sql => {
          if (sql.includes('SELECT kind FROM actors WHERE id = ? FOR UPDATE')) receiptAtLock()
        }
        const [committedTurn, consistentReceipt] = await Promise.all([
          writing, call('GET', '/history/' + overlap.id + '/receipt', stranger),
        ])
        beforeSql = undefined
        afterSql = undefined
        expect(committedTurn.statusCode).toBe(200)
        expect(consistentReceipt.statusCode).toBe(200)
        expect(consistentReceipt.json().original).toMatchObject({
          reading: { version: committedTurn.json().reading.version },
          answers: [{ answer: 'concurrent answer' }],
        })

        const independent = await Promise.all(Array.from({ length: 6 }, async () => {
          const guest = getCookie(await call('POST', '/auth/guest'))
          const reading = await start(true, guest)
          const path = '/history/' + reading.id
          const proof = await call('GET', path + '/receipt', guest)
          expect(proof.statusCode).toBe(200)
          return { guest, path, body: { ...proof.json(), save: false } }
        }))
        const separateCopies = await Promise.all(independent.map(async ({ guest, path, body }) => {
          const pair = await Promise.all(Array.from({ length: 2 }, () => call('POST', path + '/resume', guest, body)))
          expect(pair.map(response => response.statusCode)).toEqual([200, 200])
          expect(pair[0]!.json().id).toBe(pair[1]!.json().id)
          return pair[0]!.json().id
        }))
        expect(new Set(separateCopies).size).toBe(independent.length)

        const original = await start()
        const history = '/history/' + original.id
        const guestOriginal = await start(true, stranger)
        const guestPath = '/history/' + guestOriginal.id
        const receipt = (await call('GET', guestPath + '/receipt', stranger)).json()
        const guestTurn = await call('POST', '/readings/' + guestOriginal.id + '/turns', stranger,
          { turn: guestOriginal.turn, action: 'next', save: false }, 'guest-turn')
        expect(guestTurn.statusCode).toBe(200)
        expect(guestTurn.json().reading.id).not.toBe(guestOriginal.id)
        expect((await call('GET', '/history/' + guestTurn.json().reading.id + '/receipt', stranger)).statusCode).toBe(404)
        const guestResume = await call('POST', guestPath + '/resume', stranger, { ...receipt, save: false })
        expect(guestResume.json()).toEqual(guestTurn.json().reading)

        const guestCopyHistory = '/history/' + guestTurn.json().reading.id
        const guestPreview = await call('GET', guestCopyHistory + '/promotion', stranger)
        expect(guestPreview.statusCode).toBe(200)
        const guestVersion = guestPreview.json().version
        const guestConfirmation = { version: guestVersion, confirmation: guestPreview.json().confirmation }
        const retained = await call('POST', guestCopyHistory + '/promote', stranger, guestConfirmation, 'guest-confirm')
        expect(retained.statusCode).toBe(200)
        expect(retained.json().original).toEqual(guestPreview.json().snapshot.original)
        expect(retained.json().receipt).toMatch(/^v1[.]/)
        expect(retained.json()).not.toHaveProperty('saved')
        expect((await call('GET', guestCopyHistory, stranger)).statusCode).toBe(404)
        expect((await call('POST', guestCopyHistory + '/promote', stranger, guestConfirmation, 'guest-confirm')).json().original)
          .toEqual(retained.json().original)

        now += 24 * 60 * 60 * 1000
        await cleanTemporary(new Date(now), transaction)
        const copies = await Promise.all(Array.from({ length: 8 }, () =>
          call('POST', history + '/resume', account, { save: false })))
        expect(copies.map(copy => copy.statusCode)).toEqual(Array(8).fill(200))
        expect(new Set(copies.map(copy => copy.json().id)).size).toBe(1)
        const fork = copies[0]!
        expect(fork.statusCode).toBe(200)
        expect(fork.json().id).not.toBe(original.id)
        expect(fork.json().cards).toEqual(original.cards)
        expect((await call('POST', history + '/resume', account, { save: false })).json()).toEqual(fork.json())
        const path = '/history/' + fork.json().id
        const next = await call('POST', '/readings/' + fork.json().id + '/turns', account,
          { turn: fork.json().turn, action: 'next' })
        expect(next.statusCode).toBe(200)
        expect(next.headers['x-nf-history-saved']).toBe('false')
        expect((await call('GET', history, account)).json().original.reading.shown).toBe(1)
        const version = next.json().reading.version
        expect((await call('POST', path + '/save', account, { version })).json().saved).toBe(false)
        expect((await call('GET', path + '/promotion', stranger)).statusCode).toBe(404)
        expect((await call('POST', path + '/promote', account, { version, confirmation: '0'.repeat(64) })).statusCode).toBe(409)
        const preview = await call('GET', path + '/promotion', account)
        expect(preview.statusCode).toBe(200)
        expect(preview.json().snapshot.original.reading.cards).toHaveLength(2)
        for (let attempt = 0; attempt < 2; attempt++) {
          expect((await call('POST', path + '/promote', account, { version, confirmation: preview.json().confirmation }, 'confirm')).json()).toEqual({ saved: true })
        }
        expect((await call('GET', history, account)).json().original.reading.shown).toBe(2)
        const fresh = await start(false)
        expect((await call('GET', '/history/' + fresh.id, account)).statusCode).toBe(404)
        const daily = await call('POST', '/daily', account, { expectedDay: '2026-12-18', save: false }, 'daily-off')
        expect(daily.statusCode).toBe(200)
        expect((await call('POST', '/daily', account, { expectedDay: '2026-12-18' }, 'daily-off')).statusCode).toBe(409)
        const repeat = await call('POST', '/daily', account, { expectedDay: '2026-12-18' })
        expect(repeat.json()).toEqual(daily.json())
        expect(repeat.headers['x-nf-history-saved']).toBe('false')
        expect((await call('POST', guestPath + '/resume', stranger, receipt)).statusCode).toBe(200)
        expect((await call('POST', guestPath + '/resume', stranger, { ...receipt, save: false })).statusCode).toBe(409)
        expect((await call('POST', guestCopyHistory + '/resume', stranger, retained.json())).statusCode).toBe(200)

        const freshPath = '/history/' + fresh.id
        const firstPreview = (await call('GET', freshPath + '/promotion', account)).json()
        const firstConfirmation = { version: firstPreview.version, confirmation: firstPreview.confirmation }
        expect((await call('POST', freshPath + '/promote', account, firstConfirmation, 'first-promote')).json())
          .toEqual({ saved: true })
        expect((await call('POST', freshPath + '/promote', account, firstConfirmation, 'first-promote')).json())
          .toEqual({ saved: true })
        const freshResume = await call('POST', freshPath + '/resume', account, {})
        expect(freshResume.statusCode).toBe(200)
        const advanceFresh = await call('POST', '/readings/' + fresh.id + '/turns', account,
          { turn: freshResume.json().turn, action: 'next' })
        expect(advanceFresh.headers['x-nf-history-saved']).toBe('true')
        const reResumeFresh = await call('POST', freshPath + '/resume', account, {})
        expect(reResumeFresh.statusCode).toBe(200)
        const privateAgain = await call('POST', freshPath + '/resume', account, { save: false })
        expect(privateAgain.statusCode).toBe(200)
        expect(privateAgain.json().id).not.toBe(fresh.id)
        const privateAdvance = await call('POST', '/readings/' + privateAgain.json().id + '/turns', account,
          { turn: privateAgain.json().turn, action: 'finish' })
        expect(privateAdvance.statusCode).toBe(200)
        expect(privateAdvance.headers['x-nf-history-saved']).toBe('false')
        expect((await call('GET', freshPath, account)).json().original.reading.shown).toBe(2)

        const guestDay = await call('POST', '/daily', stranger, { expectedDay: '2026-12-18' })
        const guestDayHistory = '/history/' + guestDay.json().reading.id
        const guestDayReceipt = (await call('GET', guestDayHistory + '/receipt', stranger)).json()
        const dayResumeBody = { ...guestDayReceipt, save: false }
        const guestDayCopy = await call('POST', guestDayHistory + '/resume', stranger, dayResumeBody, 'day-private')
        expect(guestDayCopy.statusCode).toBe(200)
        const dayCopyPath = '/history/' + guestDayCopy.json().id
        const dayPreview = await call('GET', dayCopyPath + '/promotion', stranger)
        expect(dayPreview.statusCode).toBe(200)
        const dayProof = { version: dayPreview.json().version, confirmation: dayPreview.json().confirmation }
        const dayLocal = await call('POST', dayCopyPath + '/promote', stranger, dayProof, 'day-promoted')
        expect(dayLocal.statusCode).toBe(200)
        expect((await call('DELETE', '/daily/2026-12-18', stranger, { keepFace: true })).statusCode).toBe(204)
        expect((await call('GET', '/readings/' + guestDayCopy.json().id, stranger)).statusCode).toBe(404)
        expect((await call('GET', dayCopyPath + '/promotion', stranger)).statusCode).toBe(404)
        expect((await call('POST', '/readings/' + guestDayCopy.json().id + '/turns', stranger,
          { turn: guestDayCopy.json().turn, action: 'stay' })).statusCode).toBe(404)
        expect((await call('POST', dayCopyPath + '/promote', stranger, dayProof, 'day-promoted')).statusCode).toBe(404)
        expect((await call('POST', dayCopyPath + '/resume', stranger, dayLocal.json())).statusCode).toBe(404)
        expect((await call('POST', guestDayHistory + '/resume', stranger, dayResumeBody, 'day-private')).statusCode).toBe(404)

        const direct = await start()
        const directTurn = { turn: direct.turn, action: 'finish', save: false }
        const directPath = '/readings/' + direct.id + '/turns'
        const finished = await call('POST', directPath, account, directTurn, 'direct-turn')
        expect(finished.statusCode).toBe(200)
        const choices = deriveChoices(oldKey, 'old', direct.sessionId)
        expect(finished.json().reading.cards.map((card: { id: string }) => card.id))
          .toEqual([66, 9, 21].map(position => choices[position]!.cardId))
        expect((await call('POST', directPath, account, directTurn, 'direct-turn')).json()).toEqual(finished.json())
        expect((await call('POST', directPath, account, { ...directTurn, save: true }, 'direct-turn')).statusCode).toBe(409)
        const deletedPath = '/history/' + finished.json().reading.id
        const deletedPreview = (await call('GET', deletedPath + '/promotion', account)).json()
        await transaction(tx => updateResource(tx, { id: verify.json().id, kind: 'account', roles: ['account'] },
          { kind: 'reading', id: direct.id, version: direct.version }, { version: direct.version + 1, deleted: true }))
        expect((await call('POST', deletedPath + '/promote', account,
          { version: deletedPreview.version, confirmation: deletedPreview.confirmation })).statusCode).toBe(404)
        expect((await call('GET', '/history/' + direct.id, account)).statusCode).toBe(404)

        const later = await call('POST', history + '/resume', account, { save: false }, 'later-resume')
        expect(later.statusCode).toBe(200)
        const laterPath = '/history/' + later.json().id
        const laterPreview = await call('GET', laterPath + '/promotion', account)
        expect(laterPreview.statusCode).toBe(200)
        expect((await call('POST', history + '/resume', account, {})).statusCode).toBe(200)
        expect((await call('POST', history + '/resume', account, { save: false }, 'later-resume')).statusCode).toBe(409)
        expect((await call('POST', laterPath + '/promote', account, { version: later.json().version, confirmation: laterPreview.json().confirmation })).statusCode).toBe(409)
        now += 24 * 60 * 60 * 1000
        await cleanTemporary(new Date(now), transaction)
        expect((await call('GET', laterPath + '/promotion', account)).statusCode).toBe(404)
        expect((await call('GET', '/readings/' + privateAgain.json().id, account)).statusCode).toBe(404)
        expect((await call('POST', freshPath + '/resume', account, {})).json().shown).toBe(2)
      } finally {
        await api.close()
      }
    })
  }, 15000)


test('D02 chart initial reading replays formal text and rejects stale promotion', () => {
  const now = new Date('2026-12-17T15:00:00+08:00')
  const initial = { text: 'original', generatedAt: now.toISOString(), modelVersion: 'model', promptVersion: 'prompt' }
  const temporary = { initial: { ...initial, text: 'private' }, expiresAt: now.getTime() + 1 }
  const empty = { version: 1, initial: null }
  expect(resolveInitial(initial, temporary, true, now)).toEqual({ state: 'saved', initial })
  expect(resolveInitial(null, temporary, false, now)).toEqual({ state: 'temporary', initial: temporary.initial })
  expect(resolveInitial(null, temporary, false, new Date(temporary.expiresAt))).toMatchObject({
    state: 'unread', initial: null, notice: expect.stringContaining('新额度'),
  })
  expect(promoteInitial(empty, 1, temporary, now)).toEqual({ status: 200, version: 2, initial: temporary.initial })
  expect(promoteInitial({ version: 2, initial: null }, 1, temporary, now).status).toBe(409)
  expect(promoteInitial({ version: 1, initial }, 1, temporary, now).status).toBe(409)
  expect(promoteInitial(null, 1, temporary, now).status).toBe(404)
  expect(promoteInitial(empty, 1, temporary, new Date(temporary.expiresAt)).status).toBe(410)
})

test('D02 remembers the save preference and tolerates unavailable local storage', () => {
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
  }
  expect(getAutoSave(storage)).toBe(true)
  expect(setAutoSave(false, storage)).toBe(true)
  expect(getAutoSave(storage)).toBe(false)
  expect(setAutoSave(true, storage)).toBe(true)
  expect(getAutoSave(storage)).toBe(true)
  expect(getAutoSave({ getItem() { throw new Error('blocked') } })).toBe(true)
  expect(setAutoSave(false, { setItem() { throw new Error('blocked') } })).toBe(false)
})
