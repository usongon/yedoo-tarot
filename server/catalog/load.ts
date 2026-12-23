/**
 * 发布目录与牌图文件加载。
 *
 * 核对预期的清单哈希、牌面元数据、文件数量及各张图片的 SHA-256。
 */

import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cardIdentities } from '../../deck/schema.js'

export const faceWidths = [160, 480, 756] as const
export const backWidths = [160, 224, 480, 756] as const

export interface ReleaseCard {
  id: string
  name: string
  alt: string
  upright: string
  reversed: string
  cues: string[]
}

export interface Release {
  version: string
  cards: ReleaseCard[]
  image: (id: string, width: number) => { path: string; sha256: string } | undefined
}

export interface ReleaseManifest {
  version: string
  cards: ReleaseCard[]
  images: Record<string, string>
}

export function releaseDirectory(root: string, version: string): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(version)) throw new Error('Invalid deck version')
  return resolve(root, version)
}

export const imageName = (id: string, width: number) => `${id}-${width}.webp`
export const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')
export const hasText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

export function readRegularFile(path: string): Buffer {
  if (!lstatSync(path).isFile()) throw new Error(`Expected regular file: ${path}`)
  return readFileSync(path)
}

const expectedImages = [
  ...cardIdentities.flatMap(({ id }) => faceWidths.map(width => imageName(id, width))),
  ...backWidths.map(width => imageName('back', width)),
]

/** 从 NF_RELEASE_MANIFEST_HASHES 读取版本与可信清单哈希的映射，逐个加载牌组。 */
export function loadApprovedReleases(root: string, hashes: string | undefined): Release[] {
  const configured: unknown = JSON.parse(hashes ?? 'null')
  if (!configured || typeof configured !== 'object' || Array.isArray(configured) || !Object.keys(configured).length) {
    throw new Error('Expected NF_RELEASE_MANIFEST_HASHES to map deck versions to trusted manifest hashes')
  }

  return Object.entries(configured).map(([version, hash]) => readReleaseWithManifestHash(root, version, hash))
}

// The build and runtime obtain the expected manifest hash independently of the release directory.
/**
 * 按外部提供的预期 manifest 哈希读取并完整校验一个 release。
 *
 * 检查清单中的牌序、名称和文案，逐张比对图片哈希并拒绝重复图片。
 * 目录中的文件数必须与预期图片数加一份清单相符。
 */
export function readReleaseWithManifestHash(root: string, version: string, expectedHash: string): Release {
  const directory = releaseDirectory(root, version)
  if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash)) {
    throw new Error(`Invalid expected manifest hash: ${version}`)
  }
  if (!lstatSync(directory).isDirectory()) throw new Error(`Invalid deck release directory: ${version}`)
  const manifestBytes = readRegularFile(join(directory, 'manifest.json'))
  if (sha256(manifestBytes) !== expectedHash) throw new Error(`Deck release manifest hash mismatch: ${version}`)
  const manifest = JSON.parse(manifestBytes.toString()) as ReleaseManifest
  if (manifest?.version !== version || !Array.isArray(manifest.cards) ||
      manifest.cards.length !== cardIdentities.length || !manifest.images ||
      Object.keys(manifest.images).length !== expectedImages.length ||
      readdirSync(directory).length !== expectedImages.length + 1) {
    throw new Error(`Invalid deck release manifest: ${version}`)
  }

  for (const [index, { id, name }] of cardIdentities.entries()) {
    const card = manifest.cards[index]
    if (card?.id !== id || card.name !== name || !hasText(card.alt) || !hasText(card.upright) ||
        !hasText(card.reversed) || !Array.isArray(card.cues) || !card.cues.length || !card.cues.every(hasText)) {
      throw new Error(`Invalid deck release card: ${id}`)
    }
  }

  const images = new Map<string, { path: string; sha256: string }>()
  const hashes = new Set<string>()
  for (const name of expectedImages) {
    const hash = manifest.images[name]
    const path = join(directory, name)
    if (typeof hash !== 'string' || hashes.has(hash) || sha256(readRegularFile(path)) !== hash) {
      throw new Error(`Invalid deck release image: ${name}`)
    }
    hashes.add(hash)
    images.set(name, { path, sha256: hash })
  }

  return {
    version,
    cards: manifest.cards.map(({ id, name, alt, upright, reversed, cues }) => ({ id, name, alt, upright, reversed, cues })),
    image: (id, width) => images.get(imageName(id, width)),
  }
}
