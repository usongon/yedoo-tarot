/**
 * 翻牌与 reading 创建。
 *
 * 首次翻牌时锁定选择并保存完整快照。重放成功时返回可见牌面，冲突时携带已有牌局的进度。
 */

import { lockActor } from '../identity/guard.js'
import { randomUUID } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import { TypeCompiler } from '@sinclair/typebox/compiler'
import type { Catalog, CatalogVersions } from '../../contracts/catalog.js'
import { CardViewSchema, type CardCueView, type RevealCommand as RevealInput } from '../../contracts/models.js'
import { CommandConflict, commandDigest, once, type Tx } from '../../db/client.js'
import { cardIdentities } from '../../deck/schema.js'
import { markPrivate } from '../history/temporary.js'
import { registerResource } from '../identity/guard.js'
import type { Actor } from '../identity/session.js'
import { RevealConflict, SessionError } from './errors.js'
import type { createSessionService } from './session.js'
import { createTurnService, loadReading, type ReadingSnapshot } from './turn.js'
import { publicReading } from './view.js'

/** 翻牌命令：API 把 URL 的 sessionId 与幂等 key 合并进客户端 RevealCommand。 */
export type RevealCommand = RevealInput & { sessionId: string; key: string }
/** 按 catalog 版本解析当前已批准牌面内容；缺失时返回 undefined，由 reveal 拒绝创建不一致的 reading。 */
export type ReadingContentResolver = (versions: CatalogVersions) =>
  readonly { id: string; name: string; cues: readonly CardCueView[] }[] | undefined

const isCardView = TypeCompiler.Compile(CardViewSchema)
const temporaryLifetime = 24 * 60 * 60 * 1000

/**
 * 创建牌桌 reading 服务。
 *
 * `reveal` 负责一次性锁定选择并写快照；`advance`/`getReading` 委托给 turn 服务，
 * 后者用 revision/current_turn 做并发令牌并处理任务作废。所有写入必须在调用方事务内执行。
 */
export function createReadingService(
  catalog: Catalog,
  sessions: ReturnType<typeof createSessionService>,
  options: { commandKey: Buffer; now?: () => number },
  resolveContent: ReadingContentResolver,
) {
  const now = options.now ?? Date.now
  const keySecret = Buffer.from(options.commandKey)
  const turns = createTurnService(keySecret, now)

  async function reveal(tx: Tx, actor: Actor, command: RevealCommand) {
    await lockActor(tx, actor)
    const { sessionId, selectionIds, fill = false, mode = 'stepwise', save = true, key } = command
    const session = await sessions.loadSession(tx, actor, sessionId)
    if (!key || Buffer.byteLength(key) > 255) throw new SessionError(422)
    const existing = session.reading_id && await loadReading(tx, actor, session.reading_id.toString(), now)
    const digest = commandDigest(keySecret, { sessionId, selectionIds, fill, mode, ...(!save && { save }) })
    const action = 'reading.reveal'
    try {
      return await once(tx, {
        actor: actor.id, action, key, digest,
        reference: reading => ({ id: reading.id, version: reading.version }),
        replay: async (_tx, _actor, ref) =>
          existing && existing.id === ref.id && existing.revision === ref.version
            ? turns.project(existing, actor) : undefined,
      }, async () => {
        if (existing) {
          // The reveal reservation at revision 1 records the original selection digest.
          const [[original]] = await tx.execute<RowDataPacket[]>(`
            SELECT 1 FROM commands
            WHERE actor = ? AND action IN (?, 'reading.reveal.original') AND result_id = ? AND result_version = 1 AND digest = ?
            LIMIT 1
          `, [Buffer.from(actor.id), Buffer.from(action), existing.id, digest])
          if (!original) throw new CommandConflict('Locked selection changed')
          return turns.project(existing, actor)
        }
        const spread = catalog.spreads.find(spread => spread.id === session.spread_id)
        // Canonical positions and groups are checked by isCatalog. Their IDs and
        // ordering are invariant across accepted versions of a layout.
        if (!spread) throw new Error('Reading layout unavailable')
        const total = spread.positions.length
        if (selectionIds.length > total || (!fill && selectionIds.length !== total)) throw new SessionError(422)
        const selected = await sessions.validateSelections(tx, actor, sessionId, selectionIds)
        const manual = new Set(selectionIds)
        const deck = sessions.choices(session)
        const positions = new Map(deck.map((choice, index) => [choice.selectionId, index]))
        const choices = [...selected, ...deck.filter(choice => !manual.has(choice.selectionId))]
          .slice(0, total)

        const versions = {
          deckVersion: session.deck_version,
          meaningVersion: session.meaning_version,
          imageManifestVersion: session.image_manifest_version,
        }
        const content = resolveContent(versions)
        const byId = new Map(content?.map(card => [card.id, card]))
        if (content?.length !== cardIdentities.length || byId.size !== cardIdentities.length ||
            cardIdentities.some(card => !byId.get(card.id)?.name)) throw new Error('Published reading content unavailable')

        const id = randomUUID()
        const turn = randomUUID()
        const snapshot: ReadingSnapshot = {
          spread: { id: session.spread_id, version: session.spread_version },
          question: session.question,
          labels: session.labels,
          contentVersion: versions.meaningVersion,
          cards: choices.map((choice, index) => {
            const card = byId.get(choice.cardId)!
            return {
              id: card.id,
              name: card.name,
              cues: card.cues.map(({ id, text }) => ({ id, text })),
              positionId: spread.positions[index]!.id,
              orientation: choice.orientation,
            }
          }),
        }
        if (!snapshot.cards.every(card => isCardView.Check(card))) throw new Error('Invalid published card content')
        const shown = mode === 'direct' ? total : 1
        await registerResource(tx, actor, { kind: 'reading', id, version: 1 })
        if (!save) await markPrivate(tx, id)
        await tx.execute(`
          INSERT INTO table_readings
            (id, session_id, snapshot, group_ends, shown, revision, current_turn, final_requested, expires_ms)
          VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
        `, [id, sessionId, JSON.stringify(snapshot), JSON.stringify(spread.groupEnds), shown, turn,
          shown === total, now() + temporaryLifetime])
        await tx.execute('INSERT INTO erasure_reading_sessions VALUES (?, ?)', [id, sessionId])
        await tx.execute('INSERT INTO reading_selections VALUES (?, ?)',
          [id, JSON.stringify(choices.map(choice => positions.get(choice.selectionId)!))])
        await tx.execute('UPDATE table_sessions SET reading_id = ?, question = NULL, labels = JSON_ARRAY() WHERE id = ?',
          [id, sessionId])
        return publicReading({ ...snapshot, id, version: 1, turn, currentJobId: null, ownerId: actor.id }, shown)
      })
    } catch (error) {
      if (existing && error instanceof CommandConflict) {
        throw new RevealConflict({ readingId: existing.id, version: existing.revision, shown: existing.shown })
      }
      throw error
    }
  }

  return { reveal, getReading: turns.getReading, advance: turns.advance }
}
