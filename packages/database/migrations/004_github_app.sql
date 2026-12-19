CREATE TABLE IF NOT EXISTS github_app_states (
  nonce CHAR(64) PRIMARY KEY,
  digest CHAR(64) NOT NULL,
  project_id CHAR(36) NOT NULL,
  repo VARCHAR(160) NOT NULL,
  expires BIGINT NOT NULL,
  UNIQUE (digest,project_id,repo),
  FOREIGN KEY (digest) REFERENCES credentials(digest) ON DELETE CASCADE,
  FOREIGN KEY (project_id,repo) REFERENCES repos(project_id,repo)
);
CREATE TABLE IF NOT EXISTS github_app_links (
  id CHAR(36) PRIMARY KEY,
  project_id CHAR(36) NOT NULL,
  repo VARCHAR(160) NOT NULL,
  owner_id CHAR(36) NOT NULL,
  app_id BIGINT NOT NULL,
  installation_id BIGINT NOT NULL,
  account_id BIGINT NOT NULL,
  repo_id BIGINT NOT NULL,
  github_user BIGINT NOT NULL,
  github_login VARCHAR(100) NOT NULL,
  synced BIGINT,
  revision BIGINT NOT NULL DEFAULT 0,
  UNIQUE (project_id,repo),
  INDEX app_routing (app_id,installation_id,repo_id),
  FOREIGN KEY (project_id,repo) REFERENCES repos(project_id,repo),
  FOREIGN KEY (owner_id) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS github_app_deliveries (
  link_id CHAR(36) NOT NULL,
  delivery VARCHAR(80) NOT NULL,
  fingerprint CHAR(64) NOT NULL,
  PRIMARY KEY (link_id,delivery),
  UNIQUE (link_id,fingerprint),
  FOREIGN KEY (link_id) REFERENCES github_app_links(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS github_app_pulls (
  link_id CHAR(36) NOT NULL,
  repo VARCHAR(160) NOT NULL,
  pr BIGINT NOT NULL,
  branch VARCHAR(200) NOT NULL,
  target VARCHAR(200) NOT NULL,
  sha CHAR(40) NOT NULL,
  state ENUM('open','closed','merged') NOT NULL,
  updated BIGINT NOT NULL,
  PRIMARY KEY (link_id,repo,pr),
  FOREIGN KEY (link_id) REFERENCES github_app_links(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS github_app_checks (
  link_id CHAR(36) NOT NULL,
  repo VARCHAR(160) NOT NULL,
  sha CHAR(40) NOT NULL,
  source CHAR(64) NOT NULL,
  status ENUM('pending','passed','failed','unknown') NOT NULL,
  updated BIGINT NOT NULL,
  run_id BIGINT NOT NULL,
  PRIMARY KEY (link_id,repo,sha,source),
  FOREIGN KEY (link_id) REFERENCES github_app_links(id) ON DELETE CASCADE
);
