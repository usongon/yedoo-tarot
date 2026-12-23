/**
 * 从本地原图与 manifest 构建发布版本。
 *
 * 校验原图与已有的多尺寸 WebP，组装版本目录及清单，并复核生成的发布内容。
 */

import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { cardIdentities, verifyDeck, type DeckManifest } from '../deck/schema.js'
import {
  backWidths, faceWidths, hasText, imageName, readReleaseWithManifestHash, readRegularFile,
  releaseDirectory, sha256, type ReleaseManifest,
} from '../server/catalog/load.js'

interface Original {
  id: string
  name: string
  file: string
  sha256: string
  width: number
  height: number
  cue?: string
}

interface SealComparison {
  width: number
  height: number
  sealPixelsChanged: number
  signaturePixelsChanged: number
  outsidePixelsChanged: number
}

interface VerifiedFace {
  id: string
  sourceSha256: string
  nativeComparison: SealComparison
  files: (SealComparison & { name: string; bytes: number; sha256: string })[]
}

interface Edition {
  signature: string
  backOriginal: string
  backImages: Record<number, string>
}

interface BuildOptions {
  originalsPath: string
  sealedPath: string
  editorialPath: string
  releaseRoot: string
  version: string
  edition: Edition
}

function readJSON<T>(path: string): T {
  return JSON.parse(readRegularFile(path).toString()) as T
}

function indexById<T extends { id: string }>(entries: T[], count: number): Map<string, T> {
  const result = new Map(entries.map(entry => [entry.id, entry]))
  if (entries.length !== count || result.size !== count) throw new Error('Unexpected deck IDs')
  return result
}

function verifyOriginal(directory: string, original: Original): void {
  if (original.file !== basename(original.file) || !original.file.endsWith('.png') ||
      sha256(readRegularFile(join(directory, original.file))) !== original.sha256) {
    throw new Error(`Original image does not match: ${original.id}`)
  }
}

function verifiedSeal(record: SealComparison): boolean {
  return record.sealPixelsChanged > 0 && record.signaturePixelsChanged > 0 && record.outsidePixelsChanged === 0
}

function webpSize(data: Buffer): [number, number] | undefined {
  if (data.length < 30 || data.toString('ascii', 0, 4) !== 'RIFF' ||
      data.toString('ascii', 8, 12) !== 'WEBP' || data.readUInt32LE(4) + 8 !== data.length) return
  const chunkLength = data.readUInt32LE(16)
  if (20 + chunkLength + (chunkLength % 2) !== data.length) return
  const format = data.toString('ascii', 12, 16)
  if (format === 'VP8 ' && data.toString('hex', 23, 26) === '9d012a') {
    return [data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff]
  }
  if (format === 'VP8L' && data[20] === 0x2f) {
    const size = data.readUInt32LE(21)
    return [(size & 0x3fff) + 1, ((size >>> 14) & 0x3fff) + 1]
  }
}

export function buildDeck({ originalsPath, sealedPath, editorialPath, releaseRoot, version, edition }: BuildOptions): string {
  const directory = releaseDirectory(releaseRoot, version)
  if (!hasText(edition?.signature) || !/^[a-f0-9]{64}$/.test(edition.backOriginal) ||
      !backWidths.every(width => /^[a-f0-9]{64}$/.test(edition.backImages?.[width] ?? ''))) {
    throw new Error('Invalid approved edition data')
  }
  const originals = indexById(readJSON<Original[]>(join(originalsPath, 'manifest.json')), 79)
  const verification = readJSON<{ signature: string; cards: VerifiedFace[] }>(join(sealedPath, 'verification.json'))
  if (verification.signature !== edition.signature) throw new Error('Incorrect sealed edition signature')
  const verifiedFaces = indexById(verification.cards, 78)
  const editorial = readJSON<DeckManifest>(editorialPath)
  if (verifyDeck(editorial, 'editorial').length) throw new Error('Invalid editorial deck')
  const meanings = indexById(editorial.cards, 78)
  const manifest: ReleaseManifest = { version, cards: [], images: {} }

  mkdirSync(releaseRoot, { recursive: true })
  const stagingRoot = mkdtempSync(join(releaseRoot, '.deck-'))
  const staging = releaseDirectory(stagingRoot, version)
  try {
    mkdirSync(staging)
    function addImage(sourceDirectory: string, name: string, hash: string, width: number, height: number, bytes?: number): void {
      const data = readRegularFile(join(sourceDirectory, name))
      const size = webpSize(data)
      if (size?.[0] !== width || size[1] !== height ||
          sha256(data) !== hash || (bytes !== undefined && data.length !== bytes)) {
        throw new Error(`Sealed image does not match: ${name}`)
      }
      manifest.images[name] = hash
      writeFileSync(join(staging, name), data, { flag: 'wx' })
    }

    for (const { id, name } of cardIdentities) {
      const original = originals.get(id)
      const face = verifiedFaces.get(id)
      const meaning = meanings.get(id)
      if (!original || original.name !== name || !hasText(original.cue) || !meaning ||
          !face || original.sha256 !== face.sourceSha256 || !verifiedSeal(face.nativeComparison) ||
          original.width !== face.nativeComparison.width || original.height !== face.nativeComparison.height ||
          face.files.length !== faceWidths.length) {
        throw new Error(`Final art and verification disagree: ${id}`)
      }

      verifyOriginal(originalsPath, original)
      const cue = original.cue.trim()
      manifest.cards.push({ id, name, alt: cue, cues: [cue], upright: meaning.upright, reversed: meaning.reversed })
      for (const width of faceWidths) {
        const file = face.files.find(candidate => candidate.width === width)
        const filename = imageName(id, width)
        if (!file || file.name !== filename || !verifiedSeal(file)) throw new Error(`Unverified sealed image: ${filename}`)
        addImage(join(sealedPath, 'display'), filename, file.sha256, width, file.height, file.bytes)
      }
    }

    const back = originals.get('back')
    if (!back || back.sha256 !== edition.backOriginal) throw new Error('Unverified back original')
    verifyOriginal(originalsPath, back)
    for (const width of backWidths) {
      const hash = edition.backImages[width]
      if (!hash) throw new Error(`Unverified back size: ${width}`)
      addImage(join(sealedPath, 'back/display'), imageName('back', width), hash, width, Math.round(width * back.height / back.width / 2) * 2)
    }

    const data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n')
    const manifestHash = sha256(data)
    writeFileSync(join(staging, 'manifest.json'), data, { flag: 'wx' })
    readReleaseWithManifestHash(stagingRoot, version, manifestHash)
    if (!existsSync(directory)) {
      try {
        renameSync(staging, directory)
        return manifestHash
      } catch (error) {
        if (!existsSync(directory)) throw error
      }
    }
    if (!readRegularFile(join(directory, 'manifest.json')).equals(data)) {
      throw new Error(`Deck release already exists with different data: ${version}`)
    }
    readReleaseWithManifestHash(releaseRoot, version, manifestHash)
    return manifestHash
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [originalsPath, sealedPath, editorialPath, editionPath, releaseRoot, version, ...extra] = process.argv.slice(2)
    if (!originalsPath || !sealedPath || !editorialPath || !editionPath || !releaseRoot || !version || extra.length) {
      throw new Error('Usage: deck:build <originals-dir> <sealed-dir> <editorial-json> <edition-json> <release-root> <version>')
    }
    const manifestHash = buildDeck({ originalsPath, sealedPath, editorialPath, releaseRoot, version, edition: readJSON<Edition>(editionPath) })
    console.log(`Verified deck release ${version}. Manifest SHA-256 ${manifestHash}`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
