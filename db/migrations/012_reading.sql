-- 实时 reading 与回合。
-- table_readings 保存全量快照和 shown/revision；table_reading_turns 记录每轮用户回答与 reply_to；对外投影只暴露已翻开的牌。

CREATE TABLE IF NOT EXISTS table_readings (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  session_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  snapshot JSON NOT NULL,
  group_ends JSON NOT NULL,
  shown TINYINT UNSIGNED NOT NULL,
  revision INT UNSIGNED NOT NULL,
  current_turn CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  final_requested BOOLEAN NOT NULL,
  expires_ms BIGINT UNSIGNED NOT NULL,
  INDEX (expires_ms),
  FOREIGN KEY (session_id) REFERENCES table_sessions(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS table_reading_turns (
  reading_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  revision INT UNSIGNED NOT NULL,
  expected_turn CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reply_to CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
  answer TEXT,
  PRIMARY KEY (reading_id, revision),
  FOREIGN KEY (reading_id) REFERENCES table_readings(id) ON DELETE CASCADE
) ENGINE=InnoDB;
