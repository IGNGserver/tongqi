// Only these exact tuples may be used for directory reads or project traffic.
// All queries using these joins alias github_projects as g, github_users as u.
export const approvedRepository = `JOIN hub_repositories hr ON hr.app_id=g.app_id
  AND hr.repo_id=g.repo_id AND hr.account_id=g.account_id AND hr.installation_id=g.installation_id`;

export const approvedMember = `${approvedRepository}
  JOIN hub_users hu ON hu.github_id=u.github_id AND hu.account_id=g.account_id
  JOIN hub_proofs hp ON hp.github_id=hu.github_id AND hp.account_id=g.account_id
    AND hp.repo_id=g.repo_id AND hp.app_id=g.app_id`;

export const trustedIdentity = `(EXISTS (SELECT 1 FROM hub_users h WHERE h.github_id=u.github_id)
  OR EXISTS (SELECT 1 FROM github_hub_admin a WHERE a.github_id=u.github_id))`;
