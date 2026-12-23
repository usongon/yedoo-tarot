/**
 * 按 migrations 清单顺序，在数据库命名锁内执行可重复运行的迁移。
 *
 * 每次运行都检查兼容性补丁并执行建表语句。返回本次判定有变更的文件数。
 */

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { connectLocal, localDatabase } from './client.js'
import { connectProductionDatabase } from './production.js'

export const migrations = ['001_commands.sql', '010_actor.sql', '011_session.sql', '012_reading.sql', '013_daily.sql', '014_identity.sql', '015_claim.sql', '020_history.sql', '021_temporary.sql', '021_consent.sql', '022_erase.sql', '023_chart.sql', '024_chart_receipts.sql', '030_grant.sql', '031_ledger.sql', '032_job.sql', '033_answer_context.sql', '033_audit.sql', '034_runtime.sql', '035_email_delivery_limits.sql'] as const

export async function migrate(config = localDatabase()): Promise<number> {
  const connection = await connectLocal(config)
  try { return await migrateConnection(connection) }
  finally { connection.destroy() }
}

export async function migrateConnection(connection: Connection): Promise<number> {
  const [[lock]] = await connection.query<RowDataPacket[]>(
    "SELECT GET_LOCK(CONCAT('night-ferry:migrate:', DATABASE()), 15) AS acquired")
  if (lock?.acquired !== 1) throw new Error('Could not acquire schema lock')
  try {
    let applied = 0
    for (const migration of migrations) {
      const sql = await readFile(new URL('./migrations/' + migration, import.meta.url), 'utf8')
      let changed = false
      if (migration === '023_chart.sql') {
        const [[column]] = await connection.query<RowDataPacket[]>(`
          SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'erasure_markers' AND COLUMN_NAME = 'kind'
        `)
        if (!String(column?.type).includes("'chart'")) {
          await connection.query("ALTER TABLE erasure_markers MODIFY kind ENUM('session', 'reading', 'journal', 'memory', 'chart') NOT NULL")
          changed = true
        }
        const [[foreignKey]] = await connection.query<RowDataPacket[]>(`
          SELECT CONSTRAINT_NAME AS name FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'privacy_turns' AND REFERENCED_TABLE_NAME = 'table_readings'
        `)
        if (foreignKey) {
          await connection.query('ALTER TABLE privacy_turns DROP FOREIGN KEY ??', [foreignKey.name])
          changed = true
        }
      }
      if (migration === '024_chart_receipts.sql') {
        const [[legacy]] = await connection.query<RowDataPacket[]>(`
          SELECT 1 FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'chart_records' AND COLUMN_NAME = 'receipt_claim'
        `)
        if (!legacy) {
          await connection.query('DELETE FROM chart_receipt_proposals')
          await connection.query('ALTER TABLE chart_records ADD COLUMN receipt_claim JSON')
          changed = true
        }
      }
      for (const statement of sql.split(';').map(part => part.trim()).filter(Boolean)) {
        await connection.query(statement)
        const [warnings] = await connection.query<RowDataPacket[]>('SHOW WARNINGS')
        if (warnings.some(warning => warning.Level !== 'Note' || warning.Code !== 1050)) {
          throw new Error('Unexpected schema migration warning')
        }
        changed ||= warnings.length === 0
      }
      if (migration === '024_chart_receipts.sql') {
        // The new action marks wrapped rows so reruns preserve the same digest and result.
        await connection.beginTransaction()
        try {
          const [updated] = await connection.query<ResultSetHeader>(`
            UPDATE commands
            SET digest = UNHEX(SHA2(CONCAT('night-ferry:chart-create:v2:', HEX(actor), ':',
              HEX('chart.create.v2'), ':', HEX(command_key), ':', HEX(digest)), 256)),
              action = 'chart.create.v2'
            WHERE action = 'chart.create'
          `)
          await connection.query(`
            INSERT INTO erased_command_keys (actor, action, key_digest)
            SELECT legacy.actor, 'chart.create.v2', legacy.key_digest
            FROM erased_command_keys AS legacy WHERE legacy.action = 'chart.create'
            ON DUPLICATE KEY UPDATE key_digest = legacy.key_digest
          `)
          const [retired] = await connection.query<ResultSetHeader>(
            "DELETE FROM erased_command_keys WHERE action = 'chart.create'")
          await connection.commit()
          changed ||= updated.affectedRows > 0 || retired.affectedRows > 0
        } catch (error) {
          await connection.rollback()
          throw error
        }
      }
      if (migration === '031_ledger.sql') {
        const [[resultIndex]] = await connection.query<RowDataPacket[]>(`
          SELECT 1 FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'model_credit_holds'
            AND INDEX_NAME = 'hold_accounted_result' AND SEQ_IN_INDEX = 1
        `)
        if (!resultIndex) {
          await connection.query(`
            ALTER TABLE model_credit_holds ADD UNIQUE KEY hold_accounted_result (resource_kind, resource_id, result_id)
          `)
          changed = true
        }
        const [seeded] = await connection.query<ResultSetHeader>(`
          INSERT INTO model_cost_policy (id) VALUES (1) ON DUPLICATE KEY UPDATE id = id
        `)
        changed ||= seeded.affectedRows > 0
      }
      if (migration === '032_job.sql') {
        const [[generation]] = await connection.query<RowDataPacket[]>(`
          SELECT GENERATION_EXPRESSION AS expression FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'interpretation_jobs' AND COLUMN_NAME = 'live_purpose'
        `)
        // Both legacy schemas may have completed events with a section ID
        // absent from the official result. Repair only missing retained pins.
        const [sections] = await connection.query<ResultSetHeader>(`
          INSERT INTO interpretation_deliveries (event_id,job_id,attempt,official)
          SELECT DISTINCT p.id,j.id,j.attempt,FALSE FROM interpretation_jobs j
          JOIN interpretation_events e ON e.job_id=j.id AND e.attempt=j.attempt
          JOIN JSON_TABLE(e.body,'$.eventIds[*]' COLUMNS (id CHAR(36) PATH '$')) ids
          JOIN privacy_events p ON p.id=ids.id AND p.actor_id=j.actor_id AND p.reading_id=j.resource_id
          LEFT JOIN interpretation_deliveries d ON d.event_id=p.id AND d.job_id=j.id AND d.attempt=j.attempt
          WHERE j.status='complete' AND NOT j.disposed AND j.expires_ms IS NOT NULL
            AND e.body->>'$.type'='section' AND d.event_id IS NULL
          ON DUPLICATE KEY UPDATE official=interpretation_deliveries.official
        `)
        const [visibility] = await connection.query<ResultSetHeader>(`
          UPDATE privacy_events e JOIN interpretation_deliveries d ON d.event_id=e.id
          SET e.visible=FALSE WHERE e.visible AND NOT e.acknowledged AND NOT d.official
        `)
        changed ||= sections.affectedRows > 0 || visibility.affectedRows > 0
        if (String(generation?.expression).includes('purpose')) {
          // Older streams stored emitted IDs in event JSON and could set visible
          // before ACK. Recover those pins before switching the schema marker.
          await connection.query(`
            INSERT INTO interpretation_deliveries (event_id,job_id,attempt,official)
            SELECT p.id,j.id,j.attempt,FALSE FROM interpretation_jobs j
            JOIN interpretation_events e ON e.job_id=j.id AND e.attempt=j.attempt
            JOIN JSON_TABLE(e.body,'$.eventIds[*]' COLUMNS (id CHAR(36) PATH '$')) ids
            JOIN privacy_events p ON p.id=ids.id AND p.actor_id=j.actor_id AND p.reading_id=j.resource_id
            WHERE NOT j.disposed AND j.status IN ('running','reconciling')
            ON DUPLICATE KEY UPDATE official=interpretation_deliveries.official
          `)
          await connection.query(`
            INSERT INTO interpretation_deliveries (event_id,job_id,attempt,official)
            SELECT p.id,j.id,j.attempt,TRUE FROM interpretation_jobs j
            JOIN JSON_TABLE(j.resource_link,'$.eventIds[*]' COLUMNS (id CHAR(36) PATH '$')) ids
            JOIN privacy_events p ON p.id=ids.id AND p.actor_id=j.actor_id AND p.reading_id=j.resource_id
            WHERE NOT j.disposed AND j.status='complete'
            ON DUPLICATE KEY UPDATE official=TRUE
          `)
          await connection.query(`UPDATE privacy_events e JOIN interpretation_deliveries d ON d.event_id=e.id
            SET e.visible=FALSE WHERE NOT e.acknowledged`)
          await connection.query(`ALTER TABLE interpretation_jobs DROP INDEX job_purpose,
            DROP COLUMN live_purpose, ADD COLUMN live_purpose TINYINT GENERATED ALWAYS AS (IF(disposed,NULL,1)) VIRTUAL,
            ADD UNIQUE KEY job_purpose (resource_kind,dedupe_resource_id,turn_key,purpose,live_purpose)`)
          changed = true
        }
      }
      if (migration === '035_email_delivery_limits.sql') {
        const [seeded] = await connection.query<ResultSetHeader>(`
          INSERT INTO identity_email_delivery_gate (id) VALUES (1) ON DUPLICATE KEY UPDATE id = id
        `)
        changed ||= seeded.affectedRows > 0
      }
      if (changed) applied++
    }
    return applied
  } finally {
    await connection.query("DO RELEASE_LOCK(CONCAT('night-ferry:migrate:', DATABASE()))")
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.env.NODE_ENV !== 'production') {
      console.log('Applied migrations:', await migrate())
    } else {
      const connection = await connectProductionDatabase()
      try { console.log('Applied migrations:', await migrateConnection(connection)) }
      finally { connection.destroy() }
    }
  } catch {
    console.error('Migration failed. Check the MySQL 8.4 settings and schema privileges.')
    process.exitCode = 1
  }
}
