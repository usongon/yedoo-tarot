-- 每日一牌状态与撤回命令。
-- daily_claims 每个 actor 每个上海日一行；daily_clear_commands 记录撤回幂等摘要；旧日数据由 cleanup 删除。

CREATE TABLE IF NOT EXISTS daily_claims (
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  shanghai_day CHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reading_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
  face JSON,
  PRIMARY KEY (actor_id, shanghai_day),
  INDEX (shanghai_day),
  FOREIGN KEY (actor_id) REFERENCES actors(id),
  FOREIGN KEY (reading_id) REFERENCES table_readings(id) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS daily_clear_commands (
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  shanghai_day CHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  key_digest BINARY(32) NOT NULL,
  request_digest BINARY(32) NOT NULL,
  PRIMARY KEY (actor_id, shanghai_day, key_digest),
  FOREIGN KEY (actor_id, shanghai_day) REFERENCES daily_claims(actor_id, shanghai_day) ON DELETE CASCADE
) ENGINE=InnoDB;
