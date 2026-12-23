/**
 * MySQL 访问基础层。
 *
 * 提供事务包装、参数化查询、连接生命周期，以及基于 `commands` / `erased_command_keys` 的幂等执行器 `once`。
 * 上层模块只通过 `Tx` 参与事务；不要在事务外直接写业务表。
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { createConnection, type Connection, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise'

/** 事务内可用的最小数据库接口；上层服务只依赖 execute/query，不直接拿连接。 */
export type Tx = Pick<Connection, 'execute' | 'query'>

const abortHandlers = new WeakMap<Tx, (error: unknown) => void>()

export interface LocalDatabase {
  socketPath: string
  user: string
  password: string
  database: string
}

/** 幂等命令保存的结果引用（版本用于重放时确认仍指向同一状态）。 */
export interface ResultReference {
  id: string
  version: number
}

/** `once` 的命令描述：actor/action/key 唯一，digest 防止同键换 body，replay 负责返回存储结果。 */
export interface Command<T> {
  actor: string
  action: string
  key: string
  digest: Buffer
  reference: (result: T) => ResultReference
  // Load and lock the current owned, undeleted resource at the recorded version.
  replay: (tx: Tx, actor: string, reference: ResultReference) => Promise<T | undefined>
}

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }

function canonicalJson(value: Json): string {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Invalid JSON number')
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const record = value as Readonly<Record<string, Json>>
  return '{' + Object.keys(record).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(record[key]!)).join(',') + '}'
}

/** 对规范化的请求内容计算 32 字节 HMAC，供幂等命令比对请求是否一致。 */
export function commandDigest(secret: Buffer, request: Json): Buffer {
  if (secret.length < 32) throw new Error('Command digest requires at least 32 bytes of server secret')
  return createHmac('sha256', secret).update('night-ferry:command:v1\0').update(canonicalJson(request)).digest()
}

export function isLocalDatabaseName(name: string): boolean {
  return /^nf_test_[a-z0-9_]{1,55}$/.test(name)
}

export function localDatabase(prefix = 'NF_MYSQL', env = process.env): LocalDatabase {
  return {
    socketPath: env[prefix + '_SOCKET'] ?? '',
    user: env[prefix + '_USER'] ?? '',
    password: env[prefix + '_PASSWORD'] ?? '',
    database: env[prefix + '_DATABASE'] ?? '',
  }
}

interface ServerIdentity extends RowDataPacket {
  version: string
  socket: string
  skipNetworking: number
  account: string
}

export async function connectLocal(config: LocalDatabase, selectDatabase = true): Promise<Connection> {
  if (!isAbsolute(config.socketPath) || !config.user || !config.password || !isLocalDatabaseName(config.database)) {
    throw new Error('A local MySQL socket, dedicated credentials and nf_test_ database are required')
  }

  let socketPath: string
  try {
    socketPath = await realpath(config.socketPath)
    if (!(await stat(socketPath)).isSocket()) throw new Error()
  } catch {
    throw new Error('The local MySQL socket is unavailable')
  }

  let connection: Connection | undefined
  try {
    connection = await createConnection({ socketPath, user: config.user, password: config.password, flags: ['-FOUND_ROWS'] })
    const [[identity]] = await connection.query<ServerIdentity[]>(`
      SELECT VERSION() AS version, @@socket AS socket, @@skip_networking AS skipNetworking,
        CURRENT_USER() AS account
    `)
    if (!identity || !/^8\.4\.\d+(?:[-+].*)?$/.test(identity.version) || Number(identity.skipNetworking) !== 1 ||
        await realpath(identity.socket) !== socketPath || identity.account !== config.user + '@localhost' ||
        config.user.toLowerCase() === 'root') {
      throw new Error()
    }
    if (selectDatabase) await connection.query('USE ??', [config.database])
    return connection
  } catch {
    connection?.destroy()
    throw new Error('Could not verify the local socket-only MySQL 8.4 database and dedicated account')
  }
}

export function transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
  return transactionOn(localDatabase(), work)
}

export async function transactionOn<T>(config: LocalDatabase, work: (tx: Tx) => Promise<T>): Promise<T> {
  const connection = await connectLocal(config)
  try { return await transactionWithConnection(connection, work) }
  finally { connection.destroy() }
}

/**
 * 在单连接上执行 READ COMMITTED 事务。
 *
 * 使用资源锁与唯一约束处理并发；锁等待后必须读到最新提交。若事务中触发连接级 abort，会销毁连接并抛错，
 * 不再尝试 commit/rollback；回滚失败时同样销毁连接，避免把状态不确定的连接放回连接池。
 */
