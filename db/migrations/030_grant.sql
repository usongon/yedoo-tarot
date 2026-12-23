-- 体验码与管理员。
-- grant_admins 标注可管理授权码的 actor；model_grants 只存代码摘要和尾号、归属、额度与生命周期，不存明文体验码。

CREATE TABLE IF NOT EXISTS grant_admins (
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  FOREIGN KEY (actor_id) REFERENCES actors(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS model_grants (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  code_digest BINARY(32) NOT NULL UNIQUE,
  code_tail CHAR(6) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
  batch_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin,
  issued_by CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  issued_at DATETIME(6) NOT NULL,
  redeemed_at DATETIME(6),
  expires_at DATETIME(6) NOT NULL,
  disabled_at DATETIME(6),
  disabled_by CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
  call_limit INT UNSIGNED NOT NULL,
  remaining INT UNSIGNED NOT NULL,
  follow_up_limit INT UNSIGNED NOT NULL,
  follow_up_remaining INT UNSIGNED NOT NULL,
  KEY grant_owner (actor_id, disabled_at, expires_at),
  KEY grant_batch (batch_id),
  FOREIGN KEY (actor_id) REFERENCES actors(id),
  FOREIGN KEY (issued_by) REFERENCES actors(id),
  FOREIGN KEY (disabled_by) REFERENCES actors(id),
  CHECK ((actor_id IS NULL) = (redeemed_at IS NULL)),
  CHECK ((disabled_at IS NULL) = (disabled_by IS NULL)),
  CHECK (remaining <= call_limit AND follow_up_remaining <= follow_up_limit)
) ENGINE=InnoDB;
