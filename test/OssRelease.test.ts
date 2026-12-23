/** 验证 OSS 对象路径、临时凭据、V4 签名和受限重定向。 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { buildApi } from '../apps/api.js'
import { createCatalog } from '../contracts/catalog.js'
import { cardIdentities } from '../deck/schema.js'
import { backWidths, faceWidths, imageName, readReleaseWithManifestHash, sha256, type ReleaseManifest } from '../server/catalog/load.js'
import { createOssImageSigner, ossImageKey } from '../server/catalog/oss.js'
import { createReleases } from '../server/catalog/releases.js'

const version = 'night-test'
const config = { bucket: 'synthetic-bucket', cname: 'assets.example.test' }
const credentials = async () => ({
  accessKeyId: 'synthetic-key',
  accessKeySecret: 'oss-sk',
  stsToken: 'oss-st',
  expiresAt: Date.now() + 300_000,
})
const image = {
  version, id: 'major.00', width: 756, sha256: 'a'.repeat(64),
  expiresInSeconds: 180, cacheControl: 'private, no-store',
}

test('signs an exact private object with V4 over HTTPS and fetches fresh temporary credentials', async () => {
  const provider = vi.fn(credentials)
  const sign = createOssImageSigner(config, provider)
  const url = await sign(image)
  expect(url.origin).toBe('https://assets.example.test')
  expect(url.pathname).toBe('/night-ferry/published/night-test/' + image.sha256 + '.webp')
  expect(url.searchParams.get('response-cache-control')).toBe('private, no-store')
  expect(url.searchParams.get('x-oss-expires')).toBe('180')
  expect(url.searchParams.get('x-oss-signature-version')).toBe('OSS4-HMAC-SHA256')
  expect(url.searchParams.get('x-oss-security-token')).toBe('oss-st')
  expect(url.searchParams.get('x-oss-credential')).toContain('/cn-hangzhou/oss/')
  provider.mockResolvedValueOnce({ ...await credentials(), stsToken: 'oss-st2', expiresAt: Date.now() + 60_000 })
  const next = await sign(image)
  expect(next.searchParams.get('x-oss-security-token')).toBe('oss-st2')
  expect(Number(next.searchParams.get('x-oss-expires'))).toBeGreaterThan(0)
  expect(Number(next.searchParams.get('x-oss-expires'))).toBeLessThanOrEqual(60)
  expect(provider).toHaveBeenCalledTimes(2)
})

test('rejects malformed endpoints and out-of-policy requests before fetching credentials', async () => {
  const provider = vi.fn(credentials)
  for (const cname of ['http://assets.example.test', 'assets.example.test/path', 'assets.example.test:444',
    'assets.example.test@other.example.test', '127.0.0.1']) {
    expect(() => createOssImageSigner({ ...config, cname }, provider)).toThrow('Invalid OSS delivery configuration')
  }
  const sign = createOssImageSigner(config, provider)
  for (const patch of [{ version: '../other' }, { sha256: '../other' }, { expiresInSeconds: 181 }, { cacheControl: 'public' }]) {
    await expect(sign({ ...image, ...patch })).rejects.toThrow()
  }
  expect(provider).not.toHaveBeenCalled()
  provider.mockRejectedValueOnce(new Error('synthetic credential provider details'))
  await expect(sign(image)).rejects.toThrow('OSS image signing failed')
})

test('redirects verified files to the expected private object', async () => {
  const root = mkdtempSync(join(tmpdir(), 'night-ferry-oss-'))
  const directory = join(root, version)
  const path = '/published/' + version + '/images/back-224.webp'
  try {
    mkdirSync(directory)
    const manifest: ReleaseManifest = {
      version, images: {},
      cards: cardIdentities.map(card => ({
        ...card, alt: 'Synthetic art', upright: 'Synthetic upright', reversed: 'Synthetic reversed', cues: ['Synthetic cue'],
      })),
    }
    const variants = [
      ...cardIdentities.flatMap(({ id }) => faceWidths.map(width => imageName(id, width))),
      ...backWidths.map(width => imageName('back', width)),
    ]
    for (const name of variants) {
      const bytes = Buffer.from(name)
      manifest.images[name] = sha256(bytes)
      writeFileSync(join(directory, name), bytes)
    }
    const manifestBytes = Buffer.from(JSON.stringify(manifest))
    const manifestHash = sha256(manifestBytes)
    writeFileSync(join(directory, 'manifest.json'), manifestBytes)

    const catalog = createCatalog({ deckVersion: version, imageManifestVersion: version, meaningVersion: version })
    const provider = vi.fn(credentials)
    const releases = createReleases([readReleaseWithManifestHash(root, version, manifestHash)])
    const api = buildApi({ catalog, delivery: {
      releases, signImage: createOssImageSigner(config, provider),
    } })
    try {
      const response = await api.inject(path)
      expect(response.statusCode).toBe(302)
      expect(response.headers['cache-control']).toBe('no-store')
      const url = new URL(String(response.headers.location))
      expect(url.pathname).toBe('/' + ossImageKey(version, manifest.images['back-224.webp']!))
      expect(url.searchParams.get('response-cache-control')).toBe('private, max-age=120')
      provider.mockRejectedValueOnce(new Error('synthetic outage'))
      const failed = await api.inject(path)
      expect(failed.statusCode).toBe(500)
      expect(failed.headers.location).toBeUndefined()
      expect(failed.body).not.toContain('synthetic outage')
    } finally {
      await api.close()
    }
    const localApi = buildApi({ catalog, delivery: { releases } })
    try {
      expect((await localApi.inject(path)).body).toBe('back-224.webp')
      expect((await localApi.inject({ method: 'HEAD', url: path })).body).toBe('')
      writeFileSync(join(directory, 'back-224.webp'), 'wrong artwork bytes')
      const response = await localApi.inject(path)
      expect(response.statusCode).toBe(500)
      expect(response.headers['cache-control']).toBe('no-store')
      expect(response.body).not.toContain('wrong artwork bytes')
    } finally {
      await localApi.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
