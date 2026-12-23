/**
 * 本地预览入口。
 *
 * 创建 `nf_test_*` 测试库、执行迁移、加载本地 release，并在 `127.0.0.1:3000` 启动单进程 API。
 * 生产进程请使用 `apps/production.ts` 与 `apps/production-worker.ts`。
 */

import { resolve } from 'node:path'
import { createCatalog } from '../contracts/catalog.js'
import { transactionOn } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { loadApprovedReleases } from '../server/catalog/load.js'
import { createReleases } from '../server/catalog/releases.js'
import { withTestDatabase } from '../test/mysql.js'
import { createLocalApi } from './local-ai.js'

async function startLocal() {
  if (process.env.NODE_ENV === 'production') throw new Error('Local preview is disabled in production')
  const webOrigin = process.env.NF_LOCAL_WEB_ORIGIN ?? 'http://127.0.0.1:5173'
  const url = new URL(webOrigin)
  if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:' || url.origin !== webOrigin) {
    throw new Error('Expected a loopback web origin')
  }
  let stop!: () => void
  const stopping = new Promise<void>(resolve => { stop = resolve })
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    const root = resolve(process.env.NF_LOCAL_RELEASE_ROOT ?? 'deck/releases')
    const version = process.env.NF_LOCAL_RELEASE_VERSION ?? process.env.NF_RELEASE_VERSION
    const releases = createReleases(loadApprovedReleases(root, process.env.NF_RELEASE_MANIFEST_HASHES))
    if (!version || !releases.get(version)) throw new Error('Expected an approved local deck version')
    await withTestDatabase(async database => {
      await migrate(database)
      const runtime = createLocalApi({
        catalog: createCatalog({ deckVersion: version, meaningVersion: version, imageManifestVersion: version }),
        releases, transaction: work => transactionOn(database, work), origin: webOrigin,
      })
      try {
        const address = await runtime.api.listen({ host: '127.0.0.1', port: 3000 })
        console.log('Night Ferry local API ready at ' + address)
        await stopping
      } finally {
        await runtime.stop()
      }
    })
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}

try {
  await startLocal()
} catch {
  console.error(
    'Night Ferry local API could not start. Check the release directory, loopback origin, port 3000 and local MySQL settings.')
  process.exitCode = 1
}
