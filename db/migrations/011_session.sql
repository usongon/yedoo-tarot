-- 牌桌 session。
-- 只保存洗牌所需的版本、牌阵、问题、标签、过期时间与已创建 reading 的链接；牌序不落库，selectionIds 由服务端密钥与 sessionId 重算。

CREATE TABLE IF NOT EXISTS table_sessions (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  key_version VARBINARY(64) NOT NULL,
  deck_version TEXT NOT NULL,
  meaning_version TEXT NOT NULL,
  image_manifest_version TEXT NOT NULL,
  spread_id VARCHAR(16) NOT NULL,
  spread_version TEXT NOT NULL,
  question TEXT,
  labels JSON NOT NULL,
  expires_ms BIGINT UNSIGNED NOT NULL,
  replaced BOOLEAN NOT NULL DEFAULT FALSE,
  reading_id VARBINARY(128)
) ENGINE=InnoDB;
