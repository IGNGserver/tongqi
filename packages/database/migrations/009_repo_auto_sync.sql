CREATE TABLE IF NOT EXISTS github_repo_collaborators (
  project_id CHAR(36) NOT NULL,
  github_id BIGINT UNSIGNED NOT NULL,
  role ENUM('admin','developer') NOT NULL,
  PRIMARY KEY (project_id, github_id),
  INDEX ix_github_repo_collaborators_github (github_id),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB;
