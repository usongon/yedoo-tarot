/** 验证邮箱归一化、按来源和日期限流，以及失败投递也计入尝试次数。 */

import { expect, test } from 'vitest'
import type { RowDataPacket } from 'mysql2/promise'
import { buildApi } from '../apps/api.js'
import { createCatalog } from '../contracts/catalog.js'
import { transactionOn, type LocalDatabase } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { cleanupEmailDeliveryAttempts } from '../server/identity/email-delivery-limits.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

const mysqlTest = test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')
const midnight = Date.parse('2026-12-21T00:00:00+08:00')
const minute = 60_000

function fixture(config: LocalDatabase, now: () => number, trustedProxyAddresses: string[] = []) {
  const origin = 'https://night-ferry.example'
  let emails = 0
  let messages = 0
  const api = buildApi({
    trustedProxyAddresses,
    catalog: createCatalog({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }),
    identity: {
      origin,
      transaction: work => transactionOn(config, work),
      challenges: {
        key: Buffer.alloc(32, 4), environment: 'test', now,
        email: {
          async send({ destination }) {
            emails++
            if (destination === 'failure@example.invalid') throw Error()
          },
        },
        sms: { async send() { messages++ } },
      },
    },
  })
  const issue = (destination: string, remoteAddress: string, forwarded?: string, channel = 'email') => api.inject({
    method: 'POST', url: '/api/v1/auth/challenges', remoteAddress,
    headers: { origin, ...(forwarded && { 'x-forwarded-for': forwarded }) },
    payload: { channel, destination, purpose: 'login' },
  })
  return { issue, close: () => api.close(), emails: () => emails, messages: () => messages }
}

mysqlTest('isolates forwarded sources, rejects untrusted IP spoofing and counts failed deliveries', () =>
  withTestDatabase(async config => {
    await migrate(config)
    let now = midnight - 5 * minute
    const proxy = '192.0.2.1'
    const app = fixture(config, () => now, [proxy])
    const source = '198.51.100.1'
    try {
      expect((await app.issue('failure@example.invalid', source)).statusCode).toBe(503)
      const concurrent = await Promise.all(Array.from({ length: 7 }, (_, i) =>
        app.issue(`recipient-${i}@example.invalid`, source, `198.51.100.${10 + i}`)))
      expect(concurrent.map(result => result.statusCode).sort()).toEqual([201, 201, 201, 201, 429, 429, 429])
      expect(app.emails()).toBe(5)
      expect((await app.issue('mapped@example.invalid', '::ffff:198.51.100.1')).statusCode).toBe(429)
      expect((await app.issue('trusted@example.invalid', proxy, '203.0.113.4')).statusCode).toBe(201)
      expect((await app.issue('+8610000000001', source, undefined, 'sms')).statusCode).toBe(201)
      expect(app.messages()).toBe(1)

      now = midnight + 5 * minute - 1
      expect((await app.issue('early@example.invalid', source)).statusCode).toBe(429)
      now++
      expect((await app.issue('exact@example.invalid', source)).statusCode).toBe(201)
      await transactionOn(config, tx => cleanupEmailDeliveryAttempts(tx, now))
      const [active] = await transactionOn(config, tx => tx.execute<RowDataPacket[]>(`
        SELECT LENGTH(destination_digest) AS mailbox_bytes, LENGTH(source_digest) AS source_bytes
        FROM identity_email_delivery_attempts
      `))
      expect(active).toEqual([{ mailbox_bytes: 32, source_bytes: 32 }])
    } finally {
      await app.close()
    }
  }))

mysqlTest('enforces normalized mailbox daily counts and existing resend cooldown', () =>
  withTestDatabase(async config => {
    await migrate(config)
    let now = midnight - 30 * minute
    const app = fixture(config, () => now)
    try {
      const mailbox = 'mailbox@example.invalid'
      expect((await app.issue(mailbox, '192.0.2.1')).statusCode).toBe(201)
      expect((await app.issue(mailbox.toUpperCase(), '192.0.2.2')).statusCode).toBe(429)
      for (let attempt = 2; attempt <= 10; attempt++) {
        now += minute
        expect((await app.issue(mailbox, `192.0.2.${attempt}`)).statusCode).toBe(201)
      }
      now += minute
      expect((await app.issue(mailbox.toUpperCase(), '192.0.2.11')).statusCode).toBe(429)
      expect(app.emails()).toBe(10)
      now = midnight
      expect((await app.issue(mailbox, '192.0.2.11')).statusCode).toBe(201)
    } finally {
      await app.close()
    }
  }))

mysqlTest('reserves the final site-wide attempt once across API instances and resets at Shanghai midnight', () =>
  withTestDatabase(async config => {
    await migrate(config)
    expect(await migrate(config)).toBe(0)
    let now = midnight - minute
    const app = fixture(config, () => now)
    const otherApp = fixture(config, () => now)
    try {
      const bytes = Buffer.alloc(32)
      const prefill = Array.from({ length: 179 }, () => [now, bytes, bytes])
      await transactionOn(config, tx => tx.query(
        'INSERT INTO identity_email_delivery_attempts (issued_at, destination_digest, source_digest) VALUES ?', [prefill]))
      const batch = await Promise.all([
        app.issue('last-a@example.invalid', '192.0.2.7'),
        otherApp.issue('last-b@example.invalid', '192.0.2.8'),
        app.issue('last-c@example.invalid', '192.0.2.9'),
      ])
      expect(batch.map(result => result.statusCode).sort()).toEqual([201, 429, 429])
      expect(app.emails() + otherApp.emails()).toBe(1)
      now = midnight
      expect((await otherApp.issue('new-day@example.invalid', '192.0.2.10')).statusCode).toBe(201)
    } finally {
      await app.close()
      await otherApp.close()
    }
  }))
