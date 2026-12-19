CREATE TABLE IF NOT EXISTS github_users (
  github_id BIGINT PRIMARY KEY,
  user_id CHAR(36) NOT NULL UNIQUE,
  login VARCHAR(100),
  active BOOLEAN NOT NULL DEFAULT FALSE,
  FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS github_projects (
  repo_id BIGINT PRIMARY KEY,
  project_id CHAR(36) NOT NULL UNIQUE,
  app_id BIGINT NOT NULL,
  installation_id BIGINT NOT NULL,
  account_id BIGINT NOT NULL,
  repo VARCHAR(160) NOT NULL,
  status ENUM('active','paused','transfer') NOT NULL,
  checked_at BIGINT NOT NULL DEFAULT 0,
  pending_owner BIGINT,
  INDEX installation (app_id,installation_id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);
CREATE TABLE IF NOT EXISTS github_login_states (
  nonce CHAR(64) PRIMARY KEY,
  binding CHAR(64) NOT NULL,
  expires BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS github_hub_admin (
  singleton TINYINT PRIMARY KEY,
  github_id BIGINT NOT NULL,
  FOREIGN KEY (github_id) REFERENCES github_users(github_id)
);
CREATE TABLE IF NOT EXISTS github_audit (
  seq BIGINT AUTO_INCREMENT PRIMARY KEY,
  sent_at BIGINT NOT NULL,
  operation VARCHAR(64) NOT NULL,
  project_id CHAR(36),
  user_id CHAR(36),
  detail VARCHAR(255) NOT NULL
);
CREATE TABLE IF NOT EXISTS github_directory (
  singleton TINYINT PRIMARY KEY,
  revision BIGINT NOT NULL
);
INSERT IGNORE INTO github_directory VALUES (1,0);
CREATE TABLE IF NOT EXISTS github_directory_deliveries (
  app_id BIGINT NOT NULL,
  delivery VARCHAR(80) NOT NULL,
  fingerprint CHAR(64) NOT NULL,
  PRIMARY KEY (app_id,delivery)
);
CREATE TABLE IF NOT EXISTS github_cli_codes (
  digest CHAR(64) PRIMARY KEY,
  parent_digest CHAR(64) NOT NULL,
  expires BIGINT NOT NULL,
  FOREIGN KEY (parent_digest) REFERENCES credentials(digest) ON DELETE CASCADE
);
DELETE FROM credentials WHERE agent_id IS NULL;
UPDATE users SET password_hash='',salt='';
INSERT IGNORE INTO github_projects (repo_id,project_id,app_id,installation_id,account_id,repo,status)
SELECT l.repo_id,l.project_id,l.app_id,l.installation_id,l.account_id,l.repo,'paused'
FROM github_app_links l WHERE (SELECT COUNT(*) FROM repos r WHERE r.project_id=l.project_id)=1
AND (SELECT COUNT(*) FROM github_app_links x WHERE x.repo_id=l.repo_id)=1;
