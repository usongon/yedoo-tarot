/**
 * 已发布目录与牌图路由。
 *
 * 负责公开的 cards JSON、小图、可选 OSS 302、大图鉴权与图片限流；不是 `/api/v1` 下的 JSON API。
 */

import { readFile } from 'node:fs/promises'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { IdentityError } from '../identity/guard.js'
import { lockRequestActor, requireActor, type IdentityDeps } from '../identity/session.js'
import { canViewLargeCard } from './access.js'
import { sha256 } from './load.js'
import { createReleases } from './releases.js'

export interface PublishedDelivery {
  readonly releases: ReturnType<typeof createReleases>
  // The adapter signs one allowlisted object and applies private cache headers to the object response.
  readonly signImage?: (asset: {
    version: string; id: string; width: number; sha256: string; expiresInSeconds: number; cacheControl: string
  }) => Promise<URL>
}

function rateLimit(maxKeys = 10_000) {
  const counts = new Map<string, number>()
  let reset = 0
  return (key: string, limit: number) => {
    const now = Date.now()
    if (now >= reset) {
      reset = now + 60_000
      counts.clear()
    }
    const previous = counts.get(key)
    if ((previous === undefined && counts.size >= maxKeys) || (previous ?? 0) >= limit) {
      throw new IdentityError(429)
    }
    counts.set(key, (previous ?? 0) + 1)
  }
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const assetPath = (version: string, id: string, width: number) => '/published/' + version + '/images/' + id + '-' + width + '.webp'

export function installPublished(
  api: FastifyInstance, delivery: PublishedDelivery, identity: IdentityDeps | undefined, now = Date.now,
) {
  const limitPublic = rateLimit()
  const limitLargeIp = rateLimit()
  const limitLargeActor = rateLimit()
  type PublicParams = { version: string; id: string; file: string }
  type LargeParams = { version: string; readingId: string; id: string }
  const requireRelease = (version: string) => {
    const release = delivery.releases.get(version)
    if (!release) throw new IdentityError(404)
    return release
  }
  const publicRequest = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store')
    limitPublic(request.ip, 300)
  }

  async function sendImage(
    reply: FastifyReply, version: string, id: string, width: number,
  ) {
    const release = requireRelease(version)
    if (id !== 'back' && !release.cards.some(card => card.id === id)) throw new IdentityError(404)
    const image = release.image(id, width)
    if (!image) throw new IdentityError(404)
    const cacheControl = width === 756 ? 'private, no-store' : 'private, max-age=120'
    reply.header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer')
    if (delivery.signImage) {
      const url = await delivery.signImage({ version, id, width, sha256: image.sha256, expiresInSeconds: 180, cacheControl })
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Invalid image redirect')
      return reply.redirect(url.href)
    }
    const bytes = await readFile(image.path)
    if (sha256(bytes) !== image.sha256) throw new Error('Published image failed integrity verification')
    return reply.header('Cache-Control', cacheControl).type('image/webp').send(bytes)
  }

  api.get<{ Params: PublicParams }>('/published/:version/cards.json', { onRequest: publicRequest }, (request, reply) => {
    const { version } = request.params
    const release = requireRelease(version)
    return reply.header('Cache-Control', 'private, max-age=120').send(release.cards.map(card => ({
      ...card, image: assetPath(version, card.id, 160), detail: assetPath(version, card.id, 480),
    })))
  })
  api.get<{ Params: PublicParams }>('/published/:version/cards/:id.json', { onRequest: publicRequest }, (request, reply) => {
    const { version, id } = request.params
    const card = requireRelease(version).cards.find(card => card.id === id)
    if (!card) throw new IdentityError(404)
    return reply.header('Cache-Control', 'private, max-age=120').send({
      ...card, image: assetPath(version, id, 160), detail: assetPath(version, id, 480),
    })
  })
  api.get<{ Params: PublicParams }>('/published/:version/images/:file.webp', { onRequest: publicRequest }, (request, reply) => {
    const { version, file } = request.params
    const separator = file.lastIndexOf('-')
    const id = file.slice(0, separator)
    const width = file.slice(separator + 1)
    if (id === 'back' ? width !== '224' : width !== '160' && width !== '480') throw new IdentityError(404)
    return sendImage(reply, version, id, Number(width))
  })
  api.get<{ Params: LargeParams }>('/published/:version/readings/:readingId/:id.webp', async (request, reply) => {
    if (!identity) throw new IdentityError(404)
    const { version, readingId, id } = request.params
    if (!uuid.test(readingId) || !requireRelease(version).cards.some(card => card.id === id)) throw new IdentityError(404)
    const actor = requireActor(request)
    limitLargeActor(actor.id, 40)
    const authorized = await identity.transaction(async tx =>
      canViewLargeCard(tx, await lockRequestActor(tx, request), readingId, version, id, now))
    if (!authorized) throw new IdentityError(404)
    return sendImage(reply, version, id, 756)
  })

  // This root hook is registered before identity, so abuse is limited before cookie lookups.
  api.addHook('onRequest', async (request, reply) => {
    if (!request.routeOptions.url?.startsWith('/published/')) return
    reply.header('Cache-Control', 'no-store')
    if (request.routeOptions.url.includes('/readings/')) limitLargeIp(request.ip, 150)
  })
}
