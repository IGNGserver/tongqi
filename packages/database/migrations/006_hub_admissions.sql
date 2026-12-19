CREATE TABLE IF NOT EXISTS hub_users (
  github_id BIGINT NOT NULL,
  account_id BIGINT NOT NULL,
  PRIMARY KEY (github_id,account_id)
);
CREATE TABLE IF NOT EXISTS hub_repositories (
  app_id BIGINT NOT NULL,
  repo_id BIGINT NOT NULL,
  installation_id BIGINT NOT NULL,
  scan_id BIGINT NOT NULL DEFAULT 0,
  account_id BIGINT NOT NULL,
  PRIMARY KEY (app_id,repo_id),
  INDEX approved_installations (app_id,installation_id,account_id)
);
CREATE TABLE IF NOT EXISTS hub_proofs (
  github_id BIGINT NOT NULL,
  account_id BIGINT NOT NULL,
  app_id BIGINT NOT NULL,
  repo_id BIGINT NOT NULL,
  expires BIGINT NOT NULL,
  PRIMARY KEY (github_id,app_id,repo_id),
  FOREIGN KEY (github_id,account_id) REFERENCES hub_users(github_id,account_id) ON DELETE CASCADE,
  FOREIGN KEY (app_id,repo_id) REFERENCES hub_repositories(app_id,repo_id) ON DELETE CASCADE
);
UPDATE github_projects SET status='paused',checked_at=0 WHERE status='active';
UPDATE github_users SET active=0;
UPDATE agents SET revoked=1;
UPDATE sessions SET revoked=1;
UPDATE tasks SET session_id=NULL WHERE body->>'$.progress'<>'finished';
DELETE FROM github_login_states;
DELETE FROM credentials;
CREATE TABLE IF NOT EXISTS hub_policy (
  singleton TINYINT PRIMARY KEY,
  epoch BIGINT NOT NULL
);
INSERT IGNORE INTO hub_policy VALUES (1,0);
