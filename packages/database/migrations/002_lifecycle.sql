CREATE TABLE IF NOT EXISTS login_grants (
  digest CHAR(64) PRIMARY KEY,
  parent_digest CHAR(64) NOT NULL,
  expires BIGINT NOT NULL,
  INDEX login_family (parent_digest),
  INDEX expiry (expires),
  FOREIGN KEY (digest) REFERENCES credentials(digest) ON DELETE CASCADE
);
INSERT IGNORE INTO login_grants (digest,parent_digest,expires)
  SELECT digest,digest,(UNIX_TIMESTAMP()+604800)*1000 FROM credentials WHERE agent_id IS NULL;
