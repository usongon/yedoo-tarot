/**
 * 发布牌组检查入口。
 *
 * --published 按提供的清单哈希检查已构建牌组。其余模式检查源清单，--editorial 仅校验编辑内容。
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readReleaseWithManifestHash } from '../server/catalog/load.js'
import { verifyDeck, type Artwork, type DeckManifest, type Issue } from '../deck/schema.js'

async function checkArtwork(root: string, artwork: Artwork, id: string): Promise<Issue[]> {
  const issues: Issue[] = []
  for (const asset of [artwork.master, ...artwork.variants]) {
    try {
      if (isAbsolute(asset.path)) throw new Error('Absolute asset path')
      const path = await realpath(resolve(root, asset.path))
      const location = relative(root, path)
      if (location === '..' || location.startsWith('..' + sep) || !(await stat(path)).isFile()) {
        throw new Error('Asset must be a file inside the asset root')
      }
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(path)) hash.update(chunk)
      if (hash.digest('hex') !== asset.hash) issues.push({ code: 'asset-hash', id })
    } catch {
      issues.push({ code: 'asset-file', id })
    }
  }
  return issues
}

export async function checkRelease(deck: DeckManifest, assetRoot: string): Promise<Issue[]> {
  const issues = verifyDeck(deck, 'release')
  if (issues.length) return issues
  const root = await realpath(assetRoot)
  const artwork = [
    ...deck.cards.map(card => ({ id: card.id, artwork: card.artwork! })),
    deck.back!,
  ]
  for (const entry of artwork) issues.push(...await checkArtwork(root, entry.artwork, entry.id))
  return issues
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const mode = process.argv[2] === '--editorial' ? 'editorial' : 'release'
  const args = process.argv.slice(mode === 'editorial' ? 3 : 2)
  const manifest = args[0] ?? 'deck/cards.json'
  try {
    if (args[0] === '--published') {
      const [, root, version, hash] = args
      if (mode !== 'release' || args.length !== 4 || !root || !version || !hash) {
        throw new Error('Usage: deck:check --published <release-root> <version> <manifest-sha256>')
      }
      readReleaseWithManifestHash(root, version, hash)
      console.log(`Deck passed published release checks: ${version}.`)
    } else {
      const deck = JSON.parse(await readFile(manifest, 'utf8')) as DeckManifest
      const issues = mode === 'editorial' ? verifyDeck(deck, mode) : await checkRelease(deck, args[1] ?? '.')
      for (const issue of issues) console.error(issue.code, issue.id)
      if (issues.length) process.exitCode = 1
      else console.log(`Deck passed ${mode} checks.`)
    }
  } catch (error) {
    console.error(`Cannot check ${mode} deck.`, error instanceof Error ? error.message : '')
    process.exitCode = 1
  }
}
