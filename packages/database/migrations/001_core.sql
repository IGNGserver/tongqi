CREATE TABLE IF NOT EXISTS users (
  id CHAR(36) PRIMARY KEY,
  username VARCHAR(40) UNIQUE NOT NULL,
  password_hash CHAR(128) NOT NULL,
  salt CHAR(32) NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id CHAR(36) PRIMARY KEY,
  name VARCHAR(200) NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  project_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  role ENUM('owner','admin','developer','observer') NOT NULL,
  PRIMARY KEY (project_id,user_id),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS repos (
  project_id CHAR(36) NOT NULL,
  repo VARCHAR(160) NOT NULL,
  PRIMARY KEY (project_id,repo),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);
CREATE TABLE IF NOT EXISTS agents (
  project_id CHAR(36) NOT NULL,
  id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  device VARCHAR(200) NOT NULL,
  harness VARCHAR(200) NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (project_id,id),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS sessions (
  project_id CHAR(36) NOT NULL,
  id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  agent_id CHAR(36),
  device VARCHAR(200) NOT NULL,
  harness VARCHAR(200) NOT NULL,
  seen BIGINT NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (project_id,id),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (project_id,agent_id) REFERENCES agents(project_id,id)
);
CREATE TABLE IF NOT EXISTS credentials (
  digest CHAR(64) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  project_id CHAR(36),
  agent_id CHAR(36),
  session_id CHAR(36),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (project_id,agent_id) REFERENCES agents(project_id,id),
  FOREIGN KEY (project_id,session_id) REFERENCES sessions(project_id,id)
);
CREATE TABLE IF NOT EXISTS tasks (
  project_id CHAR(36) NOT NULL,
  id CHAR(36) NOT NULL,
  session_id CHAR(36),
  body JSON NOT NULL,
  PRIMARY KEY (project_id,id),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (project_id,session_id) REFERENCES sessions(project_id,id)
);
CREATE TABLE IF NOT EXISTS contracts (
  project_id CHAR(36) NOT NULL,
  resource VARCHAR(200) COLLATE utf8mb4_bin NOT NULL,
  task_id CHAR(36) NOT NULL,
  body JSON NOT NULL,
  PRIMARY KEY (project_id,resource),
  FOREIGN KEY (project_id,task_id) REFERENCES tasks(project_id,id)
);
CREATE TABLE IF NOT EXISTS events (
  seq BIGINT AUTO_INCREMENT PRIMARY KEY,
  project_id CHAR(36) NOT NULL,
  sent_at BIGINT NOT NULL,
  operation VARCHAR(64) NOT NULL,
  user_id CHAR(36) NOT NULL,
  session_id CHAR(36),
  subject VARCHAR(200) NOT NULL,
  recipient CHAR(36),
  message JSON,
  INDEX stream (project_id,seq),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (project_id,session_id) REFERENCES sessions(project_id,id),
  FOREIGN KEY (project_id,recipient) REFERENCES sessions(project_id,id)
);
CREATE TABLE IF NOT EXISTS receipts (
  project_id CHAR(36) NOT NULL,
  digest CHAR(64) NOT NULL,
  request_id CHAR(36) NOT NULL,
  fingerprint CHAR(64) NOT NULL,
  response JSON NOT NULL,
  PRIMARY KEY (project_id,digest,request_id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);
