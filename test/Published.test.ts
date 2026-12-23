/** 核对牌面元数据、图片尺寸与版本限制，以及重定向和访问限流。 */

import { existsSync, readFileSync } from 'node:fs'
import { expect, test, vi } from 'vitest'
import { buildApi } from '../apps/api.js'
import { createCatalog } from '../contracts/catalog.js'
import { transactionOn, type Tx } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { cardIdentities } from '../deck/schema.js'
import { readReleaseWithManifestHash } from '../server/catalog/load.js'
import { createReleases } from '../server/catalog/releases.js'
import { shanghaiDay } from '../server/table/daily.js'
import { deriveChoices } from '../server/table/shuffle.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

const root = process.env.NF_LOCAL_RELEASE_ROOT ?? 'deck/releases'
const version = 'night-01'
const base = '/published/' + version
const releaseHash = process.env.NF_TEST_RELEASE_HASH
const releaseAvailable = Boolean(releaseHash && existsSync(root + '/' + version + '/manifest.json'))
const catalog = createCatalog({ deckVersion: version, imageManifestVersion: version, meaningVersion: version })
const origin = 'http://127.0.0.1:5173'

test.skipIf(!releaseAvailable)('serves reviewed public card metadata, bounded sizes and private local WebP assets', async () => {
  const release = readReleaseWithManifestHash(root, version, releaseHash!)
  const api = buildApi({ catalog, delivery: { releases: createReleases([release]) } })
  try {
    const index = await api.inject(base + '/cards.json')
    expect(index.statusCode).toBe(200)
    expect(index.json()).toHaveLength(78)
    const first = index.json()[0]
    expect(first).toEqual({
      ...release.cards[0], image: base + '/images/major.00-160.webp', detail: base + '/images/major.00-480.webp',
    })
    expect((await api.inject(base + '/cards/major.00.json')).json()).toEqual(first)
    for (const [id, width] of [['major.00', 160], ['major.00', 480], ['back', 224]] as const) {
      const response = await api.inject(base + '/images/' + id + '-' + width + '.webp')
      expect(response.statusCode).toBe(200)
      expect(response.headers['content-type']).toBe('image/webp')
      expect(response.headers['cache-control']).toBe('private, max-age=120')
      expect(response.rawPayload).toEqual(readFileSync(release.image(id, width)!.path))
    }
    for (const url of [
      base + '/images/major.00-756.webp', base + '/images/back-480.webp',
      base + '/images/major.00-0160.webp', base + '/images/missing-160.webp',
      base + '/images/%2e%2e%2fmanifest-160.webp', '/published/unknown/cards.json',
    ]) {
      const response = await api.inject(url)
      expect(response.statusCode).toBe(404)
      expect(response.headers['cache-control']).toBe('no-store')
    }
  } finally {
    await api.close()
  }
})

test('redirects with private signing policy and limits repeated requests', async () => {
  const release = {
    version,
    cards: cardIdentities.map(({ id, name }) => ({
      id, name, alt: '测试图', upright: '测试牌义', reversed: '测试逆位', cues: ['测试线索'],
    })),
    image: (id: string, width: number) => id === 'back' && width === 224
      ? { path: '/test/unused.webp', sha256: 'a'.repeat(64) }
      : undefined,
  }
  const signImage = vi.fn(async () => new URL('https://images.example/test.webp?test-signature'))
  const log = vi.fn()
  const api = buildApi({ catalog, delivery: { releases: createReleases([release]), signImage }, log })
  try {
    const response = await api.inject(base + '/images/back-224.webp')
    expect(response.statusCode).toBe(302)
    expect(response.headers.location).toBe('https://images.example/test.webp?test-signature')
    expect(response.headers['cache-control']).toBe('no-store')
    expect(signImage).toHaveBeenCalledWith({
      version, id: 'back', width: 224, sha256: release.image('back', 224)!.sha256,
      expiresInSeconds: 180, cacheControl: 'private, max-age=120',
    })
    expect(JSON.stringify(log.mock.calls)).not.toContain('test-signature')
    expect((await api.inject(base + '/images/major.00-756.webp')).statusCode).toBe(404)
    for (let i = 2; i < 300; i++) await api.inject(base + '/cards/major.00.json')
    expect((await api.inject(base + '/images/major.00-480.webp')).statusCode).toBe(429)
    expect(signImage).toHaveBeenCalledTimes(1)
  } finally {
    await api.close()
  }
})

