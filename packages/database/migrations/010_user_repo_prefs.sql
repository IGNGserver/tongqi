CREATE TABLE IF NOT EXISTS user_repo_prefs (
  user_id CHAR(36) NOT NULL,
  project_id CHAR(36) NOT NULL,
  pinned TINYINT(1) NOT NULL DEFAULT 0,
  remark VARCHAR(120) NOT NULL DEFAULT '',
  updated_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, project_id),
  INDEX ix_user_repo_prefs_user_pinned (user_id, pinned, updated_at),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB;
