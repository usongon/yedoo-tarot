-- 身份与授权锚点。
-- actors 是隐私主体；actor_sessions 只存 cookie token 的摘要；actor_resources 保存资源所有权与乐观版本，是 assertOwner / updateResource 的依据。

CREATE TABLE IF NOT EXISTS actors (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  kind ENUM('guest', 'account') NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS actor_sessions (
  digest BINARY(32) PRIMARY KEY,
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  FOREIGN KEY (actor_id) REFERENCES actors(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS actor_resources (
  kind ENUM('session', 'reading', 'job', 'chart') NOT NULL,
  id VARBINARY(128) NOT NULL,
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version INT UNSIGNED NOT NULL,
  deleted BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (kind, id),
  FOREIGN KEY (actor_id) REFERENCES actors(id)
) ENGINE=InnoDB;
