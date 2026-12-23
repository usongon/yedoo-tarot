/**
 * 生产 MySQL 连接工厂。
 *
 * 连接时检查 MySQL 版本和账号。生产入口另行调用连接池的 verifySchema 检查关键字段和初始化记录。
 */

import { createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { createConnection, createPool, type Connection, type ConnectionOptions, type RowDataPacket } from 'mysql2/promise'
import { transactionWithConnection, type Tx } from './client.js'

function databaseOptions(env: NodeJS.ProcessEnv): ConnectionOptions {
  const { NF_MYSQL_SOCKET: socketPath, NF_MYSQL_HOST: host, NF_MYSQL_PORT: portString,
    NF_MYSQL_CA_FILE: caFile, NF_MYSQL_PUBLIC_KEY_FILE: publicKeyFile, NF_MYSQL_USER: user, NF_MYSQL_PASSWORD: password,
    NF_MYSQL_DATABASE: database } = env
  if (!user || user.toLowerCase() === 'root' || !password || !database ||
      !/^[a-z][a-z0-9_]{0,38}$/.test(database) || database.startsWith('nf_test_') ||
      Boolean(socketPath) === Boolean(host)) throw new Error('Invalid production MySQL settings')
  if (socketPath && (!isAbsolute(socketPath) || portString || caFile || publicKeyFile)) throw new Error('Invalid MySQL socket settings')
  if (host && !/^[a-zA-Z0-9.-]{1,253}$/.test(host)) throw new Error('Invalid MySQL hostname')
  const port = portString === undefined ? 3306 : Number(portString)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid MySQL port')
  if (host && Boolean(caFile) === Boolean(publicKeyFile)) {
    throw new Error('Expected one MySQL TCP trust configuration')
  }
  if ((caFile && !isAbsolute(caFile)) || (publicKeyFile && !isAbsolute(publicKeyFile))) {
    throw new Error('Expected an absolute MySQL trust file path')
  }
  let serverPublicKey
  if (publicKeyFile) {
    const pem = readFileSync(publicKeyFile, 'utf8')
    if (pem.length > 8192 ||
        !['-----BEGIN PUBLIC KEY-----', '-----BEGIN RSA PUBLIC KEY-----'].some(header => pem.startsWith(header))) {
      throw new Error('Expected a MySQL RSA public key')
    }
    serverPublicKey = createPublicKey(pem)
    if (serverPublicKey.asymmetricKeyType !== 'rsa') throw new Error('Expected a MySQL RSA public key')
  }
  const network = socketPath ? { socketPath } : {
    host: host!, port,
    ...(caFile && { ssl: { ca: readFileSync(caFile), rejectUnauthorized: true, verifyIdentity: true } }),
    ...(serverPublicKey && { serverPublicKey }),
  }
  return {
    ...network, user, password, database, flags: ['-FOUND_ROWS'], allowPublicKeyRetrieval: false, timezone: 'Z', connectTimeout: 5_000,
  }
}

async function verify(connection: Connection) {
  const [[identity]] = await connection.query<RowDataPacket[]>('SELECT VERSION() AS version, CURRENT_USER() AS account')
  if (!identity || !/^8\.4\.\d+(?:[-+._].*)?$/.test(identity.version) ||
      /^root@/i.test(identity.account)) throw new Error('Expected MySQL 8.4 with a dedicated account')
}

export async function connectProductionDatabase(env = process.env): Promise<Connection> {
  const connection = await createConnection(databaseOptions(env))
  try {
    await verify(connection)
    return connection
  } catch (error) {
    connection.destroy()
    throw error
  }
}

export async function openProductionDatabase(env = process.env) {
  const pool = createPool({
    ...databaseOptions(env), connectionLimit: 12, maxIdle: 6, idleTimeout: 30_000, queueLimit: 80,
    enableKeepAlive: true,
  })
  try {
    const connection = await pool.getConnection()
    try { await verify(connection) } finally { connection.release() }
  } catch (error) {
    await pool.end()
    throw error
  }
  return {
    async transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
      const connection = await pool.getConnection()
      try { return await transactionWithConnection(connection, work) }
      finally { connection.release() }
    },
    async verifySchema() {
      const [[policy]] = await pool.query<RowDataPacket[]>(
        `SELECT p.id, r.receipt_claim, w.configuration,
            (SELECT issued_at FROM identity_email_delivery_attempts LIMIT 1) AS email_attempt
          FROM model_cost_policy p JOIN identity_email_delivery_gate g ON g.id = 1
          LEFT JOIN chart_records r ON FALSE LEFT JOIN runtime_workers w ON FALSE WHERE p.id = 1`)
      if (!policy) throw new Error('Missing required schema records')
    },
    close: () => pool.end(),
  }
}
