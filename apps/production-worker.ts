/**
 * 生产 Worker 进程入口。
 *
 * 无 HTTP 监听；持续领取解读任务、维护 runtime_workers 心跳，并定期清理过期临时数据。
 * 未配置模型时退化为只做清理的 Worker。
 */

import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { openProductionDatabase } from '../db/production.js'
import { cleanTemporary } from '../server/history/cleanup.js'
import { productionModel, productionProvider } from './production-ai.js'
import { runtimeSecrets, productionRelease } from './production-config.js'
import { createInterpretationWorker } from './worker.js'

async function start() {
  if (process.env.NODE_ENV !== 'production') throw new Error('Expected production environment')
  const { catalog, releases } = productionRelease()
  const { sessions } = runtimeSecrets()
  const model = productionModel()
  const database = await openProductionDatabase()
  const { transaction } = database
  const stopping = new AbortController()
  const stop = () => stopping.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const workerId = randomUUID()
  let pulse: Promise<void> | undefined
  let pulseFailed = false
  try {
    await database.verifySchema()
    const worker = model && createInterpretationWorker({ transaction, catalog, sessions, readingContent: releases.resolveContent },
      productionProvider(model, transaction, releases, stopping.signal))
    if (model) {
      pulse = (async () => {
        try {
          while (!stopping.signal.aborted) {
            await transaction(async tx => {
              await tx.execute(`INSERT INTO runtime_workers (id, configuration, expires_at)
                VALUES (?, ?, UTC_TIMESTAMP(6) + INTERVAL 15 SECOND)
                ON DUPLICATE KEY UPDATE expires_at = UTC_TIMESTAMP(6) + INTERVAL 15 SECOND`,
              [workerId, model.configuration])
            })
            await delay(5_000, undefined, { signal: stopping.signal })
          }
        } catch (error) {
          if (stopping.signal.aborted && error instanceof Error && error.name === 'AbortError') return
          pulseFailed = true
          stop()
        }
      })()
    }
    console.log(worker ? 'Night Ferry interpretation worker is ready' : 'Night Ferry cleanup worker is ready')
    let cleanAfter = 0
    while (!stopping.signal.aborted) {
      if (Date.now() >= cleanAfter) {
        await cleanTemporary(new Date(), transaction)
        await transaction(async tx => {
          await tx.execute('DELETE FROM runtime_workers WHERE expires_at <= UTC_TIMESTAMP(6)')
        })
        cleanAfter = Date.now() + 60_000
      }
      if (!worker || !await worker.runOnce(workerId)) {
        await delay(worker ? 500 : 5_000, undefined, { signal: stopping.signal }).catch(error => {
          if (!(error instanceof Error) || error.name !== 'AbortError') throw error
        })
      }
    }
    if (pulseFailed) throw new Error('Worker heartbeat failed')
  } finally {
    stop()
    await pulse
    if (model) await transaction(tx => tx.execute('DELETE FROM runtime_workers WHERE id = ?', [workerId])).catch(() => undefined)
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    await database.close()
  }
}

try { await start() } catch {
  console.error('Night Ferry worker could not run. Verify environment, approved release and database.')
  process.exitCode = 1
}
