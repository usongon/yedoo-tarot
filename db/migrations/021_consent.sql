-- 手记、记忆与引用授权。
-- privacy_sources 保存 journal/memory 源（body NULL 即擦除墓碑）；privacy_turns 保存一轮内已确认的引用授权；privacy_events 跟踪每次 memory 使用与可见性。

CREATE TABLE IF NOT EXISTS privacy_sources (
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind ENUM('journal', 'memory', 'local-journal') NOT NULL,
  id VARBINARY(128) NOT NULL,
  version INT UNSIGNED NOT NULL,
  body JSON NULL,
  consumed BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (actor_id, kind, id),
  FOREIGN KEY (actor_id) REFERENCES actors(id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS privacy_turns (
  reading_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  turn_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  quotes JSON NOT NULL,
  grant_revision INT UNSIGNED NOT NULL DEFAULT 0,
  grant_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL UNIQUE,
  expires_ms BIGINT UNSIGNED NOT NULL,
  paused BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (reading_id, turn_id),
  FOREIGN KEY (reading_id) REFERENCES table_readings(id) ON DELETE CASCADE
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS privacy_events (
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  reading_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  turn_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reading_version INT UNSIGNED NOT NULL,
  memory_id VARBINARY(128) NOT NULL,
  source_version INT UNSIGNED NOT NULL,
  visible BOOLEAN NOT NULL DEFAULT FALSE,
  acknowledged BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE KEY (reading_id, turn_id, memory_id, source_version),
  INDEX (actor_id, memory_id, source_version),
  FOREIGN KEY (actor_id) REFERENCES actors(id)
) ENGINE=InnoDB;
