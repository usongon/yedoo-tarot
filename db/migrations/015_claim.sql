-- 游客到账号的领取流程。
-- identity_claims 保存 10 分钟有效的领取证明与命令摘要；identity_claim_reviews 保存 preview 阶段的一次性 review nonce，确认后删除。

CREATE TABLE IF NOT EXISTS identity_claims (
  proof_digest BINARY(32) PRIMARY KEY,
  session_digest BINARY(32) NOT NULL UNIQUE,
  guest_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  account_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  preview_digest BINARY(32) NOT NULL,
  command_digest BINARY(32),
  account_session BINARY(32),
  switch_digest BINARY(32) UNIQUE,
  switch_retry_until DATETIME(6),
  grant_result ENUM('none', 'transferred', 'conflict'),
  expires_at DATETIME(6) NOT NULL,
  FOREIGN KEY (guest_id) REFERENCES actors(id),
  FOREIGN KEY (account_id) REFERENCES actors(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS identity_claim_reviews (
  proof_digest BINARY(32) PRIMARY KEY,
  review_nonce BINARY(32) NOT NULL,
  FOREIGN KEY (proof_digest) REFERENCES identity_claims(proof_digest) ON DELETE CASCADE
) ENGINE=InnoDB;
