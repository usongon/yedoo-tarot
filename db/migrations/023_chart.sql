-- 八字命盘与初读收据。
-- chart_records 保存派生 ChartView（不是原始出生输入）、临时过期时间、fork/correction 血缘与 pending_initial；chart_receipt_proposals 为旧表，运行时以 chart_branch_proposals 为准。

CREATE TABLE IF NOT EXISTS chart_records (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  body JSON,
  expires_ms BIGINT UNSIGNED,
  correction_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
  receipt_digest BINARY(32),
  fork_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
  fork_version INT UNSIGNED,
  turn_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  pending_initial BOOLEAN NOT NULL DEFAULT FALSE,
  INDEX (expires_ms),
  INDEX (actor_id, correction_id),
  INDEX (actor_id, fork_id, fork_version),
  FOREIGN KEY (actor_id) REFERENCES actors(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS chart_receipt_proposals (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version INT UNSIGNED NOT NULL,
  digest BINARY(32) NOT NULL,
  expires_ms BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (id, version),
  FOREIGN KEY (id) REFERENCES chart_records(id) ON DELETE CASCADE
) ENGINE=InnoDB;
