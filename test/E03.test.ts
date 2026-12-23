/** 验证事件游标续传、租约接管与费用未知时只核对原调用，避免重复派发。 */

import { describe, expect, it, vi } from 'vitest'
import { parseEventCursor } from '../server/jobs/events.js'
import { createInterpretationWorker, runWorkerOnce } from '../apps/worker.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { transactionOn, type Tx } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'
import { claim, lockLease, disposeJobs, disposeExpiredJobs } from '../server/jobs/queue.js'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import type { RowDataPacket } from 'mysql2/promise'
import { createGrantService } from '../server/access/grants.js'
import { makeActor } from '../server/identity/session.js'
import { cleanTemporary } from '../server/history/cleanup.js'
import { createPrivacyService } from '../server/privacy/memory.js'
import { registerResource } from '../server/identity/guard.js'
import { fixtureQueue } from './E03-fixture.js'
import { createCatalog } from '../contracts/catalog.js'
import { cardIdentities } from '../deck/schema.js'
import { buildApi } from '../apps/api.js'

describe('E03 event recovery', () => {
  it('resumes at an exact attempt and sequence', () => {
    expect(parseEventCursor(undefined)).toEqual({ attempt: 0, sequence: 0 })
    expect(parseEventCursor('2:11')).toEqual({ attempt: 2, sequence: 11 })
  })
  it.each(['', '1', '01:2', '0:2', '1:0', '2:3.1', '2:9007199254740992'])('rejects malformed cursor %j', cursor => {
    expect(() => parseEventCursor(cursor)).toThrow()
  })
})

it('looks up an unknown dispatch without sending again', async () => {
  const lease = { jobId: 'job', attempt: 1, token: 'token' }
  const queue = {
    claim: async () => lease,
    renew: vi.fn(),
    prepare: async () => ({ kind: 'lookup' as const, attemptId: 'request' }),
    publish: vi.fn(), finish: vi.fn(), unknown: vi.fn(),
  }
  const provider = { send: vi.fn(), lookup: async () => ({ status: 'unknown' as const }) }
  await runWorkerOnce('worker', queue, provider)
  expect(provider.send).not.toHaveBeenCalled()
  expect(queue.unknown).toHaveBeenCalledWith(lease, 'request')
})


it.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('fences dead workers and excludes concurrent claims', () => withTestDatabase(async config => {
  await migrate(config)
  const id = randomUUID()
  const ownerId = randomUUID()
  const resourceId = randomUUID()
  const turn = randomUUID()
  await transactionOn(config, tx => tx.execute("INSERT INTO actors VALUES (?, 'guest')", [ownerId]))
  await transactionOn(config, tx => tx.execute(`
    INSERT INTO interpretation_jobs (id, actor_id, resource_kind, resource_id, dedupe_resource_id, resource_version,
      turn_key, purpose, input_digest, hold_id) VALUES (?, ?, 'reading', ?, ?, 1, ?, 'group', UNHEX(SHA2('input',256)), ?)
  `, [id, ownerId, resourceId, resourceId, turn, randomUUID()]))
  await transactionOn(config, tx => tx.query(`ALTER TABLE interpretation_jobs DROP INDEX job_purpose, DROP COLUMN live_purpose,
    ADD COLUMN live_purpose TINYINT GENERATED ALWAYS AS (IF(purpose='initial' AND disposed,NULL,1)) VIRTUAL,
    ADD UNIQUE KEY job_purpose (resource_kind,dedupe_resource_id,turn_key,purpose,live_purpose)`))
  const oldEventId = randomUUID()
  await transactionOn(config, async tx => {
    await tx.execute(`INSERT INTO privacy_events (actor_id,id,reading_id,turn_id,reading_version,memory_id,source_version,visible)
      VALUES (?,?,?,?,1,?,1,TRUE)`, [ownerId, oldEventId, resourceId, turn, randomUUID()])
    await tx.execute("UPDATE interpretation_jobs SET status='complete',resource_link=? WHERE id=?",
      [JSON.stringify({ eventIds: [oldEventId] }), id])
  })
  expect(await migrate(config)).toBe(1)
  expect(await migrate(config)).toBe(0)
  await transactionOn(config, async tx => {
    const [[old]] = await tx.execute<RowDataPacket[]>(`SELECT d.official,p.visible FROM interpretation_deliveries d
      JOIN privacy_events p ON p.id=d.event_id WHERE d.event_id=?`, [oldEventId])
    expect(old).toEqual({ official: 1, visible: 0 })
    await tx.execute("UPDATE interpretation_jobs SET status='queued',resource_link=NULL WHERE id=?", [id])
  })
  const take = () => transactionOn(config, tx => claim(tx, 'worker'))
  const leases = (await Promise.all([take(), take()])).filter(x => x !== undefined)
  expect(leases).toHaveLength(1)
  await transactionOn(config, tx => tx.execute('UPDATE interpretation_jobs SET lease_until = UTC_TIMESTAMP(6) WHERE id = ?', [id]))
  const next = await take()
  expect(next?.token).not.toBe(leases[0]!.token)
  await expect(transactionOn(config, tx => lockLease(tx, leases[0]!))).rejects.toThrow()
  await transactionOn(config, tx => lockLease(tx, next!))
  await expect(fixtureQueue(config).queue.worker.renew(leases[0]!)).rejects.toThrow()
  await fixtureQueue(config).queue.worker.renew(next!)
}))


