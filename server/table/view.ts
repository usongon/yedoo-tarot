import type {
  ActorId, CardView, ReadingId, SpreadRef, TurnId,
} from '../../contracts/public.js'

export interface PrivateReading {
  readonly id: ReadingId
  readonly version: number
  readonly spread: SpreadRef
  readonly turn: TurnId
  readonly cards: readonly CardView[]
  readonly question: string | null
  readonly labels: readonly string[]
  readonly currentJobId: string | null
  readonly contentVersion: string
  readonly ownerId: ActorId
}

export function publicReading(snapshot: PrivateReading, shown: number) {
  if (!Number.isInteger(shown) || shown < 0 || shown > snapshot.cards.length) {
    throw new RangeError('Revealed card count is outside the reading')
  }

  return {
    id: snapshot.id,
    version: snapshot.version,
    spread: {
      id: snapshot.spread.id,
      version: snapshot.spread.version,
    },
    shown,
    turn: snapshot.turn,
    cards: snapshot.cards.slice(0, shown).map((card) => ({
      id: card.id,
      name: card.name,
      positionId: card.positionId,
      orientation: card.orientation,
      cues: card.cues.map((cue) => ({ id: cue.id, text: cue.text })),
    })),
    question: snapshot.question,
    labels: Array.from(snapshot.labels),
    currentJobId: snapshot.currentJobId,
    contentVersion: snapshot.contentVersion,
  }
}
