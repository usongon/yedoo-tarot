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