export async function transactionWithConnection<T>(connection: Connection, work: (tx: Tx) => Promise<T>): Promise<T> {
  let aborted: { error: unknown } | undefined
  abortHandlers.set(connection, error => {
    if (aborted) return
    aborted = { error }
    // Disconnect before any further query can run in autocommit mode.
    connection.destroy()
  })
  try {
    // Resource locks and unique constraints protect concurrent writes.
    // After a lock wait, subsequent reads must see the committed changes.
    await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await connection.beginTransaction()
    try {
      const result = await work(connection)
      if (aborted) throw aborted.error
      await connection.commit()
      return result
    } catch (error) {
      if (aborted) throw aborted.error
      try {
        await connection.rollback()
      } catch {
        // Do not return a connection of uncertain state to a pool.
        connection.destroy()
      }
      throw error
    }
  } finally {
    abortHandlers.delete(connection)
  }
}

/** 同键请求内容不同、原结果不可用或已有未完成的占位时返回 409。 */
export class CommandConflict extends Error {
  readonly statusCode = 409
}

interface CommandRow extends RowDataPacket {
  digest: Buffer
  result_id: string | null
  result_version: number | null
}

/**
 * 事务内幂等执行器。
 *
 * 按 (actor, action, key) 占位并锁行。已有结果且摘要一致时调用 replay，已擦除的键拒绝重放。
 * 命令失败时尝试回滚到保存点，外层事务决定是否继续。
 * 保存点回滚或释放失败时通知外层事务中止，避免提交状态不确定的连接。
 */
export async function once<T>(tx: Tx, command: Command<T>, work: () => Promise<T>): Promise<T> {
  const { actor, action, key, digest } = command
  for (const value of [actor, action, key]) {
    if (!value || Buffer.byteLength(value) > 255 || Buffer.from(value).toString() !== value) {
      throw new Error('Invalid command identifier')
    }
  }
  if (!Buffer.isBuffer(digest) || digest.length !== 32) throw new Error('Invalid command digest')
  const identity = [Buffer.from(actor), Buffer.from(action), Buffer.from(key)]
  const savepoint = 'command_' + randomUUID().replaceAll('-', '')
  await tx.query('SAVEPOINT ??', [savepoint])
  let result: T
  try {
    const [[erased]] = await tx.execute<RowDataPacket[]>(`
      SELECT 1 FROM erased_command_keys WHERE actor = ? AND action = ? AND key_digest = UNHEX(SHA2(?, 256))
    `, identity)
    if (erased) throw new CommandConflict('Command result unavailable')
    const [reservation] = await tx.execute<ResultSetHeader>(`
      INSERT INTO commands (actor, action, command_key, digest) VALUES (?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE digest = digest
    `, [...identity, digest])
    const [[row]] = await tx.execute<CommandRow[]>(`
      SELECT digest, result_id, result_version FROM commands
      WHERE actor = ? AND action = ? AND command_key = ? FOR UPDATE
    `, identity)
    if (!row) throw new Error('Missing command reservation')
    if (!timingSafeEqual(row.digest, digest)) throw new CommandConflict('Command body changed')
    if (row.result_id !== null && row.result_version !== null) {
      const replayed = await command.replay(tx, actor, { id: row.result_id, version: row.result_version })
      if (replayed === undefined) throw new CommandConflict('Command result unavailable')
      result = replayed
    } else {
      if (reservation.affectedRows !== 1) throw new CommandConflict('Command already in progress')
      result = await work()
      const reference = command.reference(result)
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(reference.id) ||
          !Number.isInteger(reference.version) || reference.version < 0 || reference.version > 0xffffffff) {
        throw new Error('Invalid command result reference')
      }
      await tx.execute(`
        UPDATE commands SET result_id = ?, result_version = ?
        WHERE actor = ? AND action = ? AND command_key = ?
      `, [reference.id, reference.version, ...identity])
    }
  } catch (error) {
    try {
      await tx.query('ROLLBACK TO SAVEPOINT ??', [savepoint])
      await tx.query('RELEASE SAVEPOINT ??', [savepoint])
    } catch {
      abortHandlers.get(tx)?.(error)
    }
    throw error
  }

  try {
    await tx.query('RELEASE SAVEPOINT ??', [savepoint])
  } catch (error) {
    abortHandlers.get(tx)?.(error)
    throw error
  }
  return result
}
