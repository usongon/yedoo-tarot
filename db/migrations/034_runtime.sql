-- Worker 存活心跳。
-- 启用模型的生产 Worker 每隔约 5 秒续期一次，心跳有效期为 15 秒。API 只匹配相同配置的有效心跳。

CREATE TABLE IF NOT EXISTS runtime_workers (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  configuration CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  KEY runtime_worker_config (configuration, expires_at),
  KEY runtime_worker_expiry (expires_at)
) ENGINE=InnoDB
