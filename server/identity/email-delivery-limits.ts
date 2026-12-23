/**
 * 邮件验证码发送限额。
 *
 * 用单行锁串行化额度检查和预占。按上海日统计站点与邮箱用量，按滑动时间窗口统计来源。
 */

import { isIP } from 'node:net'
import type { RowDataPacket } from 'mysql2/promise'
import { commandDigest, type Tx } from '../../db/client.js'
import { shanghaiDay } from '../table/daily.js'
import { IdentityError } from './guard.js'

const sourceWindow = 10 * 60_000

interface Attempt extends RowDataPacket {
  issued_at: number
  destination_digest: Buffer
  source_digest: Buffer
}

function shanghaiMidnight(at: number) {
  return Date.parse(shanghaiDay(new Date(at)) + 'T00:00:00+08:00')
}

async function lockDeliveryGate(tx: Tx) {
  const [[gate]] = await tx.execute<RowDataPacket[]>(
    'SELECT id FROM identity_email_delivery_gate WHERE id = 1 FOR UPDATE')
  if (!gate) throw new Error('Missing email delivery gate')
}

async function prune(tx: Tx, before: number) {
  await tx.execute('DELETE FROM identity_email_delivery_attempts WHERE issued_at < ?', [before])
}

export async function cleanupEmailDeliveryAttempts(tx: Tx, at: number) {
  await lockDeliveryGate(tx)
  await prune(tx, Math.min(shanghaiMidnight(at), at - sourceWindow + 1))
}

function canonicalSource(ip: string | undefined) {
  const address = ip?.split('%', 1)[0] ?? ''
  const version = isIP(address)
  if (version === 4) return address
  if (version !== 6) return 'unknown'
  const normalized = new URL('http://[' + address + ']').hostname.slice(1, -1)
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(normalized)
  if (!mapped) return normalized
  return mapped.slice(1).flatMap(part => {
    const half = Number.parseInt(part, 16)
    return [half >> 8, half & 255]
  }).join('.')
}

export async function reserveEmailDelivery(
  tx: Tx, key: Buffer, destination: string, ip: string | undefined, now: () => number,
): Promise<number> {
  await lockDeliveryGate(tx)
  const issuedAt = now()
  const midnight = shanghaiMidnight(issuedAt)
  const sourceSince = issuedAt - sourceWindow + 1
  const cutoff = Math.min(midnight, sourceSince)
  await prune(tx, cutoff)
  const source = commandDigest(key, { scope: 'email-delivery-source', ip: canonicalSource(ip) })
  const recipient = commandDigest(key, { scope: 'email-delivery-destination', destination })
  const [attempts] = await tx.execute<Attempt[]>(`
    SELECT issued_at, destination_digest, source_digest
    FROM identity_email_delivery_attempts WHERE issued_at >= ? FOR UPDATE
  `, [cutoff])
  let site = 0
  let mailbox = 0
  let origin = 0
  for (const attempt of attempts) {
    if (attempt.issued_at >= midnight) {
      site++
      if (attempt.destination_digest.equals(recipient)) mailbox++
    }
    if (attempt.issued_at >= sourceSince && attempt.source_digest.equals(source)) origin++
  }
  if (site >= 180 || mailbox >= 10 || origin >= 5) throw new IdentityError(429)
  await tx.execute(`
    INSERT INTO identity_email_delivery_attempts (issued_at, destination_digest, source_digest)
    VALUES (?, ?, ?)
  `, [issuedAt, recipient, source])
  return issuedAt
}
