/**
 * 已加载 release 集合的内容解析器。
 *
 * 按版本索引已加载的发布内容，为牌局提供牌面数据，并支持按版本查询完整发布对象。
 */

import type { ReadingContentResolver } from '../table/reveal.js'
import type { Release } from './load.js'

export const releaseName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function createReleases(releases: readonly Release[]) {
  const byVersion = new Map<string, Release>()
  for (const release of releases) {
    if (release.version.length > 64 || !releaseName.test(release.version) || byVersion.has(release.version)) {
      throw new TypeError('Invalid published release set')
    }
    byVersion.set(release.version, release)
  }
  const content = new Map(releases.map(release => [
    release.version,
    release.cards.map(card => ({
      id: card.id,
      name: card.name,
      cues: card.cues.map((text, index) => ({ id: 'cue-' + (index + 1), text })),
    })),
  ]))
  const resolveContent: ReadingContentResolver = ({ deckVersion, meaningVersion, imageManifestVersion }) =>
    deckVersion === meaningVersion && meaningVersion === imageManifestVersion ? content.get(deckVersion) : undefined
  return { get: (version: string) => byVersion.get(version), resolveContent }
}
