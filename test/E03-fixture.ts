/** 用传入的测试库构造任务队列，并模拟 Worker 在不同步骤中断。 */

import type { RowDataPacket } from 'mysql2/promise'
import { localDatabase, transactionOn, type LocalDatabase, type Tx } from '../db/client.js'
import { createJobQueue, type JobResources } from '../server/jobs/queue.js'
import { runWorkerOnce, type JobProvider } from '../apps/worker.js'
import type { AllowedContext } from '../server/privacy/memory.js'

const result = { text: 'fixture', generatedAt: '2026-12-17', modelVersion: 'fixture', promptVersion: 'fixture' }
type Context = { allowed: AllowedContext }

export function fixtureQueue(config: LocalDatabase, dieAt?: string) {
  const run = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(config, work)
  const resources: JobResources<Context> = {
    inspect: async (_tx, _actor, input) => {
      if (!('readingId' in input)) throw new Error('Expected a reading')
      return {
        resource: { kind: 'reading', id: input.readingId }, turnKey: input.turn, remainingCalls: 1,
        context: { allowed: { quotes: [], memories: [] } }
      }
    },
    validateOutput: async () => { },
    materialize: async (tx, _actor, _input, _completed, id) => {
      await tx.execute('INSERT INTO fixture_results VALUES (?)', [id])
      if (dieAt === 'completion') process.kill(process.pid, 'SIGKILL')
      return { resultId: id, durable: true }
    },
  }
  const queue = createJobQueue(run, Buffer.alloc(32, 1), resources)
  const provider: JobProvider<Context> = {
    send: async (attemptId, _context, publish) => {
      await run(tx => tx.execute('INSERT INTO fixture_provider VALUES (?)', [attemptId]))
      await publish({ text: 'section' })
      if (dieAt === 'sent') process.kill(process.pid, 'SIGKILL')
      return { status: 'succeeded', actual: 2n, result }
    },
    lookup: async attemptId => {
      const [rows] = await run(tx => tx.execute<RowDataPacket[]>('SELECT 1 FROM fixture_provider WHERE id = ?', [attemptId]))
      return rows.length ? { status: 'succeeded', actual: 2n, result } : { status: 'unknown' }
    },
  }
  return { queue, provider, run }
}

if (process.env.NF_E03_CHILD) {
  const boundary = process.env.NF_E03_CHILD
  const { queue, provider } = fixtureQueue(localDatabase('NF_TEST_MYSQL'), boundary)
  if (boundary === 'unclaimed') process.kill(process.pid, 'SIGKILL')
  if (boundary === 'claimed' || boundary === 'guard') {
    const lease = await queue.worker.claim('fixture')
    if (!lease) throw new Error('Expected queued work')
    if (boundary === 'guard') await queue.worker.prepare(lease)
    process.kill(process.pid, 'SIGKILL')
  }
  await runWorkerOnce('fixture', queue.worker, provider)
}
