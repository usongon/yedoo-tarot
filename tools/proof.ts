/**
 * 牌图人工复核证据工具。
 *
 * 校验 PNG 尺寸/比例/旋转差异、源文件与 manifest 哈希，生成可审计的 proof 记录；属于发布/审图工具。
 */

import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { PNG } from 'pngjs'
import type { AssetFile, DeckManifest } from '../deck/schema.js'

type Role = 'front' | 'back'
type ProofIssue = 'file' | 'png' | 'resolution' | 'ratio' | 'rotation' | 'source' | 'manifest-hash'

export interface Proof {
  role: Role
  width: number | null
  height: number | null
  ratio: string | null
  sha256: string | null
  /** Number of pixels whose RGBA samples differ from their 180° counterparts. */
  rotationDifference: number | null
  source: 'original' | null
  accepted: boolean
  issues: ProofIssue[]
}

export interface VerifiedSource {
  sha256: string
  role: Role
  source: 'original'
}

type Prover = (file: string, role: Role) => Promise<Proof>

function greatestCommonDivisor(a: number, b: number): number {
  while (b !== 0) [a, b] = [b, a % b]
  return a
}

function rotationDifference(pixels: ArrayLike<number>): number {
  let mismatches = 0
  for (let left = 0; left < pixels.length / 2; left += 4) {
    const right = pixels.length - 4 - left
    if (pixels[left] !== pixels[right] || pixels[left + 1] !== pixels[right + 1] ||
        pixels[left + 2] !== pixels[right + 2] || pixels[left + 3] !== pixels[right + 3]) {
      mismatches += 2
    }
  }
  return mismatches
}

function hasAnimationChunks(bytes: Buffer): boolean {
  const signatureLength = 8
  const chunkOverhead = 12 // Length, type, and CRC.
  for (let offset = signatureLength; offset + chunkOverhead <= bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('ascii', offset + 4, offset + 8)
    if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') return true
    if (type === 'IEND') break
    offset += chunkOverhead + length
  }
  return false
}

function emptyProof(role: Role): Proof {
  return {
    role, width: null, height: null, ratio: null, sha256: null, rotationDifference: null,
    source: null, accepted: false, issues: [],
  }
}

/**
 * Supply records from a trusted local artwork reviewer who verified originality and
 * approved the exact file digest for its role. Keep these records outside image metadata
 * and only pass independently verified records. A manifest's source label alone is not a review.
 */
export function createProver(verifiedSources: readonly VerifiedSource[]): Prover {
  const trusted = new Set(verifiedSources.filter(record => record.source === 'original')
    .map(record => `${record.role}:${record.sha256}`))

  return async (file, role) => {
    const result = emptyProof(role)
    let bytes: Buffer
    try {
      bytes = await readFile(file)
    } catch {
      result.issues.push('file')
      return result
    }
    result.sha256 = createHash('sha256').update(bytes).digest('hex')

    try {
      // pngjs decodes the default image and ignores animation chunks.
      if (hasAnimationChunks(bytes)) throw new Error('Animated PNG masters are not allowed')
      // Preserve 16-bit samples, since converting to 8-bit can erase tiny differences.
      const { width, height, data } = PNG.sync.read(bytes, { checkCRC: true, skipRescale: true })
      if (width < 1 || height < 1 || data.length !== width * height * 4) throw new Error('Invalid PNG raster')
      const divisor = greatestCommonDivisor(width, height)
      result.width = width
      result.height = height
      result.ratio = `${width / divisor}:${height / divisor}`
      result.rotationDifference = rotationDifference(data)
      if (width < 1400 || height < 2400) result.issues.push('resolution')
      if (result.ratio !== '7:12') result.issues.push('ratio')
      if (role === 'back' && result.rotationDifference !== 0) result.issues.push('rotation')
    } catch {
      result.issues.push('png')
    }

    if (trusted.has(`${role}:${result.sha256}`)) result.source = 'original'
    else result.issues.push('source')
    result.accepted = result.issues.length === 0
    return result
  }
}

/** Inspect a candidate without any source attestations. */
export const proof = createProver([])

/** Inspect only masters listed in the manifest. The deck register is validated separately. */
export async function proofManifest(deck: DeckManifest, assetRoot: string, check: Prover = proof) {
  const root = await realpath(assetRoot)
  const entries: { id: string; role: Role; master: AssetFile | undefined }[] =
    deck.cards.map(card => ({ id: card.id, role: 'front', master: card.artwork?.master }))
  entries.push({ id: 'back', role: 'back', master: deck.back?.artwork.master })

  const results: { id: string; proof: Proof }[] = []
  for (const { id, role, master } of entries) {
    let candidate = emptyProof(role)
    try {
      if (!master || isAbsolute(master.path)) throw new Error('Missing or invalid master path')
      const file = await realpath(resolve(root, master.path))
      const location = relative(root, file)
      if (location === '..' || location.startsWith('..' + sep) || !(await stat(file)).isFile()) {
        throw new Error('Master must be a file inside the asset root')
      }
      candidate = await check(file, role)
      if (candidate.sha256 !== null && candidate.sha256 !== master.hash) {
        candidate.issues.push('manifest-hash')
        candidate.accepted = false
      }
    } catch {
      candidate.issues.push('file')
    }
    results.push({ id, proof: candidate })
  }
  return results
}
