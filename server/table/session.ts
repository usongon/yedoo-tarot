/**
 * 牌桌会话服务。
 *
 * 创建/重洗 session、校验当前 actor 的归属、由密钥与 sessionId 重算 78 个 selectionIds；session 本身不存牌序。
 */

import { randomUUID } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import type { Catalog, SpreadId } from '../../contracts/catalog.js'
import type { SessionView, StartInput } from '../../contracts/models.js'
import { commandDigest, once, type Tx } from '../../db/client.js'
import { assertOwner, IdentityError, lockActor, registerResource } from '../identity/guard.js'
import type { Actor } from '../identity/session.js'
import { SessionError } from './errors.js'
import { deriveChoices } from './shuffle.js'
import { loadReading } from './turn.js'

export { SessionError } from './errors.js'

/** commandKey 用于幂等摘要，keys 按版本保存洗牌密钥。 */
export interface SessionDeps {
  readonly keyVersion: string
  readonly commandKey: Buffer
  readonly keys: Readonly<Record<string, Buffer>>
  readonly now?: () => number
}

export interface SessionRow extends RowDataPacket {
  id: string
  key_version: Buffer
  deck_version: string
  meaning_version: string
  image_manifest_version: string
  spread_id: SpreadId
  spread_version: string
  question: string | null
  labels: string[]
  expires_ms: number
  replaced: number
  reading_id: Buffer | null
}

const sessionRef = (id: string) => ({ id, kind: 'session' as const, version: 1 })
const lifetime = 30 * 60 * 1000

/**
 * 创建牌桌 session 服务。
 *
 * 创建与重洗通过 once 保证幂等。getSession 在翻牌前返回选择标识，翻牌后返回 readingId。
 * loadSession 校验归属并锁住会话。已重洗的旧会话和已过期的未翻牌会话返回 410。
 */
export function createSessionService(catalog: Catalog, deps: SessionDeps) {
  const keys = new Map(Object.entries(deps.keys).map(([version, key]) => [version, Buffer.from(key)]))
  const keyVersion = deps.keyVersion
  const commandKey = Buffer.from(deps.commandKey)
  if (commandKey.length < 32 || !keys.has(keyVersion) || [...keys].some(([version, key]) => !/^[A-Za-z0-9_-]{1,64}$/.test(version) || key.length < 32)) {
    throw new TypeError('Invalid session key ring')
  }
  if (deps.now && process.env.NODE_ENV !== 'test') throw new TypeError('A session clock may only be injected in tests')
  const now = deps.now ?? Date.now

  async function loadSession(tx: Tx, actor: Actor, id: string): Promise<SessionRow> {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new IdentityError(404)
    await assertOwner(tx, actor, { id, kind: 'session' })
    const [[row]] = await tx.execute<SessionRow[]>('SELECT * FROM table_sessions WHERE id = ? FOR UPDATE', [id])
    if (!row) throw new IdentityError(404)
    if (row.replaced || (!row.reading_id && now() >= row.expires_ms)) throw new SessionError(410)
    return row
  }

  function resolveChoices(version: string, sessionId: string) {
    const key = keys.get(version)
    return key && deriveChoices(key, version, sessionId)
  }

  function choices(row: SessionRow) {
    const result = resolveChoices(row.key_version.toString(), row.id)
    if (!result) throw new Error('Session key unavailable')
    return result
  }

  async function getSession(tx: Tx, actor: Actor, id: string): Promise<SessionView> {
    const row = await loadSession(tx, actor, id)
    if (row.reading_id) {
      const readingId = row.reading_id.toString()
      await loadReading(tx, actor, readingId, now)
      return { sessionId: id, readingId }
    }
    return {
      sessionId: id,
      selectionIds: choices(row).map(choice => choice.selectionId),
      expiresAt: new Date(row.expires_ms).toISOString(),
    }
  }

  async function validateSelections(tx: Tx, actor: Actor, id: string, selectionIds: readonly string[]) {
    const row = await loadSession(tx, actor, id)
    if (row.reading_id) throw new SessionError(409)
    const bySelection = new Map(choices(row).map(choice => [choice.selectionId, choice]))
    if (new Set(selectionIds).size !== selectionIds.length) throw new SessionError(422)
    return selectionIds.map(selection => {
      const choice = bySelection.get(selection)
      if (!choice) throw new SessionError(422)
      return choice
    })
  }

  async function insert(tx: Tx, actor: Actor, input: StartInput, versions = catalog) {
    await lockActor(tx, actor)
    const id = randomUUID()
    await registerResource(tx, actor, sessionRef(id))
    await tx.execute(`
      INSERT INTO table_sessions
        (id, key_version, deck_version, meaning_version, image_manifest_version,
         spread_id, spread_version, question, labels, expires_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [id, keyVersion, versions.deckVersion, versions.meaningVersion, versions.imageManifestVersion,
      input.spread.id, input.spread.version, input.question ?? null, JSON.stringify(input.labels ?? []), now() + lifetime])
    return getSession(tx, actor, id)
  }

  async function runCommand(tx: Tx, actor: Actor, action: string, key: string, request: Parameters<typeof commandDigest>[1],
    write: () => Promise<SessionView>) {
    if (!key || Buffer.byteLength(key) > 255) throw new SessionError(422)
    await lockActor(tx, actor)
    return once(tx, {
      actor: actor.id, action, key, digest: commandDigest(commandKey, request),
      reference: result => sessionRef(result.sessionId),
      replay: async (_tx, _actor, ref) => {
        // A changed result version is a stale replay. Missing ownership or a
        // deleted resource still fails through getSession's ownership check.
        const view = await getSession(tx, actor, ref.id)
        try {
          await assertOwner(tx, actor, { ...ref, kind: 'session' })
        } catch (error) {
          if (error instanceof IdentityError) return undefined
          throw error
        }
        return view
      },
    }, write)
  }

  function createSession(tx: Tx, actor: Actor, input: StartInput, key: string) {
    return runCommand(tx, actor, 'session.start', key,
      { spread: input.spread, question: input.question ?? null, labels: input.labels ?? [] },
      () => {
        if (!catalog.spreads.some(spread => spread.id === input.spread.id && spread.version === input.spread.version)) {
          throw new SessionError(422)
        }
        return insert(tx, actor, input)
      })
  }

  function reshuffle(tx: Tx, actor: Actor, id: string, key: string) {
    return runCommand(tx, actor, 'session.reshuffle', key, { id }, async () => {
      const old = await loadSession(tx, actor, id)
      if (old.reading_id) throw new SessionError(409)
      await tx.execute('UPDATE table_sessions SET replaced = TRUE, question = NULL, labels = JSON_ARRAY() WHERE id = ?', [id])
      return insert(tx, actor, {
        spread: { id: old.spread_id, version: old.spread_version },
        ...(old.question !== null && { question: old.question }),
        labels: old.labels,
      }, {
        ...catalog,
        deckVersion: old.deck_version,
        meaningVersion: old.meaning_version,
        imageManifestVersion: old.image_manifest_version,
      })
    })
  }

  return { createSession, reshuffle, getSession, loadSession, validateSelections, choices, resolveChoices, insert }
}
