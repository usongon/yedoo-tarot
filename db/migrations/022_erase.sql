-- 擦除证明与墓碑。
-- erasure_markers 防重建；erasure_commands 保存同请求可重放回执；erased_command_keys 记录退休的幂等键；两张映射表把 reading/session/daily 关联进擦除范围。

CREATE TABLE IF NOT EXISTS erasure_markers (
  -- 运行时迁移还会把 'chart' 加入 kind；墓碑保存删除时的版本，detached 表示仅断开引用、不删正文。
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind ENUM('session', 'reading', 'journal', 'memory') NOT NULL,
  id VARBINARY(128) NOT NULL,
  version INT UNSIGNED NOT NULL,
  detached BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (actor_id, kind, id),
  FOREIGN KEY (actor_id) REFERENCES actors(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS erasure_commands (
  -- 同一幂等键只对应一个请求摘要；请求体变化必须 409，而不是覆盖上一条回执。
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  key_digest BINARY(32) NOT NULL,
  request_digest BINARY(32) NOT NULL,
  receipt JSON NOT NULL,
  PRIMARY KEY (actor_id, key_digest),
  FOREIGN KEY (actor_id) REFERENCES actors(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS erased_command_keys (
  -- 用户擦除后，旧命令 key 被退休，防止重放旧请求把已删除内容重新写回。
  actor VARBINARY(255) NOT NULL,
  action VARBINARY(255) NOT NULL,
  key_digest BINARY(32) NOT NULL,
  PRIMARY KEY (actor, action, key_digest)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS erasure_reading_sessions (
  -- 删除 session 时需要找到其关联 reading；反向查找用 session_id 索引。
  reading_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  session_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  INDEX (session_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS erasure_daily_readings (
  -- 每日一牌撤回必须知道当天对应的内部 reading；随 daily_claims 级联删除。
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  shanghai_day CHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reading_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (actor_id, shanghai_day),
  FOREIGN KEY (actor_id, shanghai_day) REFERENCES daily_claims(actor_id, shanghai_day) ON DELETE CASCADE
) ENGINE=InnoDB;
