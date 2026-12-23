/**
 * 历史与游客回执服务。
 *
 * 保存账号快照，签发和验证游客回执，并按原牌局的版本与选牌位置恢复进度。
 */

import { lockActor } from '../identity/guard.js'
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { TypeCompiler } from '@sinclair/typebox/compiler'
import type { RowDataPacket } from 'mysql2/promise'
import type { Catalog } from '../../contracts/catalog.js'
import { unsaved, type Receipt } from '../../contracts/history.js'
import { CardViewSchema, isReadingView, type ReadingRecoveryView } from '../../contracts/models.js'
import { commandDigest, once, type Tx } from '../../db/client.js'
import { cardIdentities } from '../../deck/schema.js'
import { assertOwner, IdentityError, updateResource } from '../identity/guard.js'
import type { Actor } from '../identity/session.js'
import { disposeSupersededJobs } from '../jobs/disposal.js'
import { SessionError } from '../table/errors.js'
import type { createReadingService, ReadingContentResolver } from '../table/reveal.js'
import type { createSessionService, SessionDeps } from '../table/session.js'
import { loadReading, type ReadingRow, type ReadingSnapshot } from '../table/turn.js'
import { assertReadingVersion, createTemporaryHistory, getFork, isPrivate, temporaryLifetime } from './temporary.js'
import { getContinuation, getSaved, saveSnapshot, type Continuation } from './snapshots.js'

interface Claims extends Continuation {
  format: 1
  actorId: string
  id: string
  revision: number
  digest: string
}

const cardValidator = TypeCompiler.Compile(CardViewSchema)

/**
 * 创建历史/回执服务。
 *
 * 游客回执将可见原文与加密凭据分开返回。凭据包含原文摘要、归属、版本和续读数据。
 * 恢复时核对归属和原文，再用原版本的牌组及选牌位置重建牌局。
 */
