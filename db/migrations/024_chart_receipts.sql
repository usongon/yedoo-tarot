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
