CREATE TABLE IF NOT EXISTS runtime_workers (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  configuration CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  KEY runtime_worker_config (configuration, expires_at),
  KEY runtime_worker_expiry (expires_at)
) ENGINE=InnoDB
