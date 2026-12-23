/** 验证多次模型调用如何共用基础预占，以及失败、费用未知和过期时的预算与扣次。 */

import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { transactionOn, type Tx } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { dispatch, reserve } from '../server/access/admission.js'
import { expireHolds, listUncertain, readBudget, release, settle, trim } from '../server/access/ledger.js'
import { createGrantService, lockEligibleGrant, transferGrant } from '../server/access/grants.js'
import { claimState } from '../server/identity/claim.js'
import { makeActor, type Actor } from '../server/identity/session.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

const sourceKey = 'e'.repeat(64)
const reading = () => ({ kind: 'reading' as const, id: randomUUID() })

async function setup(work: (context: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  await withTestDatabase(async config => {
    await migrate(config)
    expect(await migrate(config)).toBe(0)
    await work(await fixture(<T>(fn: (tx: Tx) => Promise<T>) => transactionOn(config, fn)))
  })
}

async function fixture(run: <T>(work: (tx: Tx) => Promise<T>) => Promise<T>) {
  const admin = makeActor(randomUUID(), 'account')
  await run(async tx => {
    await tx.execute("INSERT INTO actors VALUES (?, 'account')", [admin.id])
    await tx.execute('INSERT INTO grant_admins VALUES (?)', [admin.id])
  })
  const grants = createGrantService(run, Buffer.alloc(32, 7))
  async function actor(kind: 'guest' | 'account' = 'guest') {
    const user = makeActor(randomUUID(), kind)
    await run(tx => tx.execute('INSERT INTO actors VALUES (?, ?)', [user.id, kind]))
    return user
  }
  const issue = (batchId = 'trial', limit = 8) => grants.issueCode({
    expiresAt: new Date(Date.now() + 600_000), limit, followUpLimit: 1, batchId,
  }, admin)
  async function authorize(user: Actor, batchId = 'trial') {
    const issued = await issue(batchId)
    return grants.redeem(user, issued.code, randomUUID())
  }
  const configure = (budget: string, warning = budget) => run(tx => tx.execute(`
    UPDATE model_cost_policy SET enabled = 1, budget = ?, warning = ?, base_quote = 10, follow_up_quote = 10,
      idle_seconds = 1800, rate_seconds = 60, actor_limit = 100, source_limit = 100,
      batch_limit = 100, site_limit = 100, in_flight_limit = 100
  `, [budget, warning]))
  const quota = (user: Actor) => run(tx => lockEligibleGrant(tx, user))
  const admit = (user: Actor, resource: ReturnType<typeof reading>, remainingCalls: number, bucket: 'base' | 'followUp' = 'base', purpose = 'base') =>
    run(async tx => reserve(tx, { actor: user, grant: (await lockEligibleGrant(tx, user))!, resource, bucket, purpose, remainingCalls, sourceKey }))
  const send = async (user: Actor, holdId: string) => {
    const attemptId = randomUUID()
    expect(await run(tx => dispatch(tx, { actor: user, holdId, attemptId }))).toEqual({ dispatched: true, quote: 10n })
    expect(await run(tx => dispatch(tx, { actor: user, holdId, attemptId }))).toEqual({ dispatched: false, quote: 10n })
    return attemptId
  }
  return { run, actor, authorize, configure, quota, admit, send, issue, redeem: grants.redeem }
}

const dbTest = test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')

dbTest('E02 settles a shared base interpretation once across progress, direct, late redemption and failure', () => setup(async f => {
  const user = await f.actor()
  await f.authorize(user)
  await expect(f.admit(user, reading(), 1)).rejects.toMatchObject({ statusCode: 429 })
  await f.configure('1000')
  const baseUsed = []
  for (const stages of [3, 1, 2, 3]) {
    const resource = reading()
    const before = (await f.quota(user))!.remaining
    const hold = await f.admit(user, resource, stages)
    const first = await f.send(user, hold.id)
    if (baseUsed.length === 3) {
      await f.run(tx => settle(tx, { holdId: hold.id, attemptId: first, status: 'failed', actual: 4n }))
    } else {
      let attempt = first
      for (let remaining = stages - 1; remaining > 0; remaining--) {
        await f.run(tx => settle(tx, { holdId: hold.id, attemptId: attempt, status: 'succeeded', actual: 4n }))
        expect(await f.admit(user, resource, remaining)).toEqual(hold)
        attempt = await f.send(user, hold.id)
      }
      const outcome = { holdId: hold.id, attemptId: attempt, status: 'succeeded' as const, actual: 4n, resultId: randomUUID() }
      expect(await f.run(tx => settle(tx, outcome))).toMatchObject({ userCompleted: true, resultId: outcome.resultId })
      expect(await f.run(tx => settle(tx, outcome))).toMatchObject({ userCompleted: true, resultId: outcome.resultId })
      expect(await f.admit(user, resource, 1)).toMatchObject({ id: hold.id, state: 'completed' })
    }
    baseUsed.push(before - (await f.quota(user))!.remaining)
  }
  expect(baseUsed).toEqual([1, 1, 1, 0])
  const resource = reading()
  const base = await f.admit(user, resource, 3)
  const extra = await f.admit(user, resource, 1, 'followUp', 'extra1')
  const attemptId = await f.send(user, extra.id)
  await f.run(tx => settle(tx, { holdId: extra.id, attemptId, status: 'succeeded', actual: 8n, resultId: randomUUID() }))
  await expect(f.admit(user, resource, 1, 'followUp', 'extra2')).rejects.toMatchObject({ statusCode: 429 })
  await f.run(tx => trim(tx, base.id, 1))
  expect(await f.admit(user, resource, 1)).toEqual(base)
  const target = await f.actor('account')
  expect(await f.run(tx => transferGrant(tx, user, target))).toEqual({ status: 'transferred' })
  const attempt = await f.send(target, base.id)
  await f.run(tx => settle(tx, { holdId: base.id, attemptId: attempt, status: 'succeeded', actual: 1n, resultId: randomUUID() }))
  expect(await f.quota(target)).toMatchObject({ remaining: 4, followUpRemaining: 0 })
}))

dbTest('E02 serializes the budget, retains uncertain cost, and records over-quote liability', () => setup(async f => {
  await f.configure('20', '10')
  const users = await Promise.all([f.actor(), f.actor()])
  await Promise.all(users.map(user => f.authorize(user)))
  const results = await Promise.allSettled(users.map(user => f.admit(user, reading(), 2)))
  const admitted = results.filter(result => result.status === 'fulfilled')
  expect(admitted).toHaveLength(1)
  const { id } = admitted[0]!.value
  const user = users[results.findIndex(result => result.status === 'fulfilled')]!
  const attemptId = await f.send(user, id)
  const unknown = { holdId: id, attemptId, status: 'unknown' as const }
  await f.run(tx => settle(tx, unknown))
  await f.run(tx => settle(tx, unknown))
  await f.run(tx => release(tx, id))
  expect(await f.run(readBudget)).toMatchObject({ held: 10n, actual: 0n, warning: true })
  expect(await f.run(tx => listUncertain(tx, 10))).toMatchObject([{ holdId: id, attemptId, quote: 10n }])
  const final = { holdId: id, attemptId, status: 'failed' as const, actual: 21n }
  await f.run(tx => settle(tx, final))
  await f.run(tx => settle(tx, final))
  expect(await f.run(readBudget)).toMatchObject({ held: 0n, actual: 21n, exceeded: true })
  expect(await f.run(tx => listUncertain(tx, 10))).toEqual([])
  await expect(f.admit(user, reading(), 1)).rejects.toMatchObject({ statusCode: 429 })
  expect((await f.quota(user))!.remaining).toBe(8)
}))

dbTest('E02 expires idle allocations and limits actual dispatches', () => setup(async f => {
  await f.configure('100')
  const user = await f.actor()
  await f.authorize(user)
  const idle = await f.admit(user, reading(), 2)
  await f.run(tx => tx.execute("UPDATE model_credit_holds SET idle_until = UTC_TIMESTAMP(6) - INTERVAL 1 SECOND WHERE id = ?", [idle.id]))
  expect(await f.run(tx => expireHolds(tx, 1))).toBe(1)
  expect(await f.run(readBudget)).toMatchObject({ held: 0n })
  const hold = await f.admit(user, reading(), 2)
  await f.run(tx => tx.execute('UPDATE model_cost_policy SET actor_limit = 1'))
  const attemptId = await f.send(user, hold.id)
  await f.run(tx => settle(tx, { holdId: hold.id, attemptId, status: 'succeeded', actual: 1n }))
  await expect(f.run(tx => dispatch(tx, { actor: user, holdId: hold.id, attemptId: randomUUID() }))).rejects.toMatchObject({ statusCode: 429 })
  expect(await f.run(readBudget)).toMatchObject({ held: 10n, actual: 1n })
}))

dbTest('E02 preserves in-flight settlement during cleanup and a hold quote across policy changes', () => setup(async f => {
  await f.configure('20')
  const user = await f.actor()
  await f.authorize(user)
  const resource = reading()
  const hold = await f.admit(user, resource, 2)
  await f.run(tx => tx.execute('UPDATE model_cost_policy SET base_quote = 15, budget = 15, warning = 15'))
  expect(await f.admit(user, resource, 2)).toEqual(hold)
  await expect(f.admit(user, reading(), 1)).rejects.toMatchObject({ statusCode: 429 })
  const attemptId = await f.send(user, hold.id)
  await f.run(tx => tx.execute("UPDATE model_credit_holds SET idle_until = UTC_TIMESTAMP(6) - INTERVAL 1 SECOND WHERE id = ?", [hold.id]))
  expect(await f.run(tx => expireHolds(tx, 10))).toBe(0)
  const resultId = randomUUID()
  expect(await f.run(tx => settle(tx, { holdId: hold.id, attemptId, status: 'succeeded', actual: 1n, resultId })))
    .toEqual({ userCompleted: true, resultId })
  expect(await f.run(readBudget)).toMatchObject({ actual: 1n, held: 0n, exceeded: false })
  expect((await f.quota(user))!.remaining).toBe(7)
}))

dbTest('E02 allows explicit retry after known failure and blocks retry while the attempted cost is unknown', () => setup(async f => {
  await f.configure('100')
  const user = await f.actor()
  await f.authorize(user)
  const resource = reading()
  const first = await f.admit(user, resource, 1)
  const attemptId = await f.send(user, first.id)
  await f.run(tx => settle(tx, { holdId: first.id, attemptId, status: 'unknown' }))
  await f.run(tx => release(tx, first.id))
  await expect(f.admit(user, resource, 1)).rejects.toMatchObject({ statusCode: 409 })
  await f.run(tx => settle(tx, { holdId: first.id, attemptId, status: 'failed', actual: 1n }))
  const retry = await f.admit(user, resource, 1)
  expect(retry.id).not.toEqual(first.id)
  const secondId = await f.send(user, retry.id)
  await f.run(tx => settle(tx, { holdId: retry.id, attemptId: secondId, status: 'succeeded', actual: 3n, resultId: randomUUID() }))
  expect(await f.run(readBudget)).toMatchObject({ held: 0n, actual: 4n })
  expect((await f.quota(user))!.remaining).toBe(7)
}))

dbTest.each(['source_limit', 'batch_limit', 'site_limit'] as const)('E02 applies the %s across actors', limit => setup(async f => {
  await f.configure('100')
  const [one, two] = await Promise.all([f.actor(), f.actor()])
  await Promise.all([f.authorize(one), f.authorize(two)])
  const first = await f.admit(one, reading(), 1)
  const second = await f.admit(two, reading(), 1)
  await f.run(tx => tx.query('UPDATE model_cost_policy SET ?? = 1', [limit]))
  const attemptId = await f.send(one, first.id)
  await f.run(tx => settle(tx, { holdId: first.id, attemptId, status: 'failed', actual: 0n }))
  await expect(f.run(tx => dispatch(tx, { actor: two, holdId: second.id, attemptId: randomUUID() })))
    .rejects.toMatchObject({ statusCode: 429 })
}))

dbTest('E02 retains exact large integer liabilities and raises each warning threshold once', () => setup(async f => {
  const quote = 9_007_199_254_740_993n
  await f.configure((quote * 3n).toString(), quote.toString())
  await f.run(tx => tx.execute('UPDATE model_cost_policy SET base_quote = ?', [quote.toString()]))
  const user = await f.actor()
  await f.authorize(user)
  for (let i = 0; i < 2; i++) {
    const hold = await f.admit(user, reading(), 1)
    const attemptId = randomUUID()
    expect(await f.run(tx => dispatch(tx, { actor: user, holdId: hold.id, attemptId })))
      .toEqual({ dispatched: true, quote })
    await f.run(tx => settle(tx, { holdId: hold.id, attemptId, status: 'failed', actual: quote - 1n }))
  }
  expect(await f.run(readBudget)).toMatchObject({ actual: (quote - 1n) * 2n, held: 0n, warning: true })
  const [[warnings]] = await f.run(tx => tx.query<(import('mysql2/promise').RowDataPacket & { count: number })[]>(
    'SELECT COUNT(*) AS count FROM model_cost_warnings'))
  expect(warnings?.count).toBe(1)
}))

dbTest('E02 charges one credit when different follow-up purposes reference the same saved result', () => setup(async f => {
  await f.configure('100')
  const user = await f.actor()
  await f.authorize(user)
  const grant = (await f.quota(user))!
  await f.run(tx => tx.execute('UPDATE model_grants SET follow_up_limit = 2, follow_up_remaining = 2 WHERE id = ?', [grant.id]))
  const resource = reading()
  const holds = await Promise.all(['extra1', 'extra2'].map(purpose => f.admit(user, resource, 1, 'followUp', purpose)))
  const attempts = await Promise.all(holds.map(hold => f.send(user, hold.id)))
  const resultId = randomUUID()
  const outcomes = holds.map((hold, index) => ({
    holdId: hold.id, attemptId: attempts[index]!, status: 'succeeded' as const, actual: 4n, resultId,
  }))
  const settlements = await Promise.all(outcomes.map(outcome => f.run(tx => settle(tx, outcome))))
  expect(settlements.filter(result => result.userCompleted)).toEqual([{ userCompleted: true, resultId }])
  expect(settlements.filter(result => !result.userCompleted)).toEqual([{ userCompleted: false }])
  for (const [index, outcome] of outcomes.entries()) {
    expect(await f.run(tx => settle(tx, outcome))).toEqual(settlements[index])
  }
  expect(await f.quota(user)).toMatchObject({ followUpRemaining: 1 })
  expect(await f.run(readBudget)).toMatchObject({ actual: 8n, held: 0n })
  const independent = await f.admit(user, reading(), 1, 'followUp', 'extra1')
  const attemptId = await f.send(user, independent.id)
  expect(await f.run(tx => settle(tx, { holdId: independent.id, attemptId, status: 'succeeded', actual: 2n, resultId })))
    .toEqual({ userCompleted: true, resultId })
}))

dbTest('E02 installs the scoped result constraint on the previous ledger schema once', () =>
  withTestDatabase(async config => {
    await migrate(config)
    await transactionOn(config, tx => tx.execute('ALTER TABLE model_credit_holds DROP INDEX hold_accounted_result'))
    expect(await migrate(config)).toBe(1)
    expect(await migrate(config)).toBe(0)
  }))


dbTest.each([
  ['base', 'followUp'], ['followUp', 'base'],
] as const)('only replaces an exhausted grant after consuming %s then %s', (first, second) => setup(async f => {
  await f.configure('1000')
  const user = await f.actor()
  const old = await f.issue('original', 1)
  const oldKey = randomUUID()
  await f.redeem(user, old.code, oldKey)
  const [replacement, other] = await Promise.all([f.issue('new', 2), f.issue('other', 2)])
  const replacementKey = randomUUID()
  const complete = async (bucket: 'base' | 'followUp', reconcile = false) => {
    const hold = await f.admit(user, reading(), 1, bucket, bucket)
    const attemptId = await f.send(user, hold.id)
    if (reconcile) {
      await f.run(tx => settle(tx, { holdId: hold.id, attemptId, status: 'unknown' }))
      await expect(f.redeem(user, replacement.code, replacementKey)).rejects.toMatchObject({ statusCode: 409 })
    }
    const outcome = { holdId: hold.id, attemptId, status: 'succeeded' as const, actual: 4n, resultId: randomUUID() }
    expect(await f.run(tx => settle(tx, outcome))).toMatchObject({ userCompleted: true })
    return outcome
  }
  const firstOutcome = await complete(first)
  await expect(f.redeem(user, replacement.code, replacementKey)).rejects.toMatchObject({ statusCode: 409 })
  const secondOutcome = await complete(second, true)
  expect(await f.quota(user)).toMatchObject({ id: old.id, remaining: 0, followUpRemaining: 0 })
  const replaced = await Promise.allSettled([
    f.redeem(user, replacement.code, replacementKey), f.redeem(user, other.code, randomUUID()),
  ])
  expect(replaced.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  const winner = replaced.find(result => result.status === 'fulfilled')!
  const loser = replaced.find(result => result.status === 'rejected')!
  expect(loser.reason).toMatchObject({ statusCode: 409 })
  expect(await f.quota(user)).toMatchObject({ id: winner.value.id, remaining: 2, followUpRemaining: 1 })
  for (const key of [oldKey, randomUUID()]) {
    expect(await f.redeem(user, old.code, key)).toMatchObject({ id: old.id, remaining: 0, followUpRemaining: 0 })
  }
  await expect(f.redeem(await f.actor(), old.code, randomUUID())).rejects.toMatchObject({ statusCode: 404 })
  for (const outcome of [firstOutcome, secondOutcome]) {
    expect(await f.run(tx => settle(tx, outcome))).toMatchObject({ userCompleted: true, resultId: outcome.resultId })
  }
  expect(await f.quota(user)).toMatchObject({ id: winner.value.id, remaining: 2, followUpRemaining: 1 })

  const occupied = await f.actor('account')
  await f.authorize(occupied)
  expect(await f.run(tx => transferGrant(tx, user, occupied))).toEqual({ status: 'conflict' })
  const target = await f.actor('account')
  expect(await f.run(tx => transferGrant(tx, user, target))).toEqual({ status: 'transferred' })
  expect(await f.quota(target)).toMatchObject({ id: winner.value.id, remaining: 2, followUpRemaining: 1 })
  expect(await f.quota(user)).toMatchObject({ id: old.id, remaining: 0, followUpRemaining: 0 })
  await expect(f.redeem(user, winner.value.id === replacement.id ? replacement.code : other.code, randomUUID()))
    .rejects.toMatchObject({ statusCode: 404 })
}))


dbTest('keeps exhausted codes in place and previews transfer to an exhausted account', () => setup(async f => {
  await f.configure('1000')
  const guest = await f.actor()
  const account = await f.actor('account')
  const guestOld = await f.issue('guest-old', 1)
  const accountOld = await f.issue('account-old', 1)
  await f.redeem(guest, guestOld.code, randomUUID())
  await f.redeem(account, accountOld.code, randomUUID())
  const begin = async (owner: Actor, bucket: 'base' | 'followUp') => {
    const hold = await f.admit(owner, reading(), 1, bucket, bucket)
    const attemptId = await f.send(owner, hold.id)
    return { holdId: hold.id, attemptId }
  }
  const finish = (attempt: Awaited<ReturnType<typeof begin>>) =>
    f.run(tx => settle(tx, { ...attempt, status: 'succeeded', actual: 4n, resultId: randomUUID() }))
  await finish(await begin(guest, 'base'))
  await finish(await begin(guest, 'followUp'))
  await finish(await begin(account, 'base'))
  const accountPending = await begin(account, 'followUp')
  await f.run(tx => settle(tx, { ...accountPending, status: 'unknown' }))

  const preview = async () => (await f.run(tx => claimState(tx, guest, account, Date.now))).view
  expect(await preview()).toMatchObject({ guestGrant: null, accountGrant: { id: accountOld.id } })
  expect(await f.run(tx => transferGrant(tx, guest, account))).toEqual({ status: 'none' })
  expect(await f.quota(guest)).toMatchObject({ id: guestOld.id, remaining: 0, followUpRemaining: 0 })

  const replacement = await f.issue('guest-new', 2)
  await f.redeem(guest, replacement.code, randomUUID())
  const guestPending = await begin(guest, 'followUp')
  await f.run(tx => settle(tx, { ...guestPending, status: 'unknown' }))
  expect(await f.run(tx => transferGrant(tx, guest, account))).toEqual({ status: 'conflict' })
  await finish(accountPending)
  expect(await preview()).toMatchObject({ guestGrant: { id: replacement.id }, accountGrant: null })
  expect(await f.run(tx => transferGrant(tx, guest, account))).toEqual({ status: 'transferred' })
  expect(await f.quota(account)).toMatchObject({ id: replacement.id, remaining: 2, followUpRemaining: 1 })
  expect(await f.quota(guest)).toMatchObject({ id: guestOld.id, remaining: 0, followUpRemaining: 0 })
  expect(await f.redeem(account, accountOld.code, randomUUID())).toMatchObject({ id: accountOld.id, remaining: 0, followUpRemaining: 0 })
  await finish(guestPending)
  expect(await f.quota(account)).toMatchObject({ id: replacement.id, remaining: 2, followUpRemaining: 0 })
}))
