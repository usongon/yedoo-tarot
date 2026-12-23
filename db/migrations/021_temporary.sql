-- 临时副本与每日领取命令。
-- history_private 标记不归档的 reading；history_shuffle_alias 关联恢复出来的 session；history_temporary 记录 fork 来源；daily_claim_commands 保证每日领取幂等。

CREATE TABLE IF NOT EXISTS history_private (
  reading_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS history_shuffle_alias (
  session_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  shuffle_session_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  FOREIGN KEY (session_id) REFERENCES table_sessions(id) ON DELETE CASCADE
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS history_temporary (
  reading_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  source_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_version INT UNSIGNED NOT NULL,
  guest_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  INDEX (source_id, source_version)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS daily_claim_commands (
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  shanghai_day CHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  key_digest BINARY(32) NOT NULL,
  request_digest BINARY(32) NOT NULL,
  PRIMARY KEY (actor_id, shanghai_day, key_digest),
  FOREIGN KEY (actor_id, shanghai_day) REFERENCES daily_claims(actor_id, shanghai_day) ON DELETE CASCADE
) ENGINE=InnoDB;
