-- 游客分支命盘的临时提升提案。
-- chart_branch_proposals 让未保存的 fork 以收据形式向原盘迁移，过期或消费后删除。

CREATE TABLE IF NOT EXISTS chart_branch_proposals (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version INT UNSIGNED NOT NULL,
  copy_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  copy_version INT UNSIGNED NOT NULL,
  digest BINARY(32) NOT NULL,
  expires_ms BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (id, version),
  INDEX (expires_ms),
  FOREIGN KEY (id) REFERENCES chart_records(id) ON DELETE CASCADE,
  FOREIGN KEY (copy_id) REFERENCES chart_records(id) ON DELETE CASCADE
) ENGINE=InnoDB;