it.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('recovers durable boundaries across killed worker processes', async () => withTestDatabase(async config => {
  await migrate(config)
  const { queue, provider, run } = fixtureQueue(config)
  const actor = makeActor(randomUUID(), 'account')
  await run(async tx => {
    await tx.execute("INSERT INTO actors VALUES (?, 'account')", [actor.id])
    await tx.execute('INSERT INTO grant_admins VALUES (?)', [actor.id])
    await tx.execute('CREATE TABLE fixture_results (id CHAR(36) PRIMARY KEY)')
    await tx.execute('CREATE TABLE fixture_provider (id CHAR(36) PRIMARY KEY)')
    await tx.execute(`UPDATE model_cost_policy SET enabled = TRUE, budget = 10000, base_quote = 10, follow_up_quote = 10,
      actor_limit = 100, batch_limit = 100, source_limit = 100, site_limit = 100, in_flight_limit = 100`)
  })
  const grants = createGrantService(run, Buffer.alloc(32, 7))
  const code = await grants.issueCode({ expiresAt: new Date(Date.now() + 600_000), limit: 10, followUpLimit: 2 }, actor)
  await grants.redeem(actor, code.code, randomUUID())
  const source = '0'.repeat(64)
  const expire = (id: string) => run(tx => tx.execute('UPDATE interpretation_jobs SET lease_until = UTC_TIMESTAMP(6) WHERE id = ?', [id]))
  for (const boundary of ['unclaimed', 'claimed', 'sent', 'completion', 'guard']) {
    const readingId = randomUUID()
    await run(tx => registerResource(tx, actor, { kind: 'reading', id: readingId, version: 1 }))
    const input = { readingId, turn: randomUUID(), purpose: 'final' as const, expectedVersion: 1 }
    const key = randomUUID()
    const enqueue = () => run(tx => queue.enqueue(tx, actor, input, key, source))
    const [a, b] = await Promise.all([enqueue(), enqueue()])
    expect(a.jobId).toBe(b.jobId)
    await expect(run(tx => queue.enqueue(tx, actor, { ...input, expectedVersion: 2 }, key, source))).rejects.toThrow()
    const child = spawn(process.execPath, ['--import', 'tsx', 'test/E03-fixture.ts'], {
      env: {
        ...process.env, NF_TEST_MYSQL_DATABASE: config.database, NF_E03_CHILD: boundary,
      }, stdio: 'ignore'
    })
    expect((await once(child, 'exit'))[1]).toBe('SIGKILL')
    await expire(a.jobId)
    const restored = fixtureQueue(config)
    await runWorkerOnce('restored', restored.queue.worker, provider)
    const view = await run(tx => restored.queue.get(tx, actor, a.jobId))
    if (boundary === 'guard') {
      expect(view.status).toBe('reconciling')
      await expect(run(tx => queue.retry(tx, actor, a.jobId, randomUUID(), source))).rejects.toThrow()
      await expire(a.jobId)
      await runWorkerOnce('restored', restored.queue.worker, provider)
      continue
    }
    expect(view.result?.text).toBe('fixture')
    const reader = async () => {
      let cursor: string | undefined
      const events = []
      for (;;) {
        const page = await run(tx => restored.queue.readEvents(tx, actor, a.jobId, cursor))
        if (page.event) {
          cursor = page.event.attempt + ':' + page.event.sequence
          events.push(page.event.type)
        }
        if (page.done) return events
      }
    }
    const [first, second] = await Promise.all([reader(), reader()])
    expect(first).toEqual(boundary === 'sent' || boundary === 'completion'
      ? ['status', 'status', 'section', 'status', 'complete'] : ['status', 'status', 'section', 'complete'])
    expect(first).toEqual(second)
    expect((await run(tx => queue.retry(tx, actor, a.jobId, randomUUID(), source))).status).toBe('complete')
  }
  async function freshJob() {
    const readingId = randomUUID()
    await run(tx => registerResource(tx, actor, { kind: 'reading', id: readingId, version: 1 }))
    const input = { readingId, turn: randomUUID(), purpose: 'final' as const, expectedVersion: 1 }
    const job = await run(tx => queue.enqueue(tx, actor, input, randomUUID(), source))
    return { readingId, input, job }
  }
  const replaceable = await freshJob()
  const replacementInput = replaceable.input
  await expect(run(tx => queue.enqueue(tx, actor, { ...replacementInput, purpose: 'group' }, randomUUID(), source))).rejects.toThrow()
  await run(tx => disposeJobs(tx, actor, { kind: 'reading', id: replaceable.readingId }))
  const replacement = await run(tx => queue.enqueue(tx, actor, replacementInput, randomUUID(), source))
  expect(replacement.jobId).not.toBe(replaceable.job.jobId)
  await run(tx => disposeJobs(tx, actor, { kind: 'reading', id: replaceable.readingId }))
  const failed = await freshJob()
  const lease = (await queue.worker.claim('retry-worker'))!
  const request = (await queue.worker.prepare(lease))!
  expect(request.kind).toBe('send')
  await queue.worker.finish(lease, request.attemptId, { status: 'failed', actual: 1n })
  const retryKey = randomUUID()
  const retry = () => run(tx => queue.retry(tx, actor, failed.job.jobId, retryKey, source))
  const retries = await Promise.all([retry(), retry()])
  expect(retries.map(view => view.attempt)).toEqual([2, 2])
  await runWorkerOnce('retry-worker', queue.worker, provider)
  const next = await run(tx => queue.readEvents(tx, actor, failed.job.jobId, '1:2'))
  expect(next.event).toMatchObject({ attempt: 2, sequence: 1, status: 'queued' })

  const deleted = await freshJob()
  const stale = (await queue.worker.claim('deleted-worker'))!
  const sent = (await queue.worker.prepare(stale))!
  await queue.worker.publish(stale, { text: 'discarded' })
  await run(tx => disposeJobs(tx, actor, { kind: 'reading', id: deleted.readingId }))
  await expect(queue.worker.publish(stale, { text: 'late' })).rejects.toThrow()
  await queue.worker.renew(stale)
  await queue.worker.finish(stale, sent.attemptId, {
    status: 'succeeded', actual: 3n, result: {
      text: 'late', generatedAt: '2026-12-17', modelVersion: 'fixture', promptVersion: 'fixture'
    }
  })
  await expect(run(tx => queue.get(tx, actor, deleted.job.jobId))).rejects.toThrow()
  const [[invoice]] = await run(tx => tx.execute<RowDataPacket[]>('SELECT actual FROM model_cost_attempts WHERE id = ?', [sent.attemptId]))
  expect(invoice!.actual).toBe('3')
  const [[gone]] = await run(tx => tx.execute<RowDataPacket[]>('SELECT input_body, result, authorized_refs FROM interpretation_jobs WHERE id = ?', [deleted.job.jobId]))
  expect(gone).toEqual({ input_body: null, result: null, authorized_refs: null })
  const [events] = await run(tx => tx.execute<RowDataPacket[]>('SELECT body FROM interpretation_events WHERE job_id = ?', [deleted.job.jobId]))
  expect(events).toHaveLength(0)
  await run(tx => disposeExpiredJobs(tx, new Date(Date.now() + 86_400_001)))
  const compacted = await run(tx => queue.readEvents(tx, actor, failed.job.jobId))
  expect(compacted).toMatchObject({ event: { type: 'complete', result: { text: 'fixture' } }, done: true })
  for (const table of ['fixture_results', 'fixture_provider']) {
    const [[row]] = await run(tx => tx.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM ??', [table]))
    expect(row!.n).toBe(5)
  }
  const [[usage]] = await run(tx => tx.query<RowDataPacket[]>('SELECT remaining FROM model_grants'))
  expect(usage!.remaining).toBe(5)
}), 20_000)


it.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('serves owned SSE after restarting the API and settles one official reading', () => withTestDatabase(async config => {
  await migrate(config)
  const transaction = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(config, work)
  const catalog = createCatalog({ deckVersion: 'cards', meaningVersion: 'meanings', imageManifestVersion: 'images' })
  const origin = 'https://night-ferry.example'
  const sessions = { keyVersion: 'test', keys: { test: Buffer.alloc(32, 4) }, commandKey: Buffer.alloc(32, 5) }
  const readingContent = () => cardIdentities.map(card => ({ ...card, cues: [{ id: 'cue', text: 'example' }] }))
  const configApi = { identity: { origin, transaction }, sessions, catalog, readingContent }
  let api = buildApi(configApi)
  try {
    const guest = () => api.inject({ method: 'POST', url: '/api/v1/auth/guest', headers: { origin } })
    const user = await guest()
    const cookie = String(user.headers['set-cookie']).split(';')[0]!
    const other = String((await guest()).headers['set-cookie']).split(';')[0]!
    const actor = makeActor(user.json().id, 'guest')
    const admin = makeActor(randomUUID(), 'account')
    await transaction(async tx => {
      await tx.execute("INSERT INTO actors VALUES (?, 'account')", [admin.id])
      await tx.execute('INSERT INTO grant_admins VALUES (?)', [admin.id])
    })
    const grants = createGrantService(transaction, Buffer.alloc(32, 2))
    const issued = await grants.issueCode({ expiresAt: new Date(Date.now() + 600_000), limit: 4, followUpLimit: 1 }, admin)
    await grants.redeem(actor, issued.code, randomUUID())
    const post = (path: string, payload: object, key = randomUUID() as string) =>
      api.inject({ method: 'POST', url: '/api/v1' + path, headers: { origin, cookie, 'idempotency-key': key }, payload })
    const get = (path: string, headers: Record<string, string> = {}) =>
      api.inject({ method: 'GET', url: '/api/v1' + path, headers: { cookie, ...headers } })
    const start = await post('/sessions', { spread: { id: 'single', version: '1' } })
    const revealed = await post('/sessions/' + start.json().sessionId + '/reveal', { selectionIds: [], fill: true })
    const reading = revealed.json()
    const input = { readingId: reading.id, expectedVersion: reading.version, turn: reading.turn, purpose: 'final' }
    expect((await post('/interpretations', input)).statusCode).toBe(429)
    await transaction(tx => tx.execute(`UPDATE model_cost_policy SET enabled = TRUE, budget = 100,
      base_quote = 5, follow_up_quote = 5, actor_limit = 8, source_limit = 8, batch_limit = 8, site_limit = 8, in_flight_limit = 8`))
    const key = randomUUID()
    const created = await post('/interpretations', input, key)
    expect(created.statusCode).toBe(202)
    const id = created.json().jobId as string
    expect((await get('/readings/' + reading.id)).json().reading.currentJobId).toBe(id)
    await api.close()
    api = buildApi(configApi)
    expect((await post('/interpretations', input, key)).json()).toEqual({ jobId: id })
    const path = '/jobs/' + id
    expect((await get(path, { cookie: other })).statusCode).toBe(404)
    expect((await get(path + '/events', { 'last-event-id': '1:999999' })).statusCode).toBe(422)
    const send = vi.fn(async () => ({
      status: 'succeeded' as const, actual: 2n,
      result: { text: 'test reading', generatedAt: '2026-12-17', modelVersion: 'fixture', promptVersion: 'fixture' }
    }))
    const worker = createInterpretationWorker({ catalog, sessions, transaction, readingContent }, { send, lookup: vi.fn() })
    await worker.runOnce('fixture')
    const view = await get(path)
    expect(view.json()).toMatchObject({ status: 'complete', attempt: 1, result: { text: 'test reading' }, resourceVersion: 2 })
    expect(view.headers['cache-control']).toBe('no-store')
    const readers = await Promise.all([get(path + '/events', { 'last-event-id': '1:1' }), get(path + '/events', { 'last-event-id': '1:1' })])
    for (const stream of readers) {
      expect(stream.statusCode).toBe(200)
      expect(stream.headers['content-type']).toContain('text/event-stream')
      expect(stream.payload.match(/^id: .+$/gm)).toEqual(['id: 1:2', 'id: 1:3'])
    }
    expect((await post('/interpretations', input, key)).json()).toEqual({ jobId: id })
    expect((await post('/interpretations', input, randomUUID())).json()).toEqual({ jobId: id })
    expect((await post(path + '/retry', {})).json()).toMatchObject({ status: 'complete', jobId: id })
    expect(await worker.runOnce('fixture')).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
    const endpoint = await api.listen({ host: '127.0.0.1', port: 0 })
    const transient: { jobId: string; readingId: string }[] = []
    async function retainedPayloads(jobId: string) {
      const [[row]] = await transaction(tx => tx.execute<RowDataPacket[]>(`
        SELECT input_body,result,authorized_refs,resource_link,
          (SELECT COUNT(*) FROM interpretation_events e WHERE e.job_id=j.id) AS events
        FROM interpretation_jobs j WHERE id=?`, [jobId]))
      return row
    }
    const cleared = { input_body: null, result: null, authorized_refs: null, resource_link: null, events: 0 }
    for (const boundary of ['withdraw-before', 'withdraw-after', 'erase-before']) {
      const newSession = await post('/sessions', { spread: { id: 'single', version: '1' } })
      const current = (await post('/sessions/' + newSession.json().sessionId + '/reveal', { selectionIds: [], fill: true })).json()
      const localQuote = { id: randomUUID(), version: 1, text: 'fixture source', local: true }
      expect((await post('/journals/share', {
        target: { kind: 'reading', id: current.id, version: current.version },
        turn: current.turn, expectedGrantRevision: 0, confirmed: true, quotes: [localQuote]
      })).statusCode).toBe(200)
      const submitted = await post('/interpretations', { readingId: current.id, turn: current.turn, expectedVersion: current.version, purpose: 'final' })
      expect(submitted.statusCode).toBe(202)
      const jobId = submitted.json().jobId
      transient.push({ jobId, readingId: current.id })
      const jobPath = '/jobs/' + jobId
      let resume!: () => void
      const wait = new Promise<void>(done => { resume = done })
      let partReady!: () => void
      const ready = new Promise<void>(done => { partReady = done })
      const delayed = createInterpretationWorker({ catalog, sessions, transaction, readingContent }, {
        send: async (_attempt, context, publish) => {
          expect(context.allowed.quotes[0]?.text).toBe(localQuote.text)
          await publish({ text: 'derived fixture section' })
          partReady()
          await wait
          return {
            status: 'succeeded', actual: 2n, result: {
              text: 'derived fixture complete', generatedAt: '2026-12-17',
              modelVersion: 'fixture', promptVersion: 'fixture'
            }
          }
        }, lookup: vi.fn(),
      })
      const processing = delayed.runOnce('delayed')
      await Promise.race([ready, processing.then(() => { throw new Error('Worker finished before section: ' + boundary) })])
      const controller = new AbortController()
      const stream = await fetch(endpoint + '/api/v1' + jobPath + '/events', { headers: { cookie, 'last-event-id': '1:2' }, signal: controller.signal })
      const chunk = await stream.body!.getReader().read()
      expect(new TextDecoder().decode(chunk.value)).toContain('derived fixture section')
      controller.abort()
      const withdraw = () => post('/journals/withdraw-local', { id: localQuote.id, version: 1 })
      if (boundary === 'withdraw-before') expect((await withdraw()).statusCode).toBe(204)
      if (boundary === 'erase-before') {
        const scope = (await get('/erasure/reading/' + current.id)).json()
        const deleted = await api.inject({
          method: 'DELETE', url: '/api/v1/readings/' + current.id, headers: { origin, cookie, 'idempotency-key': randomUUID() },
          payload: { version: scope.resource.version, proof: scope.proof, retainJournalIds: [] }
        })
        expect(deleted.statusCode).toBe(204)
        expect(await retainedPayloads(jobId)).toEqual(cleared)
      }
      resume()
      await processing
      if (boundary !== 'withdraw-after') expect(await retainedPayloads(jobId)).toEqual(cleared)
      if (boundary === 'withdraw-after') {
        const original = await get('/history/' + current.id + '/receipt')
        expect(original.body).toContain('derived fixture complete')
        expect((await withdraw()).statusCode).toBe(204)
        const reads = await Promise.all(
          ['/readings/' + current.id, '/history/' + current.id + '/receipt', jobPath, jobPath + '/events'].map(path => get(path)))
        expect(reads.map(response => response.statusCode)).toEqual([200, 200, 410, 410])
        for (const response of reads) expect(response.body).not.toContain('derived fixture complete')
        expect(original.body).toContain('derived fixture complete')
      }
      for (const path of [jobPath, jobPath + '/events']) {
        const response = await get(path, { 'last-event-id': '1:3' })
        expect([404, 410]).toContain(response.statusCode)
        expect(response.body).not.toContain('derived fixture')
      }
    }
    const [[cost]] = await transaction(tx => tx.query<RowDataPacket[]>('SELECT SUM(actual) AS actual FROM model_cost_attempts'))
    const [[balance]] = await transaction(tx => tx.query<RowDataPacket[]>('SELECT remaining FROM model_grants'))
    expect(cost!.actual).toBe('8')
    expect(balance!.remaining).toBe(2)
    const token = randomBytes(32).toString('base64url')
    const accountCookie = '__Host-nf_session=' + token
    await transaction(tx => tx.execute('INSERT INTO actor_sessions VALUES (?, ?, UTC_TIMESTAMP(6) + INTERVAL 1 DAY)',
      [createHash('sha256').update(token).digest(), admin.id]))
    const grant = await grants.issueCode({ expiresAt: new Date(Date.now() + 600_000), limit: 1, followUpLimit: 0 }, admin)
    await grants.redeem(admin, grant.code, randomUUID())
    const accountPost = (path: string, payload: object) => api.inject({
      method: 'POST', url: '/api/v1' + path,
      headers: { origin, cookie: accountCookie, 'idempotency-key': randomUUID() }, payload
    })
    const topic = '夜渡计划'
    const memory = await accountPost('/memories', {
      scope: { kind: 'personal' }, mode: 'once', text: 'fixture memory', trigger: topic,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(), confirmed: true, sync: true
    })
    expect(memory.statusCode).toBe(201)
    for (const label of ['late', 'expired', 'legacy']) {
      const added = await accountPost('/memories', {
        scope: { kind: 'personal' }, mode: 'once', text: label, trigger: topic,
        expiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), confirmed: true, sync: true
      })
      expect(added.statusCode).toBe(201)
    }
    let lateId = ''
    let expiresId = ''
    let legacyId = ''
    const table = await accountPost('/sessions', { spread: { id: 'single', version: '1' }, question: topic })
    const current = (await accountPost('/sessions/' + table.json().sessionId + '/reveal', { selectionIds: [], fill: true })).json()
    const target = { kind: 'reading' as const, id: current.id, version: current.version }
    const started = await accountPost('/interpretations', { readingId: current.id, turn: current.turn, expectedVersion: current.version, purpose: 'final' })
    const jobPath = '/jobs/' + started.json().jobId
    let release!: () => void
    const gate = new Promise<void>(done => { release = done })
    let published!: (id: string) => void
    const emitted = new Promise<string>(done => { published = done })
    const onceWorker = createInterpretationWorker({ catalog, sessions, transaction, readingContent }, {
      send: async (_attempt, context, publish) => {
        const id = context.allowed.memories.find(line => line.text === 'fixture memory')!.eventId!
        lateId = context.allowed.memories.find(line => line.text === 'late')!.eventId!
        expiresId = context.allowed.memories.find(line => line.text === 'expired')!.eventId!
        legacyId = context.allowed.memories.find(line => line.text === 'legacy')!.eventId!
        await publish({ text: 'once fixture', visibleEventIds: [id, lateId, expiresId, legacyId] })
        published(id)
        await gate
        return {
          status: 'succeeded', actual: 1n, result: {
            text: 'once fixture', generatedAt: '2026-12-17',
            modelVersion: 'fixture', promptVersion: 'fixture'
          }, visibleEventIds: [id]
        }
      }, lookup: vi.fn(),
    })
    const running = onceWorker.runOnce('once')
    const eventId = await Promise.race([emitted, running.then(() => { throw new Error('Missing checked section') })])
    const state = async () => {
      const [[row]] = await transaction(tx => tx.execute<RowDataPacket[]>(`SELECT e.visible,e.acknowledged,s.consumed
        FROM privacy_events e JOIN privacy_sources s ON s.id=e.memory_id AND s.actor_id=e.actor_id WHERE e.id=?`, [eventId]))
      return [row!.visible, row!.acknowledged, row!.consumed]
    }
    try {
      expect(await state()).toEqual([0, 0, 0])
      const prompt = await transaction(tx => createPrivacyService(tx).contextFor(admin, target, current.turn))
      expect(prompt.memories).toEqual([])
      const abort = new AbortController()
      const stream = await fetch(endpoint + '/api/v1' + jobPath + '/events', { headers: { cookie: accountCookie, 'last-event-id': '1:2' }, signal: abort.signal })
      expect(new TextDecoder().decode((await stream.body!.getReader().read()).value)).toContain(eventId)
      abort.abort()
      expect(await state()).toEqual([0, 0, 0])
    } finally { release() }
    await running
    const final = (await get(jobPath, { cookie: accountCookie })).json()
    expect(final.eventIds).toEqual([eventId])
    expect((await get(jobPath + '/events', { cookie: accountCookie })).body).toContain(eventId)
    expect(await state()).toEqual([0, 0, 0])
    for (let retry = 0;retry < 2;retry++) {
      expect((await accountPost('/memories/events/' + eventId + '/ack', final.ackTarget)).statusCode).toBe(204)
    }
    expect((await accountPost('/memories/events/' + lateId + '/ack', final.ackTarget)).statusCode).toBe(204)
    expect(await state()).toEqual([1, 1, 1])
    // A completed pre-fix job only kept this ID in its persisted section.
    await transaction(async tx => {
      await tx.execute('DELETE FROM interpretation_deliveries WHERE event_id=?', [legacyId])
      await tx.execute('UPDATE privacy_events SET visible=TRUE WHERE id=?', [legacyId])
    })
    expect(await migrate(config)).toBe(1)
    expect(await migrate(config)).toBe(0)
    for (const id of [lateId, legacyId, legacyId]) {
      expect((await accountPost('/memories/events/' + id + '/ack', final.ackTarget)).statusCode).toBe(204)
    }
    const nextTable = await accountPost('/sessions', { spread: { id: 'single', version: '1' }, question: topic })
    const next = (await accountPost('/sessions/' + nextTable.json().sessionId + '/reveal', { selectionIds: [], fill: true })).json()
    const nextContext = () => transaction(tx => createPrivacyService(tx).contextFor(admin,
      { kind: 'reading', id: next.id, version: next.version }, next.turn))
    expect((await nextContext()).memories).toEqual([])
    await transaction(tx => tx.execute('UPDATE interpretation_jobs SET expires_ms=? WHERE id=?', [Date.now() - 1, started.json().jobId]))
    expect((await accountPost('/memories/events/' + expiresId + '/ack', final.ackTarget)).statusCode).toBe(409)
    expect((await nextContext()).memories.map(line => line.text)).toEqual(['expired'])
    await cleanTemporary(new Date(Date.now() + 25 * 3600_000), transaction)
    for (const { jobId, readingId } of transient) {
      expect(await retainedPayloads(jobId)).toEqual(cleared)
      const [rows] = await transaction(tx => tx.execute<RowDataPacket[]>('SELECT id FROM table_readings WHERE id=?', [readingId]))
      expect(rows).toHaveLength(0)
    }
    const [pins] = await transaction(tx => tx.execute<RowDataPacket[]>(
      'SELECT official FROM interpretation_deliveries WHERE job_id=? AND NOT official', [started.json().jobId]))
    expect(pins).toHaveLength(0)
    expect((await get(jobPath, { cookie: accountCookie })).json().result.text).toBe('once fixture')



  } finally {
    api.server.closeAllConnections()
    await api.close()
  }
}), 20_000)

