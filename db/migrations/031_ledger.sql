-- 成本策略与额度账本。
-- model_cost_policy 单行预算/限流/暂停开关；model_credit_holds 预占额度；model_cost_attempts 记录每次实际派发；model_cost_warnings 记录预算阈值触发。

CREATE TABLE IF NOT EXISTS model_cost_policy (
  id TINYINT UNSIGNED PRIMARY KEY,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  halted BOOLEAN NOT NULL DEFAULT FALSE,
  budget DECIMAL(40, 0) NOT NULL DEFAULT 0,
  warning DECIMAL(40, 0) NOT NULL DEFAULT 0,
  base_quote DECIMAL(30, 0) NOT NULL DEFAULT 0,
  follow_up_quote DECIMAL(30, 0) NOT NULL DEFAULT 0,
  idle_seconds INT UNSIGNED NOT NULL DEFAULT 1800,
  rate_seconds INT UNSIGNED NOT NULL DEFAULT 60,
  actor_limit INT UNSIGNED NOT NULL DEFAULT 0,
  source_limit INT UNSIGNED NOT NULL DEFAULT 0,
  batch_limit INT UNSIGNED NOT NULL DEFAULT 0,
  site_limit INT UNSIGNED NOT NULL DEFAULT 0,
  in_flight_limit INT UNSIGNED NOT NULL DEFAULT 0,
  CHECK (id = 1 AND warning >= 0 AND warning <= budget AND base_quote >= 0 AND follow_up_quote >= 0 AND idle_seconds > 0 AND rate_seconds > 0)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS model_credit_holds (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  grant_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  resource_kind ENUM('reading', 'chart') NOT NULL,
  resource_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  bucket ENUM('base', 'followUp') NOT NULL,
  purpose VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_key BINARY(32) NOT NULL,
  state ENUM('open', 'released', 'completed') NOT NULL,
  live_purpose TINYINT GENERATED ALWAYS AS (IF(state = 'released', NULL, 1)) VIRTUAL,
  slots INT UNSIGNED NOT NULL,
  quote DECIMAL(30, 0) NOT NULL,
  result_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin,
  idle_until DATETIME(6) NOT NULL,
  grant_until DATETIME(6) NOT NULL,
  UNIQUE KEY hold_live_purpose (resource_kind, resource_id, bucket, purpose, live_purpose),
  UNIQUE KEY hold_accounted_result (resource_kind, resource_id, result_id),
  KEY hold_grant (grant_id, bucket, state),
  KEY hold_idle (state, idle_until, id),
  FOREIGN KEY (grant_id) REFERENCES model_grants(id),
  CHECK ((state = 'completed') = (result_id IS NOT NULL)),
  CHECK (state = 'open' OR slots = 0),
  CHECK (quote > 0)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS model_cost_attempts (
  id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  hold_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_key BINARY(32) NOT NULL,
  batch_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin,
  dispatched_at DATETIME(6) NOT NULL,
  status ENUM('dispatched', 'unknown', 'failed', 'succeeded') NOT NULL,
  quote DECIMAL(30, 0) NOT NULL,
  actual DECIMAL(30, 0),
  result_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin,
  KEY attempt_hold (hold_id, status),
  KEY attempt_window (dispatched_at),
  KEY attempt_status (status, id),
  FOREIGN KEY (hold_id) REFERENCES model_credit_holds(id),
  CHECK ((status IN ('failed', 'succeeded')) = (actual IS NOT NULL)),
  CHECK (result_id IS NULL OR status = 'succeeded'),
  CHECK (quote > 0 AND (actual IS NULL OR actual >= 0))
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS model_cost_warnings (
  threshold DECIMAL(40, 0) PRIMARY KEY,
  raised_at DATETIME(6) NOT NULL
) ENGINE=InnoDB;
