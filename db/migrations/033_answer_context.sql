-- 回答上下文。
-- 记录每轮回答时的 shown 进度与 corrects 引用，让回复/更正可以按历史版本还原。

CREATE TABLE IF NOT EXISTS table_answer_context (
  reading_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  revision INT UNSIGNED NOT NULL,
  shown TINYINT UNSIGNED,
  corrects CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
  PRIMARY KEY (reading_id, revision),
  FOREIGN KEY (reading_id, revision) REFERENCES table_reading_turns(reading_id, revision) ON DELETE CASCADE
) ENGINE=InnoDB;
