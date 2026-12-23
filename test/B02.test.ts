/** 使用实际解码的 PNG 像素检查尺寸、牌背旋转对称性和原图审核要求。 */

import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { PNG } from 'pngjs'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createProver, proof, proofManifest } from '../tools/proof.js'
import { fixtureDeck } from './deckFixtures.js'

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'night-ferry-b02-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function makePng(width: number, height: number, changedChannel?: number, bitDepth: 8 | 16 = 8) {
  const pixels = Buffer.alloc(width * height * 4 * (bitDepth / 8), 255)
  if (changedChannel !== undefined) {
    if (bitDepth === 16) new Uint16Array(pixels.buffer, pixels.byteOffset)[changedChannel] = 65534
    else pixels[changedChannel] = 254
  }
  const png = new PNG({ width, height })
  png.data = pixels
  const bytes = PNG.sync.write(png, { bitDepth })
  const file = join(root, 'art.png')
  await writeFile(file, bytes)
  return { file, sha256: createHash('sha256').update(bytes).digest('hex') }
}

test('B02 rejects small and inexact masters using decoded dimensions', async () => {
  const small = await makePng(700, 1200)
  expect(await proof(small.file, 'front')).toMatchObject({
    accepted: false, width: 700, height: 1200, ratio: '7:12', issues: ['resolution', 'source'],
  })
  const wrong = await makePng(1401, 2400)
  expect(await proof(wrong.file, 'front')).toMatchObject({
    accepted: false, width: 1401, height: 2400, issues: ['ratio', 'source'],
  })
})

test.each([[0, 8], [3, 8], [0, 16], [3, 16]] as const)(
  'rejects a one-sample back difference at channel %i and depth %i',
  async (channel, depth) => {
    const { file, sha256 } = await makePng(1400, 2400, channel, depth)
    const check = createProver([{ sha256, role: 'back', source: 'original' }])
    expect(await check(file, 'back')).toMatchObject({
      accepted: false, sha256, rotationDifference: 2, source: 'original', issues: ['rotation'],
    })
  },
)

test('requires a matching manual source review and accepts an exact back with one', async () => {
  const { file, sha256 } = await makePng(1400, 2400)
  expect(await proof(file, 'back')).toMatchObject({
    accepted: false, sha256, rotationDifference: 0, source: null, issues: ['source'],
  })
  const check = createProver([{ sha256, role: 'back', source: 'original' }])
  expect(await check(file, 'front')).toMatchObject({ accepted: false, issues: ['source'] })
  expect(await check(file, 'back')).toMatchObject({ accepted: true, rotationDifference: 0, issues: [] })

  const deck = fixtureDeck()
  deck.cards = []
  deck.back = fixtureDeck(true).back
  deck.back!.artwork.master = { path: 'art.png', hash: sha256 }
  expect(await proofManifest(deck, root, check)).toMatchObject([{ id: 'back', proof: { accepted: true } }])
  deck.back!.artwork.master.hash = '0'.repeat(64)
  expect(await proofManifest(deck, root, check)).toMatchObject([{
    id: 'back', proof: { accepted: false, issues: ['manifest-hash'] },
  }])
})

test('rejects a PNG with truncated pixel data', async () => {
  const { file } = await makePng(7, 12)
  await writeFile(file, Buffer.from('89504e470d0a1a0a', 'hex'))
  expect(await proof(file, 'front')).toMatchObject({ accepted: false, issues: ['png', 'source'] })
})

test('rejects an animated back with a symmetric fallback PNG', async () => {
  const { file } = await makePng(1400, 2400)
  const fallback = await readFile(file)

  function chunk(type: string, data: Buffer): Buffer {
    const payload = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32BE(crc32(payload))
    return Buffer.concat([length, payload, checksum])
  }

  const animationControl = Buffer.alloc(8)
  animationControl.writeUInt32BE(1) // One animation frame, separate from the fallback.
  const frameControl = Buffer.alloc(26)
  frameControl.writeUInt32BE(1, 4) // A 1×1 frame changes only the upper-left pixel.
  frameControl.writeUInt32BE(1, 8)
  frameControl.writeUInt16BE(1, 20)
  frameControl.writeUInt16BE(10, 22)
  const sequenceNumber = Buffer.from([0, 0, 0, 1])
  const frameData = Buffer.concat([sequenceNumber, deflateSync(Buffer.from([0, 0, 0, 0, 255]))])
  const ihdrEnd = 33
  const iendStart = fallback.length - 12
  const animated = Buffer.concat([
    fallback.subarray(0, ihdrEnd),
    chunk('acTL', animationControl),
    fallback.subarray(ihdrEnd, iendStart),
    chunk('fcTL', frameControl),
    chunk('fdAT', frameData),
    fallback.subarray(iendStart),
  ])
  await writeFile(file, animated)
  const sha256 = createHash('sha256').update(animated).digest('hex')
  const check = createProver([{ sha256, role: 'back', source: 'original' }])
  expect(await check(file, 'back')).toMatchObject({ accepted: false, issues: ['png'] })
})
