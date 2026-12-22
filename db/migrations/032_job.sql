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
  input_body JSON,
  authorized_refs JSON,
  hold_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempt INT UNSIGNED NOT NULL DEFAULT 1,
  attempt_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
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
  live_purpose TINYINT GENERATED ALWAYS AS (IF(disposed, NULL, 1)) VIRTUAL,
  UNIQUE KEY job_purpose (resource_kind, dedupe_resource_id, turn_key, purpose, live_purpose),
  KEY job_input_lookup (actor_id,resource_kind,resource_id,input_digest),
  KEY job_schedule (status, lease_until, created_at, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS interpretation_events (
  job_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempt INT UNSIGNED NOT NULL,
  sequence_number INT UNSIGNED NOT NULL,
  body JSON NOT NULL,
  PRIMARY KEY (job_id, attempt, sequence_number),
  FOREIGN KEY (job_id) REFERENCES interpretation_jobs(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS interpretation_deliveries (
  event_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  job_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempt INT UNSIGNED NOT NULL,
  official BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (event_id,job_id,attempt),
  FOREIGN KEY (event_id) REFERENCES privacy_events(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES interpretation_jobs(id) ON DELETE CASCADE
) ENGINE=InnoDB;
