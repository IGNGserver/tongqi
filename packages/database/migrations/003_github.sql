CREATE TABLE IF NOT EXISTS github_hooks (
  id CHAR(36) PRIMARY KEY,
  project_id CHAR(36) NOT NULL,
  repo VARCHAR(160) NOT NULL,
  owner_id CHAR(36) NOT NULL,
  UNIQUE (project_id,repo),
  FOREIGN KEY (project_id,repo) REFERENCES repos(project_id,repo),
  FOREIGN KEY (owner_id) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS github_deliveries (
  hook_id CHAR(36) NOT NULL,
  delivery VARCHAR(80) NOT NULL,
  fingerprint CHAR(64) NOT NULL,
  PRIMARY KEY (hook_id,delivery),
  UNIQUE (hook_id,fingerprint),
  FOREIGN KEY (hook_id) REFERENCES github_hooks(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS github_pulls (
  project_id CHAR(36) NOT NULL,
  repo VARCHAR(160) NOT NULL,
  pr BIGINT NOT NULL,
  branch VARCHAR(200) NOT NULL,
  target VARCHAR(200) NOT NULL,
  sha CHAR(40) NOT NULL,
  state ENUM('open','closed','merged') NOT NULL,
  updated BIGINT NOT NULL,
  PRIMARY KEY (project_id,repo,pr),
  FOREIGN KEY (project_id,repo) REFERENCES repos(project_id,repo)
);
CREATE TABLE IF NOT EXISTS github_checks (
  project_id CHAR(36) NOT NULL,
  repo VARCHAR(160) NOT NULL,
  sha CHAR(40) NOT NULL,
  source CHAR(64) NOT NULL,
  status ENUM('pending','passed','failed') NOT NULL,
  updated BIGINT NOT NULL,
  run_id BIGINT NOT NULL,
  PRIMARY KEY (project_id,repo,sha,source),
  FOREIGN KEY (project_id,repo) REFERENCES repos(project_id,repo)
);