test.skipIf(!releaseAvailable || !mysqlConfigured)('locks desktop and daily cards to the original release and restricts enlargement', async () =>
  withTestDatabase(async config => {
    await migrate(config)
    const release = readReleaseWithManifestHash(root, version, releaseHash!)
    const key = Buffer.alloc(32, 2)
    const sessions = { keyVersion: 'test', commandKey: key, keys: { test: key } }
    const transaction = <T>(work: (tx: Tx) => Promise<T>) => transactionOn(config, work)
    const delivery = { releases: createReleases([release, { ...release, version: 'night-02' }]) }
    const identity = { origin, transaction, localLoopback: true as const }
    const api = buildApi({ catalog, identity, sessions, delivery })
    const updated = buildApi({
      catalog: createCatalog({ deckVersion: 'night-02', meaningVersion: 'night-02', imageManifestVersion: 'night-02' }),
      identity, sessions, delivery,
    })
    try {
      async function login() {
        const response = await api.inject({ method: 'POST', url: '/api/v1/auth/guest', headers: { origin } })
        expect(response.statusCode).toBe(201)
        expect(response.headers['set-cookie']).toContain('Secure')
        return String(response.headers['set-cookie']).split(';')[0]!
      }
      const cookie = await login()
      const other = await login()
      const post = (url: string, payload: object) => api.inject({
        method: 'POST', url: '/api/v1' + url, payload,
        headers: { origin, cookie, 'idempotency-key': url },
      })
      const session = await post('/sessions', { spread: { id: 'three', version: '1' } })
      expect(session.statusCode).toBe(201)
      const { sessionId, selectionIds } = session.json()
      const drawn = deriveChoices(key, 'test', sessionId)
      const hidden = drawn.find(choice => choice.selectionId === selectionIds[1])!.cardId
      const reveal = await post('/sessions/' + sessionId + '/reveal', { selectionIds: selectionIds.slice(0, 3) })
      expect(reveal.statusCode).toBe(200)
      const reading = reveal.json()
      expect(reading.cards).toHaveLength(1)
      const card = reading.cards[0]
      const image = '/readings/' + reading.id + '/' + card.id + '.webp'
      const visible = await updated.inject({ url: base + image, headers: { cookie } })
      expect(visible.statusCode).toBe(200)
      expect(visible.headers['cache-control']).toBe('private, no-store')
      expect(visible.rawPayload).toEqual(readFileSync(release.image(card.id, 756)!.path))
      expect((await updated.inject({ url: '/published/night-02' + image, headers: { cookie } })).statusCode).toBe(404)
      expect((await api.inject({ url: base + image, headers: { cookie: other } })).statusCode).toBe(404)
      expect((await api.inject(base + image)).statusCode).toBe(401)
      expect((await api.inject({
        url: base + '/readings/' + reading.id + '/' + hidden + '.webp', headers: { cookie },
      })).statusCode).toBe(404)
      const daily = await post('/daily', { expectedDay: shanghaiDay(new Date()) })
      expect(daily.statusCode).toBe(200)
      const dailyReading = daily.json().reading
      expect((await api.inject({
        url: base + '/readings/' + dailyReading.id + '/' + dailyReading.cards[0].id + '.webp', headers: { cookie },
      })).statusCode).toBe(200)
    } finally {
      await api.close()
      await updated.close()
    }
  }))

test('only explicit trusted proxy addresses affect the image rate-limit client IP', async () => {
  const proxy = '10.3.0.5'
  const client = '192.0.2.4'
  const forged = '203.0.113.7'
  const untrusted = '10.3.0.6'
  const direct = buildApi({ catalog })
  const proxied = buildApi({ catalog, trustedProxyAddresses: [proxy] })
  for (const api of [direct, proxied]) api.get('/test/client-ip', request => request.ip)
  try {
    const requestFrom = (api: typeof direct, remoteAddress: string) => api.inject({
      url: '/test/client-ip',
      remoteAddress,
      headers: { 'x-forwarded-for': forged + ', ' + client },
    })
    expect((await requestFrom(direct, proxy)).body).toBe(proxy)
    expect((await requestFrom(proxied, untrusted)).body).toBe(untrusted)
    expect((await requestFrom(proxied, proxy)).body).toBe(client)
    expect(() => buildApi({ catalog, trustedProxyAddresses: ['0.0.0.0/0'] })).toThrow(TypeError)
    expect(() => buildApi({ catalog, trustedProxyAddresses: true as unknown as string[] })).toThrow(TypeError)
  } finally {
    await direct.close()
    await proxied.close()
  }
})
