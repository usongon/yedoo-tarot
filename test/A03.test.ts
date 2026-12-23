/** 验证命令摘要的稳定性，以及本地 MySQL 上的并发重放、回滚和结果引用检查。 */

import { expect, test } from 'vitest'
import type { RowDataPacket } from 'mysql2/promise'
import { commandDigest, connectLocal, once, transactionOn, type Command } from '../db/client.js'
import { migrate, migrations } from '../db/migrate.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

test('A03 canonical keyed digest', () => {
  const secret = Buffer.alloc(32, 1)
  expect(commandDigest(secret, { a: 1, b: 2 })).toEqual(commandDigest(secret, { b: 2, a: 1 }))
  expect(commandDigest(secret, { a: 1 })).not.toEqual(commandDigest(Buffer.alloc(32, 2), { a: 1 }))
})

test('A03 rejects network paths and non-test schemas', async () => {
  const settings = { socketPath: '/invalid/mysql.sock', user: 'test', password: 'test', database: 'production' }
  await expect(connectLocal(settings)).rejects.toThrow('nf_test_ database')
  await expect(connectLocal({ ...settings, socketPath: '127.0.0.1', database: 'nf_test_isolated' })).rejects.toThrow('local MySQL socket')
  await expect(connectLocal({ ...settings, database: 'nf_test_isolated' })).rejects.toThrow('socket is unavailable')
})

function gate() {
  let open!: () => void
  const promise = new Promise<void>(resolve => { open = resolve })
  return { promise, open }
}

interface Reading extends RowDataPacket {
  id: string
  version: number
}

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')(
  'A03 serializes requests, rolls back and validates references on MySQL 8.4',
  async () => withTestDatabase(async config => {
    expect(await migrate(config)).toBe(migrations.length)
    const secondMigrationChanges = await migrate(config)
    const run = <T>(work: Parameters<typeof transactionOn<T>>[1]) => transactionOn(config, work)
    await run(async tx => {
      await tx.query(`CREATE TABLE readings (
        id VARCHAR(128) PRIMARY KEY,
        owner VARCHAR(255) NOT NULL,
        version INT UNSIGNED NOT NULL,
        deleted BOOLEAN NOT NULL DEFAULT FALSE
      ) ENGINE=InnoDB`)
    })

    const secret = Buffer.alloc(32, 3)
    const command: Command<{ id: string, version: number }> = {
      actor: 'owner',
      action: 'start',
      key: 'same-key',
      digest: commandDigest(secret, { body: 'first' }),
      reference: result => result,
      async replay(tx, actor, reference) {
        const [[row]] = await tx.execute<Reading[]>(`
          SELECT id, version FROM readings WHERE id = ? AND owner = ?
            AND version = ? AND NOT deleted FOR UPDATE
        `, [reference.id, actor, reference.version])
        return row && { id: row.id, version: row.version }
      },
    }
    const result = { id: 'reading-1', version: 1 }
    const firstEntered = gate()
    const secondEntered = gate()
    let workRuns = 0
    const connectionIds: number[] = []
    const start = (isFirst: boolean) => run(async tx => {
      const [[row]] = await tx.query<RowDataPacket[]>('SELECT CONNECTION_ID() AS id')
      connectionIds.push(row!.id)
      const monitored = {
        query: tx.query.bind(tx),
        execute: ((sql: string, values: string[]) => {
          const pending = tx.execute(sql, values)
          if (!isFirst && sql.includes('INSERT INTO commands')) secondEntered.open()
          return pending
        }) as typeof tx.execute,
      }
      return once(monitored, command, async () => {
        workRuns++
        await tx.execute('INSERT INTO readings (id, owner, version) VALUES (?, ?, ?)', [result.id, command.actor, result.version])
        if (isFirst) {
          firstEntered.open()
          await secondEntered.promise
        }
        return result
      })
    })
    const first = start(true)
    const second = Promise.race([firstEntered.promise, first]).then(() => start(false))
    second.catch(() => secondEntered.open())
    const [a, b] = await Promise.all([first, second])
    expect(new Set(connectionIds).size).toBe(2)
    expect(workRuns).toBe(1)

    const retry = (next: typeof command) => run(tx => once(tx, next, async () => {
      throw new Error('Unexpected second execution')
    }))
    await expect(retry({ ...command, digest: commandDigest(secret, { body: 'changed' }) }))
      .rejects.toMatchObject({ statusCode: 409 })
    const countReadings = (id: string) => run(async tx => {
      const [[row]] = await tx.execute<RowDataPacket[]>('SELECT COUNT(*) AS count FROM readings WHERE id = ?', [id])
      return row!.count
    })
    expect(await countReadings(result.id)).toBe(1)

    for (const [change, restore] of [
      ["owner = 'other'", "owner = 'owner'"],
      ['version = 2', 'version = 1'],
      ['deleted = TRUE', 'deleted = FALSE'],
    ] as const) {
      await run(async tx => { await tx.query('UPDATE readings SET ' + change) })
      await expect(retry(command)).rejects.toMatchObject({ statusCode: 409 })
      await run(async tx => { await tx.query('UPDATE readings SET ' + restore) })
    }
    expect(a).toEqual(b)
    expect(secondMigrationChanges).toBe(0)

    const rollbackCommand = { ...command, key: 'retry-after-rollback' }
    const retryResult = { id: 'reading-2', version: 1 }
    const writeReading = (fail: boolean) => run(tx => once(tx, rollbackCommand, async () => {
      await tx.execute('INSERT INTO readings (id, owner, version) VALUES (?, ?, ?)', [retryResult.id, command.actor, retryResult.version])
      if (fail) throw new Error('abort work')
      return retryResult
    }))
    await expect(writeReading(true)).rejects.toThrow('abort work')
    expect(await countReadings(retryResult.id)).toBe(0)
    await expect(writeReading(false)).resolves.toEqual(retryResult)
    const original = Object.assign(new Error('Transaction was rolled back'), { code: 'ER_LOCK_DEADLOCK' })
    const afterFailure = { id: 'reading-3', version: 1 }
    let caught: unknown
    await expect(run(async tx => {
      try {
        await once(tx, { ...command, key: 'missing-savepoint' }, async () => {
          // A full rollback discards the savepoint, as an InnoDB deadlock would.
          await tx.query('ROLLBACK AND CHAIN')
          await tx.execute('INSERT INTO readings (id, owner, version) VALUES (?, ?, ?)', [afterFailure.id, command.actor, afterFailure.version])
          throw original
        })
      } catch (error) {
        caught = error
      }
    })).rejects.toBe(original)
    expect(caught).toBe(original)
    expect(await countReadings(afterFailure.id)).toBe(0)
    await expect(retry(rollbackCommand)).resolves.toEqual(retryResult)
  }),
)