export function createHistoryService(
  catalog: Catalog,
  sessions: ReturnType<typeof createSessionService>,
  readings: ReturnType<typeof createReadingService>,
  resolveContent: ReadingContentResolver,
  deps: SessionDeps,
) {
  const keys = new Map(Object.entries(deps.keys).map(([version, key]) => [version, Buffer.from(key)]))
  const now = deps.now ?? Date.now
  const deriveKey = (key: Buffer, purpose: 'encryption' | 'visible-content') =>
    createHmac('sha256', key).update('night-ferry:history-receipt:v1\0' + purpose).digest()
  const digest = (key: Buffer, original: ReadingRecoveryView) =>
    commandDigest(deriveKey(key, 'visible-content'), original).toString('base64url')

  async function issueReceipt(tx: Tx, actor: Actor, id: string): Promise<Receipt> {
    await lockActor(tx, actor)
    if (actor.kind !== 'guest' || await isPrivate(tx, actor, id)) throw new IdentityError(404)
    const original = await readings.getReading(tx, actor, id)
    const key = keys.get(deps.keyVersion)!
    const claims: Claims = {
      format: 1, actorId: actor.id, id, revision: original.reading.version,
      digest: digest(key, original), ...await getContinuation(tx, id, sessions.resolveChoices),
    }
    const header = 'v1.' + deps.keyVersion
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', deriveKey(key, 'encryption'), nonce)
    cipher.setAAD(Buffer.from(header))
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(claims)), cipher.final()])
    return {
      receipt: [header, nonce.toString('base64url'), ciphertext.toString('base64url'),
        cipher.getAuthTag().toString('base64url')].join('.'),
      original,
    }
  }

  function verify(actor: Actor, id: string, receipt: Receipt): Claims {
    const [format, version, nonce, ciphertext, tag] = receipt.receipt.split('.')
    const key = version && keys.get(version)
    if (format !== 'v1' || !key || !nonce || !ciphertext || !tag || !isReadingView(receipt.original.reading)) {
      throw new SessionError(422)
    }
    let claims: Claims
    try {
      const decode = (value: string) => {
        const bytes = Buffer.from(value, 'base64url')
        if (bytes.toString('base64url') !== value) throw new Error('Non-canonical receipt')
        return bytes
      }
      const iv = decode(nonce)
      if (iv.length !== 12) throw new Error('Invalid nonce')
      const decipher = createDecipheriv('aes-256-gcm', deriveKey(key, 'encryption'), iv, { authTagLength: 16 })
      decipher.setAAD(Buffer.from(format + '.' + version))
      decipher.setAuthTag(decode(tag))
      claims = JSON.parse(Buffer.concat([decipher.update(decode(ciphertext)), decipher.final()]).toString('utf8'))
      if (!claims || typeof claims !== 'object' || claims.format !== 1) throw new Error('Invalid receipt format')
    } catch {
      throw new SessionError(422)
    }
    if (claims.actorId !== actor.id || claims.id !== id) throw new IdentityError(404)
    if (receipt.original.reading.id !== id || receipt.original.reading.version !== claims.revision ||
        digest(key, receipt.original) !== claims.digest) throw new SessionError(422)
    return claims
  }

  async function archive(tx: Tx, actor: Actor, id: string, version?: number) {
    await lockActor(tx, actor)
    if (actor.kind !== 'account') throw new IdentityError(404)
    if (await isPrivate(tx, actor, id)) return unsaved
    const original = await readings.getReading(tx, actor, id)
    if (version !== undefined && version !== original.reading.version) throw new SessionError(409)
    return saveSnapshot(tx, actor, { kind: 'tarot', original }, await getContinuation(tx, id, sessions.resolveChoices))
  }

  async function tryArchive(tx: Tx, actor: Actor, id: string, version?: number) {
    await tx.query('SAVEPOINT history_save')
    try {
      const result = await archive(tx, actor, id, version)
      await tx.query('RELEASE SAVEPOINT history_save')
      return result
    } catch (error) {
      if (!(error instanceof Error && 'sqlState' in error && 'errno' in error) ||
          error.errno === 1213 || error.errno === 1205) throw error
      await tx.query('ROLLBACK TO SAVEPOINT history_save')
      await tx.query('RELEASE SAVEPOINT history_save')
      return unsaved
    }
  }

  function restoreSnapshot(original: ReadingRecoveryView, continuation: Continuation) {
    const previous = original.reading
    const spread = catalog.spreads.find(candidate => candidate.id === previous.spread.id)
    const content = resolveContent({
      deckVersion: continuation.deckVersion, meaningVersion: continuation.meaningVersion,
      imageManifestVersion: continuation.imageManifestVersion,
    })
    const byId = new Map(content?.map(card => [card.id, card]))
    const deck = sessions.resolveChoices(continuation.keyVersion, continuation.sessionId)
    if (!spread || !deck || continuation.positions.length !== spread.positions.length ||
        content?.length !== cardIdentities.length || cardIdentities.some(card => !byId.has(card.id)) ||
        continuation.meaningVersion !== previous.contentVersion) throw new SessionError(410)
    const cards = continuation.positions.map((position, index) => {
      const choice = deck[position]
      if (!choice) throw new SessionError(410)
      const card = byId.get(choice.cardId)!
      return {
        id: card.id, name: card.name, cues: card.cues.map(({ id, text }) => ({ id, text })),
        positionId: spread.positions[index]!.id, orientation: choice.orientation,
      }
    })
    if (!cards.every(card => cardValidator.Check(card)) || previous.cards.some((card, index) =>
      commandDigest(deps.commandKey, card).toString('hex') !==
      commandDigest(deps.commandKey, cards[index] ?? null).toString('hex'))) throw new SessionError(410)
    const snapshot: ReadingSnapshot = {
      spread: previous.spread, cards, contentVersion: previous.contentVersion,
      question: previous.question, labels: previous.labels,
      ...(original.interpretations && { interpretations: original.interpretations }),
    }
    return { snapshot, groupEnds: spread.groupEnds }
  }

  async function restoreTemporary(tx: Tx, original: ReadingRecoveryView, continuation: Continuation, timestamp: number, sessionId = continuation.workingSessionId ?? continuation.sessionId) {
    const { snapshot, groupEnds } = restoreSnapshot(original, continuation)
    const { id, version, shown, turn } = original.reading
    // A resumed session may be backed by a private row without a session resource.
    await tx.execute(`
      INSERT INTO table_sessions
        (id, key_version, deck_version, meaning_version, image_manifest_version,
          spread_id, spread_version, labels, expires_ms, reading_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, JSON_ARRAY(), ?, ?)
      ON DUPLICATE KEY UPDATE id = table_sessions.id
    `, [sessionId, continuation.keyVersion, continuation.deckVersion,
      continuation.meaningVersion, continuation.imageManifestVersion, snapshot.spread.id,
      snapshot.spread.version, timestamp, id])
    if (sessionId !== continuation.sessionId) {
      await tx.execute('INSERT INTO history_shuffle_alias VALUES (?, ?) ON DUPLICATE KEY UPDATE session_id = history_shuffle_alias.session_id',
        [sessionId, continuation.sessionId])
    }
    await tx.execute(`
      INSERT INTO table_readings
        (id, session_id, snapshot, group_ends, shown, revision, current_turn, final_requested, expires_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [id, sessionId, JSON.stringify(snapshot), JSON.stringify(groupEnds),
      shown, version, turn, shown === snapshot.cards.length, timestamp + temporaryLifetime])
    await tx.execute('INSERT INTO reading_selections VALUES (?, ?)', [id, JSON.stringify(continuation.positions)])
    await restoreAnswers(tx, original)
  }

  async function restoreAnswers(tx: Tx, original: ReadingRecoveryView) {
    const { id } = original.reading
    for (const [index, entry] of original.answers.entries()) {
      const revision = entry.revision ?? index + 2
      await tx.execute(`
        INSERT INTO table_reading_turns (reading_id, revision, expected_turn, answer) VALUES (?, ?, ?, ?)
      `, [id, revision, entry.turn, entry.answer])
      if (entry.shown || entry.corrects) await tx.execute('INSERT INTO table_answer_context VALUES (?, ?, ?, ?)',
        [id, revision, entry.shown ?? null, entry.corrects ?? null])
    }
  }

  const temporary = createTemporaryHistory(
    readings, sessions.resolveChoices, deps.commandKey, now, restoreTemporary, restoreAnswers, issueReceipt,
  )

  async function resume(tx: Tx, actor: Actor, id: string, key: string, receipt?: Receipt, save = true) {
    await lockActor(tx, actor)
    if (!key || Buffer.byteLength(key) > 255 || (actor.kind === 'guest') !== Boolean(receipt)) {
      throw new SessionError(422)
    }
    await assertOwner(tx, actor, { kind: 'reading', id })
    if (actor.kind === 'guest' && await isPrivate(tx, actor, id)) throw new IdentityError(404)
    const claims = receipt && verify(actor, id, receipt)
    const fork = await getFork(tx, id)
    if (claims) {
      const [[erasedSession]] = await tx.execute<RowDataPacket[]>(
        "SELECT 1 FROM erasure_markers WHERE actor_id = ? AND kind = 'session' AND id = ?",
        [actor.id, claims.sessionId])
      if (erasedSession) throw new IdentityError(404)
    }
    if (!save && claims) await assertReadingVersion(tx, id, claims.revision)
    return once(tx, {
      actor: actor.id, action: 'history.resume', key,
      digest: commandDigest(deps.commandKey, { id, receipt: receipt?.receipt ?? null, ...(!save && { save }) }),
      reference: reading => ({ id: reading.id, version: reading.version }),
      replay: async (_tx, _actor, ref) => {
        if (save && ref.id !== id) return undefined
        if (!save) {
          const fork = await getFork(tx, ref.id)
          if (fork?.source_id !== id) return undefined
          await assertReadingVersion(tx, id, fork.source_version)
        }
        const { reading } = await readings.getReading(tx, actor, ref.id)
        return reading.version === ref.version ? reading : undefined
      },
    }, async () => {
      if (!save) return temporary.privateCopy(tx, actor, id, receipt && claims ? {
        original: receipt.original, continuation: claims,
      } : undefined)
      let original: ReadingRecoveryView
      let continuation: Continuation
      if (receipt && claims) {
        original = receipt.original
        continuation = claims
      } else {
        const row = await getSaved(tx, actor, id)
        if (row.snapshot.kind !== 'tarot' || !row.continuation) throw new IdentityError(404)
        original = row.snapshot.original
        continuation = row.continuation
      }
      const version = original.reading.version
      const [[resource]] = await tx.execute<RowDataPacket[]>(
        "SELECT version FROM actor_resources WHERE kind = 'reading' AND id = ? FOR UPDATE", [id])
      if (resource?.version !== version) throw new SessionError(409)
      const timestamp = now()
      const [[row]] = await tx.execute<ReadingRow[]>('SELECT * FROM table_readings WHERE id = ? FOR UPDATE', [id])
      if (!row || row.expires_ms <= timestamp) {
        if (row) {
          await tx.execute('DELETE FROM privacy_turns WHERE reading_id = ?', [id])
          await tx.execute('DELETE FROM table_readings WHERE id = ?', [id])
        }
        await restoreTemporary(tx, original, continuation, timestamp, fork ? randomUUID() : undefined)
      }
      await loadReading(tx, actor, id, () => timestamp)
      await updateResource(tx, actor, { kind: 'reading', id, version }, { version: version + 1 })
      await disposeSupersededJobs(tx, actor, { kind: 'reading', id }, version)
      await tx.execute(`
        UPDATE table_readings SET revision = ?, current_turn = ? WHERE id = ?
      `, [version + 1, randomUUID(), id])
      return (await readings.getReading(tx, actor, id)).reading
    })
  }

  return { issueReceipt, verify, resume, tryArchive, ...temporary }
}
