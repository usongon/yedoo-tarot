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
