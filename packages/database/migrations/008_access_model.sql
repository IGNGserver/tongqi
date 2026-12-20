CREATE TABLE IF NOT EXISTS hub_access_settings (
  singleton TINYINT PRIMARY KEY,
  hub_access_mode ENUM('public','approval','private') NOT NULL,
  onboarding_complete BOOLEAN NOT NULL DEFAULT FALSE,
  top_level JSON NULL,
  policy_epoch BIGINT NOT NULL DEFAULT 0,
  legacy_fallback_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  schema_phase ENUM('dual_read','new_only','rolled_back') NOT NULL DEFAULT 'dual_read',
  updated_at BIGINT NOT NULL,
  updated_by CHAR(36) NULL,
  CONSTRAINT chk_hub_access_singleton CHECK (singleton=1),
  FOREIGN KEY (updated_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS hub_members (
  user_id CHAR(36) PRIMARY KEY,
  role ENUM('guest','user','hub_admin','owner') NOT NULL DEFAULT 'guest',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  explicit_role BOOLEAN NOT NULL DEFAULT TRUE,
  last_login_at BIGINT NULL,
  owner_guard TINYINT GENERATED ALWAYS AS
    (CASE WHEN role='owner' THEN 1 ELSE NULL END) STORED,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  CONSTRAINT chk_owner_enabled CHECK (role<>'owner' OR enabled=TRUE),
  UNIQUE KEY uq_hub_single_owner (owner_guard),
  INDEX ix_hub_members_role_enabled (role,enabled),
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS hub_owner_guard (
  singleton TINYINT PRIMARY KEY,
  CONSTRAINT chk_guard_singleton CHECK (singleton=1),
  FOREIGN KEY (singleton) REFERENCES hub_members(owner_guard)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS hub_access_receipts (
  user_id CHAR(36) NOT NULL,
  request_id CHAR(36) NOT NULL,
  fingerprint CHAR(64) NOT NULL,
  response JSON NOT NULL,
  PRIMARY KEY (user_id,request_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS repo_access_policies (
  project_id CHAR(36) PRIMARY KEY,
  min_role ENUM('whitelist_only','guest','user','hub_admin','owner') NOT NULL DEFAULT 'user',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  updated_by CHAR(36) NULL,
  INDEX ix_repo_policy_min_role (min_role),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
  FOREIGN KEY (updated_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS repo_access_entries (
  project_id CHAR(36) NOT NULL,
  github_id BIGINT UNSIGNED NOT NULL,
  list_kind ENUM('whitelist','blacklist') NOT NULL,
  user_id CHAR(36) NULL,
  created_at BIGINT NOT NULL,
  created_by CHAR(36) NULL,
  PRIMARY KEY (project_id,github_id,list_kind),
  INDEX ix_repo_entries_kind (project_id,list_kind,github_id),
  INDEX ix_repo_entries_user (user_id),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS hub_mcp_tokens (
  token_id CHAR(36) PRIMARY KEY,
  digest CHAR(64) NOT NULL UNIQUE,
  user_id CHAR(36) NOT NULL,
  scope ENUM('user','repo') NOT NULL,
  project_id CHAR(36) NULL,
  label VARCHAR(120) NOT NULL,
  created_at BIGINT NOT NULL,
  last_used_at BIGINT NULL,
  expires_at BIGINT NULL,
  revoked_at BIGINT NULL,
  generation BIGINT NOT NULL DEFAULT 0,
  INDEX ix_mcp_user (user_id,revoked_at),
  INDEX ix_mcp_repo (project_id,revoked_at),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
  CONSTRAINT chk_mcp_scope_project CHECK (
    (scope='user' AND project_id IS NULL) OR (scope='repo' AND project_id IS NOT NULL)
  )
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS hub_access_audit (
  seq BIGINT AUTO_INCREMENT PRIMARY KEY,
  sent_at BIGINT NOT NULL,
  actor_user_id CHAR(36) NULL,
  operation VARCHAR(64) NOT NULL,
  project_id CHAR(36) NULL,
  subject_user_id CHAR(36) NULL,
  subject_github_id BIGINT UNSIGNED NULL,
  detail JSON NOT NULL,
  INDEX ix_access_audit_time (sent_at,seq),
  INDEX ix_access_audit_project (project_id,seq),
  INDEX ix_access_audit_acl (project_id,subject_github_id,operation),
  INDEX ix_access_audit_operation (operation,seq),
  FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL,
  FOREIGN KEY (subject_user_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;

INSERT INTO hub_access_settings
  (singleton,hub_access_mode,onboarding_complete,updated_at)
SELECT 1,'approval',
       EXISTS (SELECT 1 FROM users)
       OR EXISTS (SELECT 1 FROM projects)
       OR EXISTS (SELECT 1 FROM github_hub_admin)
       OR EXISTS (SELECT 1 FROM hub_users)
       OR EXISTS (SELECT 1 FROM hub_repositories),
       :now
WHERE NOT EXISTS (SELECT 1 FROM hub_access_settings WHERE singleton=1);

-- transactional backfill
INSERT INTO hub_members(user_id,role,enabled,created_at,updated_at)
SELECT gu.user_id,'owner',TRUE,:now,:now
FROM github_hub_admin ha JOIN github_users gu ON gu.github_id=ha.github_id
WHERE NOT EXISTS (SELECT 1 FROM hub_members m WHERE m.user_id=gu.user_id);

INSERT INTO hub_owner_guard(singleton)
SELECT owner_guard FROM hub_members WHERE owner_guard=1
  AND NOT EXISTS (SELECT 1 FROM hub_owner_guard WHERE singleton=1);

INSERT INTO hub_members(user_id,role,explicit_role,enabled,created_at,updated_at)
SELECT gu.user_id,
       CASE WHEN hm.user_id IS NULL THEN 'guest' ELSE 'user' END,
       FALSE,TRUE,:now,:now
FROM github_users gu
LEFT JOIN (
  SELECT DISTINCT gu2.user_id
  FROM github_users gu2 JOIN hub_users hu ON hu.github_id=gu2.github_id
) hm ON hm.user_id=gu.user_id
WHERE NOT EXISTS (SELECT 1 FROM hub_members m WHERE m.user_id=gu.user_id);

INSERT INTO repo_access_policies(project_id,min_role,created_at,updated_at)
SELECT gp.project_id,'whitelist_only',:now,:now
FROM github_projects gp JOIN hub_repositories hr
  ON hr.app_id=gp.app_id AND hr.repo_id=gp.repo_id
  AND hr.account_id=gp.account_id AND hr.installation_id=gp.installation_id
WHERE NOT EXISTS (SELECT 1 FROM repo_access_policies rp WHERE rp.project_id=gp.project_id);

INSERT INTO repo_access_entries(project_id,github_id,list_kind,user_id,created_at)
SELECT gp.project_id,hp.github_id,'whitelist',gu.user_id,:now
FROM github_projects gp
JOIN hub_repositories hr ON hr.app_id=gp.app_id AND hr.repo_id=gp.repo_id
  AND hr.account_id=gp.account_id AND hr.installation_id=gp.installation_id
JOIN hub_proofs hp ON hp.app_id=gp.app_id AND hp.repo_id=gp.repo_id
  AND hp.account_id=gp.account_id
JOIN hub_users hu ON hu.github_id=hp.github_id AND hu.account_id=gp.account_id
LEFT JOIN github_users gu ON gu.github_id=hp.github_id
WHERE hp.expires > :now
  AND NOT EXISTS (
    SELECT 1 FROM repo_access_entries e
    WHERE e.project_id=gp.project_id AND e.github_id=hp.github_id AND e.list_kind='whitelist'
  )
  AND NOT EXISTS (
    SELECT 1 FROM hub_access_audit a
    WHERE a.project_id=gp.project_id AND a.subject_github_id=hp.github_id
      AND a.operation='repo.whitelist.remove'
  );
