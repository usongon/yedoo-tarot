/**
 * 生产 Fastify API 入口。
 *
 * 校验生产环境、打开并验证 MySQL、加载发布文件、装配服务；只监听回环地址，依赖同机反代终止 HTTPS。
 * 入口通过 `pnpm api:start` 启动。
 */

import { openProductionDatabase } from '../db/production.js'
import { buildApi } from './api.js'
import { modelAvailable, productionModel, providerDeadlineMs } from './production-ai.js'
import { runtimeSecrets, productionChallenges, productionDelivery, productionLegacyOrigin, productionOrigin, productionPort, productionRelease } from './production-config.js'

async function start() {
  if (process.env.NODE_ENV !== 'production') throw new Error('Expected production environment')
  const origin = productionOrigin()
  const legacyOrigin = productionLegacyOrigin()
  const origins = new Map([origin, ...(legacyOrigin ? [legacyOrigin] : [])].map(value => [new URL(value).host, value]))
  const port = productionPort()
  const { catalog, releases } = productionRelease()
  const delivery = productionDelivery(releases)
  const { sessions, grantCodeKey, challengeKey } = runtimeSecrets()
  const model = productionModel()
  const challenges = productionChallenges(challengeKey)
  const database = await openProductionDatabase()
  let stop!: () => void
  const stopping = new Promise<void>(resolve => { stop = resolve })
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    await database.verifySchema()
    const api = buildApi({
      catalog, sessions, grantCodeKey, delivery, trustedProxyAddresses: ['127.0.0.1'],
      identity: { origin, ...(legacyOrigin && { legacyOrigin }), challenges, transaction: database.transaction },
      shortSettlementWaitMs: providerDeadlineMs + 2_000,
      admitInterpretation: async tx => model ? modelAvailable(tx, model) : false,
      interpretationAvailable: async () => model ? database.transaction(tx => modelAvailable(tx, model)) : false,
    })
    api.addHook('onRequest', async (request, reply) => {
      const expected = origins.get(request.host)
      if (request.routeOptions.url !== '/healthz' &&
          (request.protocol !== 'https' || !expected ||
          (legacyOrigin && request.headers.host !== request.host) ||
          (request.headers.origin !== undefined && request.headers.origin !== expected))) {
        return reply.header('Cache-Control', 'no-store').code(403)
          .send({ code: 'forbidden', message: '请求来源无效' })
      }
    })
    api.get('/healthz', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store')
      try {
        await database.verifySchema()
        return { status: 'ready' }
      } catch {
        return reply.code(503).send({ status: 'unavailable' })
      }
    })
    try {
      await api.listen({ host: '127.0.0.1', port })
      console.log('Night Ferry API is ready')
      await stopping
    } finally {
      api.server.closeAllConnections()
      await api.close()
    }
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    await database.close()
  }
}

try { await start() } catch {
  console.error('Night Ferry API could not run. Verify environment, approved release, database schema and loopback port.')
  process.exitCode = 1
}