it('validates worker-only calendar dates before any API initialization', async () => {
  const source = `import { Value } from '@sinclair/typebox/value'
    import { CompletedTextSchema } from './contracts/models.ts'
    const valid = day => Value.Check(CompletedTextSchema, {text:'fixture',generatedAt:day,modelVersion:'m',promptVersion:'p'})
    if (!valid('2024-02-29') || valid('2025-02-29') || valid('2026-02-30')) process.exitCode = 1`
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], { stdio: 'ignore' })
  expect((await once(child, 'exit'))[0]).toBe(0)
})

it('renews a healthy long request and aborts work on a lost lease', async () => {
  vi.useFakeTimers()
  try {
    for (const loseLease of [false, true]) {
      const lease = { jobId: 'test', attempt: 1, token: randomUUID() }
      let liveUntil = Date.now() + 60_000
      const queue = {
        claim: async () => lease,
        renew: vi.fn(async () => {
          if (loseLease || Date.now() >= liveUntil) throw new Error('fenced')
          liveUntil = Date.now() + 60_000
        }),
        prepare: async () => ({ kind: 'send' as const, attemptId: 'fixture', context: null }),
        publish: vi.fn(), finish: vi.fn(), unknown: vi.fn(),
      }
      let aborted = false
      const provider = {
        send: vi.fn(async (_id: string, _context: null, _publish: unknown, signal: AbortSignal) => {
          await new Promise<void>(done => {
            const timer = setTimeout(done, 61_000)
            signal.addEventListener('abort', () => { aborted = true; clearTimeout(timer); done() }, { once: true })
          })
          if (signal.aborted) throw new Error('aborted')
          if (Date.now() >= liveUntil) throw new Error('expired')
          return { status: 'failed' as const, actual: 1n }
        }), lookup: vi.fn(),
      }
      const worker = runWorkerOnce('worker', queue, provider)
      await vi.advanceTimersByTimeAsync(61_001)
      await worker
      expect(aborted).toBe(loseLease)
      expect(queue.renew).toHaveBeenCalledTimes(loseLease ? 1 : 4)
      expect(queue.finish).toHaveBeenCalledTimes(loseLease ? 0 : 1)
      expect(provider.send).toHaveBeenCalledTimes(1)
      expect(provider.lookup).not.toHaveBeenCalled()
      expect(queue.unknown).not.toHaveBeenCalled()
    }
  } finally { vi.useRealTimers() }
})
