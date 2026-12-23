-- 解读任务队列与事件。
-- interpretation_jobs 记录输入、租约与结果，interpretation_events 保存可续传事件，interpretation_deliveries 关联记忆使用事件。

CREATE TABLE IF NOT EXISTS interpretation_jobs (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  resource_kind ENUM('reading','chart') NOT NULL,
  resource_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  dedupe_resource_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  resource_version INT UNSIGNED NOT NULL,
  turn_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  purpose ENUM('group','final','initial','follow_up') NOT NULL,
  input_digest BINARY(32) NOT NULL,
  -- input_body 保存任务输入，作废时可清空。attempt 是尝试次数，attempt_id 关联实际计费尝试。
  input_body JSON,
  authorized_refs JSON,
  hold_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempt INT UNSIGNED NOT NULL DEFAULT 1,
  attempt_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
  -- 尚未确定调用结果时可进入 reconciling，等待核对已派发的尝试。
  -- disposed=1 的任务不再允许发布，但可能还要结算一次迟到账单。
  status ENUM('queued','running','reconciling','complete','failed','cancelled','timed_out') NOT NULL DEFAULT 'queued',
  worker_id VARCHAR(128) CHARACTER SET utf8mb4,
  lease_token CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
  lease_until DATETIME(6),
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  sequence_number INT UNSIGNED NOT NULL DEFAULT 0,
  result JSON,
  resource_link JSON,
  expires_ms BIGINT,
  durable BOOLEAN NOT NULL DEFAULT FALSE,
  disposed BOOLEAN NOT NULL DEFAULT FALSE,
  -- 唯一键按去重资源、回合与用途限制未作废的任务。作废后生成列为 NULL，允许再次入队。
  live_purpose TINYINT GENERATED ALWAYS AS (IF(disposed, NULL, 1)) VIRTUAL,
  UNIQUE KEY job_purpose (resource_kind, dedupe_resource_id, turn_key, purpose, live_purpose),
  KEY job_input_lookup (actor_id,resource_kind,resource_id,input_digest),
  KEY job_schedule (status, lease_until, created_at, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS interpretation_events (
  -- 主键包含 attempt：重试会产生新的序号空间，客户端以 attempt:sequence 续传并忽略旧尝试。
  job_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempt INT UNSIGNED NOT NULL,
  sequence_number INT UNSIGNED NOT NULL,
  body JSON NOT NULL,
  PRIMARY KEY (job_id, attempt, sequence_number),
  FOREIGN KEY (job_id) REFERENCES interpretation_jobs(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS interpretation_deliveries (
  -- official 标记该事件是否进入正式结果。客户端的展示确认另记在 privacy_events.acknowledged。
  event_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  job_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempt INT UNSIGNED NOT NULL,
  official BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (event_id,job_id,attempt),
  FOREIGN KEY (event_id) REFERENCES privacy_events(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES interpretation_jobs(id) ON DELETE CASCADE
) ENGINE=InnoDB;
