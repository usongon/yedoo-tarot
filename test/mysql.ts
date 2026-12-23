/** 用受限的本地测试账号为每次调用创建独立的 nf_test_ 数据库，结束后删除。 */

import { randomUUID } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import { connectLocal, localDatabase, type LocalDatabase } from '../db/client.js'

const required = ['SOCKET', 'USER', 'PASSWORD', 'DATABASE'] as const
export const mysqlConfigured = required.some(key => process.env['NF_TEST_MYSQL_' + key] !== undefined)

export async function withTestDatabase<T>(work: (config: LocalDatabase) => Promise<T>): Promise<T> {
  const seed = localDatabase('NF_TEST_MYSQL')
  const connection = await connectLocal(seed, false)
  const database = 'nf_test_' + randomUUID().replaceAll('-', '')
  let created = false
  try {
    const [grants] = await connection.query<RowDataPacket[]>('SHOW GRANTS')
    const scopes = grants.map(row => String(Object.values(row)[0]).split(' TO ')[0])
    const expected = 'GRANT ALL PRIVILEGES ON `nf\\_test\\_%`.*'
    if (!scopes.includes(expected) || scopes.some(scope => scope !== expected && scope !== 'GRANT USAGE ON *.*') ||
        grants.some(row => String(Object.values(row)[0]).includes('WITH GRANT OPTION'))) {
      throw new Error('The test account must have privileges limited to the nf_test_ schema prefix')
    }
    if (database === seed.database) throw new Error('Generated schema matches the configured seed name')
    await connection.query('CREATE DATABASE ??', [database])
    created = true
    return await work({ ...seed, database })
  } finally {
    try {
      if (created) await connection.query('DROP DATABASE ??', [database])
    } finally {
      connection.destroy()
    }
  }
}
