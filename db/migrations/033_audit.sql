-- 管理审计与调用计量。
-- admin_audit 保存管理员动作与变更摘要；attempt_metering 按 attempt 记录 provider/model/价格版本与 token 用量，不保存 prompt 或回答正文。

CREATE TABLE IF NOT EXISTS admin_audit (
 id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
 actor_id CHAR(36) NOT NULL,
 action ENUM('issue','disable','budget') NOT NULL,
 target VARCHAR(128) NOT NULL,
 changes JSON NOT NULL,
 occurred_at DATETIME(6) NOT NULL
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS attempt_metering (
 attempt_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 purpose ENUM('initial','group','final','follow_up') NOT NULL,
 provider ENUM('bailian','deepseek'),
 model ENUM('qwen4-max','deepseek-flash','deepseek-v4-pro'),
 price_version VARCHAR(64),
 queued_at DATETIME(6) NOT NULL,
 finished_at DATETIME(6),
 input_tokens BIGINT UNSIGNED,
 output_tokens BIGINT UNSIGNED,
 cached_tokens BIGINT UNSIGNED,
 FOREIGN KEY (attempt_id) REFERENCES model_cost_attempts(id)
) ENGINE=InnoDB;
