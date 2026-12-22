CREATE TABLE IF NOT EXISTS erasure_markers (
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind ENUM('session', 'reading', 'journal', 'memory') NOT NULL,
  id VARBINARY(128) NOT NULL,
  version INT UNSIGNED NOT NULL,
  detached BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (actor_id, kind, id),
  FOREIGN KEY (actor_id) REFERENCES actors(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS erasure_commands (
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  key_digest BINARY(32) NOT NULL,
  request_digest BINARY(32) NOT NULL,
  receipt JSON NOT NULL,
  PRIMARY KEY (actor_id, key_digest),
  FOREIGN KEY (actor_id) REFERENCES actors(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS erased_command_keys (
  actor VARBINARY(255) NOT NULL,
  action VARBINARY(255) NOT NULL,
  key_digest BINARY(32) NOT NULL,
  PRIMARY KEY (actor, action, key_digest)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS erasure_reading_sessions (
  reading_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  session_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  INDEX (session_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS erasure_daily_readings (
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  shanghai_day CHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reading_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (actor_id, shanghai_day),
  FOREIGN KEY (actor_id, shanghai_day) REFERENCES daily_claims(actor_id, shanghai_day) ON DELETE CASCADE
) ENGINE=InnoDB;
