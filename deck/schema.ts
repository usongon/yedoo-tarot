/**
 * 78 张牌的身份、牌面元数据与 manifest 校验。
 *
 * 约定牌 ID、花色/大牌顺序、正逆位和发布 manifest 结构；所有洗牌与发布校验都依赖这里的确定性身份集合。
 */

const majorNames = ['愚者', '魔术师', '女祭司', '女皇', '皇帝', '教皇', '恋人', '战车', '力量', '隐士', '命运之轮', '正义', '倒吊人', '死神', '节制', '恶魔', '高塔', '星星', '月亮', '太阳', '审判', '世界']
const suitNames = { wands: '权杖', cups: '圣杯', swords: '宝剑', pentacles: '星币' }
const rankNames = ['首牌', '二', '三', '四', '五', '六', '七', '八', '九', '十', '侍从', '骑士', '王后', '国王']
const minorRanks = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', 'page', 'knight', 'queen', 'king']
export const releaseWidths = [160, 480, 960] as const

export interface CardIdentity {
  id: string
  name: string
  rank: string
  suit: string
}

export const cardIdentities: readonly Readonly<CardIdentity>[] = Object.freeze([
  ...majorNames.map((name, index) => {
    const rank = String(index).padStart(2, '0')
    return { id: `major.${rank}`, name, rank, suit: 'major' }
  }),
  ...Object.entries(suitNames).flatMap(([suit, prefix]) => minorRanks.map((rank, index) => ({
    id: `${suit}.${rank}`, name: prefix + rankNames[index], rank, suit,
  }))),
].map(identity => Object.freeze(identity)))

export interface AssetFile {
  path: string
  hash: string
}

export interface Artwork {
  source: 'original'
  master: AssetFile
  variants: (AssetFile & { width: number })[]
}

interface Review {
  reviewer: string
  date: string
  hash: string
}

export interface DeckCard extends CardIdentity {
  version: string
  source: string | null
  frontHash: string | null
  artwork: Artwork | null
  cues: { label: string; x: number; y: number }[]
  upright: string
  reversed: string
  alt: string
  review: (Review & { version: string }) | null
}

export interface DeckManifest {
  version: string
  cards: DeckCard[]
  back: { id: 'back'; artwork: Artwork; review: Review } | null
}

export interface Issue {
  code: string
  id: string
}

const expectedCards = new Map(cardIdentities.map(card => [card.id, card]))
const hasText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const isHash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const isCoordinate = (value: unknown): boolean => typeof value === 'number' && value >= 0 && value <= 1
const validFile = (file: AssetFile | null | undefined): boolean =>
  hasText(file?.path) && isHash(file?.hash)

function validArtwork(artwork: Artwork | null): artwork is Artwork {
  return artwork?.source === 'original' && validFile(artwork.master) &&
    Array.isArray(artwork.variants) && artwork.variants.length === releaseWidths.length &&
    releaseWidths.every(width => artwork.variants.some(file => file?.width === width && validFile(file))) &&
    new Set([artwork.master.path, ...artwork.variants.map(file => file.path)]).size === releaseWidths.length + 1 &&
    new Set(artwork.variants.map(file => file.hash)).size === releaseWidths.length
}

function validReview(review: Review | null, hash: unknown): boolean {
  if (!hasText(review?.reviewer) || !isHash(hash) || review.hash !== hash ||
      typeof review.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(review.date)) return false
  const date = new Date(review.date)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === review.date
}

export function verifyDeck(deck: DeckManifest, mode: 'editorial' | 'release'): Issue[] {
  if (!Array.isArray(deck?.cards)) return [{ code: 'manifest', id: 'deck' }]
  const issues: Issue[] = []
  const add = (code: string, id: string) => issues.push({ code, id })
  const ids = new Set<string>()
  const fileOwners = new Map<string, string>()
  const release = mode === 'release'

  function recordHash(hash: string, id: string) {
    const owner = fileOwners.get(hash)
    if (owner !== undefined && owner !== id) add('duplicate-image', id)
    fileOwners.set(hash, id)
  }

  if (!hasText(deck.version)) add('version', 'deck')
  for (const card of deck.cards) {
    if (!hasText(card?.id)) {
      add('identity', 'deck')
      continue
    }
    const { id } = card
    const expected = expectedCards.get(id)
    if (!expected || expected.rank !== card.rank || expected.suit !== card.suit || expected.name !== card.name) {
      add('identity', id)
    }
    if (ids.has(id)) add('duplicate-id', id)
    ids.add(id)
    if (!hasText(card.version)) add('version', id)
    if (!hasText(card.upright) || !hasText(card.reversed)) add('meaning', id)
    if (!Array.isArray(card.cues) || (release && !card.cues.length) ||
        card.cues.some(cue => !hasText(cue?.label) || !isCoordinate(cue.x) || !isCoordinate(cue.y))) add('cue', id)
    if ((release || card.source !== null) && card.source !== 'original') add('source', id)
    if (isHash(card.frontHash)) recordHash(card.frontHash, id)
    else if (release || card.frontHash !== null) add('front-hash', id)
    if (release || card.artwork !== null) {
      if (!validArtwork(card.artwork) || card.frontHash !== card.artwork.master.hash) add('artwork', id)
      else for (const file of card.artwork.variants) recordHash(file.hash, id)
    }
    if (release && !hasText(card.alt)) add('alt', id)
    if ((release || card.review !== null) &&
        (!validReview(card.review, card.frontHash) || card.review?.version !== card.version)) add('review', id)
  }
  for (const { id } of cardIdentities) if (!ids.has(id)) add('missing-card', id)
  if (release || deck.back !== null) {
    const back = deck.back
    if (back?.id !== 'back' || !validArtwork(back.artwork)) add('back', 'back')
    else {
      for (const file of [back.artwork.master, ...back.artwork.variants]) recordHash(file.hash, 'back')
      if (!validReview(back.review, back.artwork.master.hash)) add('review', 'back')
    }
  }
  return issues
}
