CREATE TABLE IF NOT EXISTS identity_email_delivery_gate (
  id TINYINT UNSIGNED PRIMARY KEY CHECK (id = 1)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS identity_email_delivery_attempts (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  issued_at BIGINT UNSIGNED NOT NULL,
  destination_digest BINARY(32) NOT NULL,
  source_digest BINARY(32) NOT NULL,
  KEY email_delivery_expiry (issued_at)
) ENGINE=InnoDB
