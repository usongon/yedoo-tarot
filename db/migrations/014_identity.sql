-- 登录目标与验证码挑战。
-- identity_destinations 记录登录目标、账号和冷却时间。挑战记录绑定目标和用途，使用摘要核对验证码。

CREATE TABLE IF NOT EXISTS identity_destinations (
  channel ENUM('email', 'sms') NOT NULL,
  destination VARBINARY(254) NOT NULL,
  account_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
  next_send_at BIGINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (channel, destination),
  UNIQUE KEY account_channel (account_id, channel),
  FOREIGN KEY (account_id) REFERENCES actors(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS identity_challenges (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  channel ENUM('email', 'sms') NOT NULL,
  destination VARBINARY(254) NOT NULL,
  purpose ENUM('login', 'bind-current', 'bind-new') NOT NULL,
  actor_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
  digest BINARY(32) NOT NULL,
  expires_at BIGINT UNSIGNED NOT NULL,
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  inactive BOOLEAN NOT NULL DEFAULT FALSE,
  KEY destination_challenges (channel, destination, inactive),
  FOREIGN KEY (channel, destination) REFERENCES identity_destinations(channel, destination)
) ENGINE=InnoDB;
