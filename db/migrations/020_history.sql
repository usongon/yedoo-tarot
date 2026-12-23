-- 账号历史与 locked selections。
-- reading_selections 记录选牌位置。history_snapshots 按 (kind, id, version) 保存快照和可选的续读数据。

CREATE TABLE IF NOT EXISTS reading_selections (
  reading_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  positions JSON NOT NULL,
  FOREIGN KEY (reading_id) REFERENCES table_readings(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS history_snapshots (
  kind ENUM('reading', 'chart') NOT NULL,
  id VARBINARY(128) NOT NULL,
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version INT UNSIGNED NOT NULL,
  snapshot JSON NOT NULL,
  continuation JSON,
  PRIMARY KEY (kind, id, version),
  INDEX (actor_id, id, version),
  FOREIGN KEY (actor_id) REFERENCES actors(id)
) ENGINE=InnoDB;
