/**
 * 本地抽牌预览服务。
 *
 * 为本次运行生成临时会话密钥，禁用解读与兑换。停止时等待已开始的事务结束。
 */

import { randomBytes } from 'node:crypto'
import type { Catalog } from '../contracts/catalog.js'
import type { createReleases } from '../server/catalog/releases.js'
import type { IdentityDeps } from '../server/identity/session.js'
import { buildApi } from './api.js'

interface LocalOptions {
  catalog: Catalog
  releases: ReturnType<typeof createReleases>
  transaction: IdentityDeps['transaction']
  origin: string
}

export function createLocalApi(options: LocalOptions) {
  const { catalog, releases, origin } = options
  const inFlight = new Set<Promise<unknown>>()
  const transaction: IdentityDeps['transaction'] = async work => {
    const pending = options.transaction(work)
    inFlight.add(pending)
    try { return await pending } finally { inFlight.delete(pending) }
  }
  const sessions = { keyVersion: 'local', commandKey: randomBytes(32), keys: { local: randomBytes(32) } }
  const api = buildApi({
    catalog, sessions, identity: { origin, localLoopback: true, transaction },
    delivery: { releases },
    admitInterpretation: async () => false,
  })
  let stopped: Promise<void> | undefined
  return {
    api,
    stop() {
      return stopped ??= (async () => {
        api.server.closeAllConnections()
        await api.close()
        await Promise.allSettled(inFlight)
      })()
    },
  }
}
