CREATE TABLE IF NOT EXISTS hub_setup (
  singleton TINYINT PRIMARY KEY,
  stage ENUM('empty','external','pending','expired','installed') NOT NULL,
  sealed TEXT,
  pending_until BIGINT,
  origin VARCHAR(512),
  operator_tag CHAR(64),
  binding CHAR(64),
  expires BIGINT,
  nonce CHAR(64),
  deadline BIGINT
);
INSERT IGNORE INTO hub_setup (singleton,stage) VALUES (1,'empty');
