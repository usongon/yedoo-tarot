/**
 * 解读事件追加与游标读取。
 *
 * 事件按 (job, attempt, sequence) 递增追加；`followEvents` 在事件流为空时等待 300ms，供 SSE 长连接重放/续读。
 */

import { setTimeout as delay } from 'node:timers/promises'
import type { RowDataPacket } from 'mysql2/promise'
import type { JobEvent } from '../../contracts/models.js'
import type { Tx } from '../../db/client.js'

export function parseEventCursor(cursor?: string) {
  if (cursor === undefined) return { attempt: 0, sequence: 0 }
  const match = /^([1-9][0-9]*):([1-9][0-9]*)$/.exec(cursor)
  if (!match || match[0] !== cursor) throw new Error('invalid event cursor')
  const attempt = Number(match[1])
  const sequence = Number(match[2])
  if (!Number.isSafeInteger(attempt) || !Number.isSafeInteger(sequence)) {
    throw new Error('invalid event cursor')
  }
  return { attempt, sequence }
}

type EventBody = JobEvent extends infer E ? E extends JobEvent ? Omit<E, 'attempt' | 'sequence'> : never : never

// Caller owns the job row lock.
/**
 * 在任务行锁内追加事件：先自增 `sequence_number`，再读取 attempt/sequence 写入事件行。
 * 返回带有 attempt 和 sequence 的事件，供客户端断线后续读。
 */
export async function appendEvent(tx: Tx, jobId: string, body: EventBody) {
  await tx.execute('UPDATE interpretation_jobs SET sequence_number = sequence_number + 1 WHERE id = ?', [jobId])
  const [[job]] = await tx.execute<RowDataPacket[]>(
    'SELECT attempt, sequence_number FROM interpretation_jobs WHERE id = ?', [jobId])
  if (!job) throw new Error('Missing job')
  const event = { ...body, attempt: job.attempt, sequence: job.sequence_number }
  await tx.execute('INSERT INTO interpretation_events VALUES (?, ?, ?, ?)',
    [jobId, job.attempt, job.sequence_number, JSON.stringify(event)])
  return event
}

export interface EventPage { event?: JobEvent | undefined; done: boolean }

/**
 * 从首个事件页开始持续读取后续事件，直到 stream 结束或 signal 中止。
 *
 * 当前页为空且尚未结束时等待 300ms，有事件时立即按新游标读取下一页。
 */
export async function* followEvents(
  first: EventPage, read: (cursor?: string) => Promise<EventPage>, cursor?: string, signal?: AbortSignal,
): AsyncGenerator<JobEvent> {
  let page = first
  while (!signal?.aborted) {
    if (page.event) {
      cursor = page.event.attempt + ':' + page.event.sequence
      yield page.event
    }
    if (page.done) return
    if (!page.event) {
      try { await delay(300, undefined, { signal }) } catch (error) {
        if (signal?.aborted) return
        throw error
      }
    }
    if (!signal?.aborted) page = await read(cursor)
  }
}
