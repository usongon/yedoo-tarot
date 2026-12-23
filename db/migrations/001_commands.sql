-- 幂等命令账本。
-- 每个 (actor, action, command_key) 最多一次；digest 校验同键是否同请求，result_id/version 保存可重放结果。
-- 擦除后会由 erased_command_keys 接替，防止旧键重建已删除内容。

CREATE TABLE IF NOT EXISTS commands (
  actor VARBINARY(255) NOT NULL,
  action VARBINARY(255) NOT NULL,
  command_key VARBINARY(255) NOT NULL,
  digest BINARY(32) NOT NULL,
  result_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin,
  result_version INT UNSIGNED,
  PRIMARY KEY (actor, action, command_key),
  CHECK ((result_id IS NULL) = (result_version IS NULL))
) ENGINE = InnoDB;
