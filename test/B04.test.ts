/** 验证新版牌组构建不影响旧版，缺失或被替换的图片会阻止发布。 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { cardIdentities } from '../deck/schema.js'
import { backWidths, faceWidths, imageName, loadApprovedReleases, readReleaseWithManifestHash, sha256 } from '../server/catalog/load.js'
import { buildDeck } from '../tools/build-deck.js'

const temporaryRoots: string[] = []
afterEach(() => {
  for (const path of temporaryRoots.splice(0)) rmSync(path, { recursive: true, force: true })
})

function writeJSON(path: string, data: unknown): void {
  writeFileSync(path, JSON.stringify(data))
}

// Synthetic WebP headers exercise the size and digest checks without private art.
function fixtureWebP(width: number, height: number, serial: number): Buffer {
  const data = Buffer.alloc(34)
  data.write('RIFF')
  data.writeUInt32LE(data.length - 8, 4)
  data.write('WEBPVP8 ', 8)
  data.writeUInt32LE(data.length - 20, 16)
  Buffer.from('9d012a', 'hex').copy(data, 23)
  data.writeUInt16LE(width, 26)
  data.writeUInt16LE(height, 28)
  data.writeUInt32LE(serial, 30)
  return data
}

function fixture() {
  const artRoot = mkdtempSync(join(tmpdir(), 'night-ferry-b04-'))
  temporaryRoots.push(artRoot)
  const collection = join(artRoot, 'originals')
  const seal = join(artRoot, 'sealed')
  const releaseRoot = join(artRoot, 'releases')
  for (const path of [collection, join(seal, 'display'), join(seal, 'back/display'), join(artRoot, 'deck')]) {
    mkdirSync(path, { recursive: true })
  }
  const meanings = cardIdentities.map(card => ({
    ...card, version: 'draft-1', artwork: null, frontHash: null, cues: [],
    review: null, source: null, alt: '', upright: `${card.name}正位`, reversed: `${card.name}逆位`,
  }))
  const originals = [...cardIdentities, { id: 'back', name: '测试牌背' }].map(card => {
    const file = `${card.id}.png`
    const data = Buffer.from(card.id)
    writeFileSync(join(collection, file), data)
    return { ...card, file, sha256: sha256(data), width: 800, height: 1600, cue: `${card.name}的终稿线索` }
  })
  let serial = 0
  function writeImage(relative: string, width: number) {
    const data = fixtureWebP(width, width * 2, ++serial)
    writeFileSync(join(seal, relative), data)
    return { sha256: sha256(data), bytes: data.length }
  }
  const comparison = { sealPixelsChanged: 4, signaturePixelsChanged: 4, outsidePixelsChanged: 0 }
  const verification = {
    signature: '测试落款',
    cards: originals.slice(0, 78).map(({ id, sha256: sourceSha256, width, height }) => ({
      id, sourceSha256, nativeComparison: { width, height, ...comparison },
      files: faceWidths.map(width => {
        const name = imageName(id, width)
        return { name, width, height: width * 2, ...writeImage(join('display', name), width), ...comparison }
      }),
    })),
  }
  const edition = {
    signature: verification.signature,
    backOriginal: originals[78]!.sha256,
    backImages: Object.fromEntries(backWidths.map(width => [
      width, writeImage(join('back/display', imageName('back', width)), width).sha256,
    ])),
  }
  const editorialPath = join(artRoot, 'deck/cards.json')
  const verificationPath = join(seal, 'verification.json')
  writeJSON(editorialPath, { version: 'draft-1', back: null, cards: meanings })
  writeJSON(join(collection, 'manifest.json'), originals)
  writeJSON(verificationPath, verification)
  const build = (version: string) => buildDeck({ originalsPath: collection, sealedPath: seal, editorialPath, releaseRoot, version, edition })
  return { build, releaseRoot, seal, edition, originals, verification, verificationPath, meanings, editorialPath }
}

test('builds every approved image and keeps old editions readable', () => {
  const { build, releaseRoot, edition, originals, meanings, editorialPath } = fixture()
  const buildHash = build('night-01')
  expect(build('night-01')).toBe(buildHash)
  const manifestPath = join(releaseRoot, 'night-01', 'manifest.json')
  const manifestBytes = readFileSync(manifestPath)
  const originalHash = sha256(manifestBytes)
  const loadOriginal = () => readReleaseWithManifestHash(releaseRoot, 'night-01', originalHash)
  const release = loadOriginal()
  expect(originalHash).toBe(buildHash)
  expect(() => loadApprovedReleases(releaseRoot, undefined)).toThrow(/trusted manifest hashes/)
  expect(() => loadApprovedReleases(releaseRoot, JSON.stringify({ 'night-01': '0'.repeat(64) }))).toThrow(/manifest hash mismatch/)
  expect(() => loadApprovedReleases(releaseRoot, JSON.stringify({ 'night-01': 'missing' }))).toThrow(/Invalid expected manifest hash/)
  expect(loadApprovedReleases(releaseRoot, JSON.stringify({ 'night-01': originalHash }))[0]?.cards).toEqual(release.cards)
  writeFileSync(manifestPath, Buffer.concat([manifestBytes, Buffer.from(' ')]))
  expect(loadOriginal).toThrow(/manifest hash mismatch/)
  writeFileSync(manifestPath, manifestBytes)
  expect(release.version).toBe('night-01')
  expect(release.cards).toHaveLength(78)
  expect(readdirSync(join(releaseRoot, 'night-01'))).toHaveLength(239)
  for (const [index, card] of release.cards.entries()) {
    expect(card).toEqual({
      id: card.id, name: card.name, alt: originals[index]!.cue, cues: [originals[index]!.cue],
      upright: meanings[index]!.upright, reversed: meanings[index]!.reversed,
    })
    for (const width of faceWidths) {
      const image = release.image(card.id, width)!
      expect(basename(image.path)).toBe(imageName(card.id, width))
      expect(sha256(readFileSync(image.path))).toBe(image.sha256)
    }
  }
  for (const width of backWidths) expect(release.image('back', width)?.sha256).toBe(edition.backImages[width])
  expect(release.image('major.00', 960)).toBeUndefined()
  expect(release.image('../back', 160)).toBeUndefined()
  expect(() => loadApprovedReleases(releaseRoot, JSON.stringify({ '../night-01': originalHash }))).toThrow(/Invalid deck version/)

  const updated = meanings.map(card => ({ ...card, upright: `${card.upright}更新` }))
  writeJSON(editorialPath, { version: 'draft-1', back: null, cards: updated })
  expect(() => build('night-01')).toThrow(/different data/)
  build('night-02')
  const secondHash = sha256(readFileSync(join(releaseRoot, 'night-02', 'manifest.json')))
  expect(readReleaseWithManifestHash(releaseRoot, 'night-02', secondHash).cards[0]?.upright).toBe(updated[0]!.upright)
  expect(loadOriginal().cards).toEqual(release.cards)
})

test('rejects missing, mismatched or changed artwork before publishing', () => {
  const { build, releaseRoot, seal, verification, verificationPath } = fixture()
  const publish = () => build('night-01')
  const imagePath = join(seal, 'display/major.00-756.webp')
  const original = readFileSync(imagePath)
  unlinkSync(imagePath)
  expect(publish).toThrow(/major.00-756/)
  expect(existsSync(join(releaseRoot, 'night-01'))).toBe(false)
  writeFileSync(imagePath, original)
  const verified = verification.cards[0]!
  const approvedOriginalHash = verified.sourceSha256
  verified.sourceSha256 = '0'.repeat(64)
  writeJSON(verificationPath, verification)
  expect(publish).toThrow(/verification disagree/)
  verified.sourceSha256 = approvedOriginalHash
  writeJSON(verificationPath, verification)
  publish()

  const changed = Buffer.from(original)
  changed[30] = changed[30]! + 1
  const publishedPath = join(releaseRoot, 'night-01', 'major.00-756.webp')
  writeFileSync(publishedPath, changed)
  expect(publish).toThrow(/Invalid deck release image/)
  const manifestHash = sha256(readFileSync(join(releaseRoot, 'night-01', 'manifest.json')))
  expect(() => readReleaseWithManifestHash(releaseRoot, 'night-01', manifestHash)).toThrow(/Invalid deck release image/)
  expect(readFileSync(publishedPath)).toEqual(changed)
})
