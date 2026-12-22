"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Body1,
  Button,
  Caption1,
  Field,
  Input,
  Subtitle2
} from "@fluentui/react-components";
import {
  ArrowSync16Regular,
  LockClosed16Regular,
  Search16Regular,
  Warning20Regular
} from "@fluentui/react-icons";
import {
  ACCESS_MODE_META,
  cutoverSiteMigration,
  getSiteAccessMode,
  getSiteMigration,
  getSiteSettings,
  HUB_ROLE_META,
  HUB_ROLES,
  hubRolePillClass,
  listSiteUsers,
  reconcileSiteMigration,
  rollbackSiteMigration,
  SCHEMA_PHASE_META,
  setSiteAccessMode,
  transferSiteOwnership,
  updateSiteSettings,
  updateSiteUserRole,
  updateSiteUserStatus,
  type AccessMode,
  type HubRole,
  type RestResponse,
  type SessionInfo,
  type SiteUser
} from "@/lib/access";
import { formatErrorForUser, generateUuid, IdempotentRequestTracker, TongqiApiError } from "@/lib/api";
import { AccessModePicker } from "./AccessModePicker";
import { TqCombobox, TqDropdown } from "@/components/ui";

interface SiteAdminPanelProps {
  tab?: SiteTab;
  token: string;
  session: SessionInfo | null;
  onTransfer?: (message: string) => void;
  onSessionRefresh: () => Promise<void>;
}

type SiteTab = "overview" | "mode" | "users" | "migration" | "owner";

export function SiteAdminPanel({
  tab = "mode",
  token,
  session,
  onTransfer,
  onSessionRefresh
}: SiteAdminPanelProps) {
  const isOwner = Boolean(session?.capabilities.canManageSettings);
  const canManageSite = Boolean(session?.capabilities.canManageSite);

  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Tab 1: Access mode
  const [modeInfo, setModeInfo] = useState<RestResponse<"mode"> | null>(null);
  const [draftMode, setDraftMode] = useState<AccessMode>("approval");

  // Tab 2: Users
  const [users, setUsers] = useState<SiteUser[]>([]);
  const [usersCursor, setUsersCursor] = useState<string | null>(null);
  const [userQuery, setUserQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<HubRole | "">("");
  const [enabledFilter, setEnabledFilter] = useState<"" | "true" | "false">("");
  const [loadingUsers, setLoadingUsers] = useState(false);

  // Tab 3: Migration
  const [migration, setMigration] = useState<RestResponse<"migration"> | null>(null);
  const [loadingMigration, setLoadingMigration] = useState(false);

  // Tab 4: Owner settings & transfer
  const [settings, setSettings] = useState<RestResponse<"settings"> | null>(null);
  const [siteNameDraft, setSiteNameDraft] = useState("");
  const [fallbackDraft, setFallbackDraft] = useState(true);
  const [transferTargetId, setTransferTargetId] = useState("");
  const [transferUsers, setTransferUsers] = useState<SiteUser[]>([]);

  const idempotencyRef = useRef(new IdempotentRequestTracker());

  const loadMode = useCallback(async () => {
    try {
      const res = await getSiteAccessMode({ token });
      setModeInfo(res);
      setDraftMode(res.mode);
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    }
  }, [token]);

  const loadUsers = useCallback(
    async (cursor?: string, append = false) => {
      setLoadingUsers(true);
      try {
        const res = await listSiteUsers(
          {
            limit: 20,
            ...(userQuery.trim() ? { q: userQuery.trim() } : {}),
            ...(roleFilter ? { role: roleFilter } : {}),
            ...(enabledFilter ? { enabled: enabledFilter } : {}),
            ...(cursor ? { cursor } : {})
          },
          { token }
        );
        setUsers((prev) => (append ? [...prev, ...res.users] : res.users));
        setUsersCursor(res.nextCursor);
      } catch (err) {
        setError(formatErrorForUser(err, [token]));
      } finally {
        setLoadingUsers(false);
      }
    },
    [token, userQuery, roleFilter, enabledFilter]
  );

  const loadMigration = useCallback(async () => {
    setLoadingMigration(true);
    try {
      setMigration(await getSiteMigration({ token }));
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    } finally {
      setLoadingMigration(false);
    }
  }, [token]);

  const loadSettings = useCallback(async () => {
    if (!isOwner) return;
    try {
      const res = await getSiteSettings({ token });
      setSettings(res);
      setSiteNameDraft(res.topLevel.siteName ?? "");
      setFallbackDraft(res.legacy.fallbackEnabled);
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    }
  }, [token, isOwner]);

  const loadTransferCandidates = useCallback(async () => {
    if (!isOwner) return;
    try {
      const res = await listSiteUsers({ enabled: "true", limit: 100 }, { token });
      setTransferUsers(res.users);
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    }
  }, [token, isOwner]);

  useEffect(() => {
    if (!canManageSite) return;
    setError(null);
    if (tab === "mode") void loadMode();
    if (tab === "users") void loadUsers();
    if (tab === "migration") void loadMigration();
    if (tab === "owner" && isOwner) {
      void loadSettings();
      void loadTransferCandidates();
    }
  }, [canManageSite, tab, isOwner, loadMode, loadUsers, loadMigration, loadSettings, loadTransferCandidates]);

  if (!canManageSite || (tab === "owner" && !isOwner)) {
    return (
      <section className="tq-card tq-stack-md" data-testid="panel-site-admin">
        <Subtitle2 as="h2" className="tq-text-main" style={{ margin: 0 }}>
          站点管理
        </Subtitle2>
        <div className="tq-callout tq-callout-warning">
          {tab === "owner" ? "仅站长可访问此设置。" : "只有中枢管理员或站长可以访问站点管理。"}
        </div>
      </section>
    );
  }

  async function handleSaveMode() {
    setBusy(true);
    setError(null);
    setNotice(null);
    const requestId = idempotencyRef.current.getRequestId("site_mode", { mode: draftMode });
    try {
      const updated = await setSiteAccessMode(draftMode, requestId, { token });
      idempotencyRef.current.complete("site_mode");
      setModeInfo(updated);
      setDraftMode(updated.mode);
      setNotice(
        `已切换为「${ACCESS_MODE_META[updated.mode].label}」。已有角色、仓库和黑白名单均保持不变。`
      );
      await onSessionRefresh();
    } catch (err) {
      if (err instanceof TongqiApiError && err.code !== "INTERNAL") {
        idempotencyRef.current.complete("site_mode");
      }
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function handleRoleChange(target: SiteUser, nextRole: Exclude<HubRole, "owner">) {
    if (target.hubRole === nextRole) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await updateSiteUserRole(target.userId, nextRole, generateUuid(), { token });
      setUsers((prev) =>
        prev.map((u) => (u.userId === target.userId ? { ...u, hubRole: nextRole } : u))
      );
      setNotice(
        `已将 ${target.login ? `@${target.login}` : target.githubId} 的中枢角色更新为「${HUB_ROLE_META[nextRole].label}」。`
      );
      // Changing your own role must refresh capabilities/nav immediately instead
      // of waiting for a manual reload.
      if (target.userId === session?.user.userId) await onSessionRefresh();
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function handleStatusToggle(target: SiteUser) {
    const nextEnabled = !target.enabled;
    const display = target.login ? `@${target.login}` : `ID ${target.githubId}`;
    if (
      !nextEnabled &&
      !window.confirm(`确定停用 ${display}？停用后其登录会话与全部 MCP 令牌将立即失效。`)
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await updateSiteUserStatus(target.userId, nextEnabled, generateUuid(), { token });
      setUsers((prev) =>
        prev.map((u) => (u.userId === target.userId ? { ...u, enabled: updated.enabled } : u))
      );
      setNotice(nextEnabled ? `已恢复账号 ${display}。` : `已停用账号 ${display} 并吊销其令牌。`);
      // Self-disable revokes the login grant; refresh so the disabled screen
      // replaces the now-invalid dashboard instead of showing stale actions.
      if (target.userId === session?.user.userId) await onSessionRefresh();
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function handleReconcile() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const report = await reconcileSiteMigration(generateUuid(), { token });
      setNotice(
        report.equivalent
          ? "对账检查完成：新旧数据一致，满足切换条件。"
          : "对账检查完成：仍存在差异，请检查下方统计数量后再切换。"
      );
      await loadMigration();
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function handleCutover() {
    if (!window.confirm("确定切换至「仅新模型」？切换后将关闭旧允许名单回退，但兼容表仍会保留用于回滚。")) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await cutoverSiteMigration(generateUuid(), { token });
      setNotice("已切换至「仅新模型」。");
      await loadMigration();
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function handleRollback() {
    if (!window.confirm("确定回退至「双读兼容」模式？")) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await rollbackSiteMigration(generateUuid(), { token });
      setNotice("已回退至「双读兼容」模式。");
      await loadMigration();
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!settings) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const payload: { siteName?: string; legacyFallbackEnabled?: boolean } = {};
    const cleanName = siteNameDraft.trim();
    if (cleanName && cleanName !== (settings.topLevel.siteName ?? "")) {
      payload.siteName = cleanName;
    }
    if (settings.legacy.schemaPhase === "dual_read" && fallbackDraft !== settings.legacy.fallbackEnabled) {
      payload.legacyFallbackEnabled = fallbackDraft;
    }
    if (Object.keys(payload).length === 0) {
      setBusy(false);
      setNotice("没有需要保存的变更。");
      return;
    }
    try {
      const updated = await updateSiteSettings(payload, generateUuid(), { token });
      setSettings(updated);
      setSiteNameDraft(updated.topLevel.siteName ?? "");
      setFallbackDraft(updated.legacy.fallbackEnabled);
      setNotice("站长顶级设置已保存。");
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function handleTransferOwnership() {
    const candidate = transferUsers.find((u) => u.userId === transferTargetId);
    if (!candidate) return;
    const display = candidate.login ? `@${candidate.login}` : `ID ${candidate.githubId}`;
    if (
      !window.confirm(
        `高风险操作：确认将「站长」身份转让给 ${display}？转让后你的角色将变为「中枢管理员」，此操作不可自行撤销。`
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await transferSiteOwnership(candidate.userId, generateUuid(), { token });
      (onTransfer ?? setNotice)(`已将站长身份转让给 ${display}。`);
      setTransferTargetId("");
      await onSessionRefresh();
      router.replace("/admin/access");
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  const transferableCandidates = transferUsers.filter((u) => u.enabled && u.hubRole !== "owner");

  return (
    <div className="tq-stack-lg" data-testid="panel-site-admin">
      {tab === "overview" && session && (
        <section className="tq-stack-md">
          <h2>{ACCESS_MODE_META[session.hubAccessMode].label}</h2>
          <div className="tq-secondary">{ACCESS_MODE_META[session.hubAccessMode].newLoginSummary}。
            {ACCESS_MODE_META[session.hubAccessMode].repoAddSummary}。</div>
          <Link className="tq-link-inline" href="/admin/access">调整访问模式 →</Link>
          <div className="tq-row">当前身份 · {HUB_ROLE_META[session.user.hubRole].label}</div>
          <Link className="tq-link-inline" href="/admin/users">查找用户与调整角色 →</Link>
          <Link className="tq-link-inline" href="/admin/audit">查看迁移进度与对账结果 →</Link>
        </section>
      )}

      {error ? (
        <div className="tq-callout tq-callout-danger tq-row-between" role="alert">
          <span>{error}</span>
          <Button size="small" appearance="outline" onClick={() => setError(null)}>
            关闭
          </Button>
        </div>
      ) : null}

      {notice ? (
        <div className="tq-callout tq-callout-success" role="status">
          {notice}
        </div>
      ) : null}

      {/* Tab 1: Access Mode */}
      {tab === "mode" ? (
        <section className="tq-card tq-stack-md">
          <div className="tq-row-between">
            <Subtitle2 as="h3" className="tq-text-main" style={{ margin: 0 }}>
              站点访问模式
            </Subtitle2>
            <Button
              size="small"
              appearance="outline"
              icon={<ArrowSync16Regular />}
              disabled={busy}
              onClick={() => void loadMode()}
            >
              刷新
            </Button>
          </div>

          <Body1 className="tq-secondary" style={{ fontSize: 13.5, lineHeight: 1.6 }}>
            访问模式仅影响<strong>新登录用户的默认角色</strong>和<strong>谁可以绑定新仓库</strong>。切换模式不会覆盖现有成员角色、仓库绑定或黑白名单。
          </Body1>

          <AccessModePicker
            value={draftMode}
            onChange={setDraftMode}
            disabled={busy || !modeInfo}
          />

          <div className="tq-row-between">
            <Caption1 className="tq-muted">
              当前生效：{modeInfo ? ACCESS_MODE_META[modeInfo.mode].label : "加载中…"}
            </Caption1>
            <Button
              appearance="primary"
              data-testid="save-site-mode-btn"
              disabled={busy || !modeInfo || draftMode === modeInfo.mode}
              onClick={() => void handleSaveMode()}
            >
              保存访问模式
            </Button>
          </div>
        </section>
      ) : null}

      {/* Tab 2: Users */}
      {tab === "users" ? (
        <section className="tq-card tq-stack-md">
          <div className="tq-row-between">
            <Subtitle2 as="h3" className="tq-text-main" style={{ margin: 0 }}>
              用户管理
            </Subtitle2>
            <Button
              size="small"
              appearance="outline"
              icon={<ArrowSync16Regular />}
              disabled={loadingUsers}
              onClick={() => void loadUsers()}
            >
              刷新
            </Button>
          </div>

          <div className="tq-filter-bar">
            <Input
              value={userQuery}
              contentBefore={<Search16Regular aria-hidden="true" />}
              placeholder="搜索 GitHub 用户名…"
              aria-label="搜索用户"
              onChange={(_, d) => setUserQuery(d.value)}
            />
            <TqDropdown
              ariaLabel="按中枢角色筛选"
              value={roleFilter}
              onChange={(v) => setRoleFilter(v as HubRole | "")}
              options={[
                { value: "", label: "全部角色" },
                ...HUB_ROLES.map((r) => ({ value: r, label: HUB_ROLE_META[r].label }))
              ]}
            />
            <TqDropdown
              ariaLabel="按账号状态筛选"
              value={enabledFilter}
              onChange={(v) => setEnabledFilter(v as "" | "true" | "false")}
              options={[
                { value: "", label: "全部状态" },
                { value: "true", label: "正常" },
                { value: "false", label: "已停用" }
              ]}
            />
          </div>

          {loadingUsers ? (
            <div className="tq-stack-xs">
              <div className="tq-skeleton tq-skeleton-line" style={{ height: 42 }} />
              <div className="tq-skeleton tq-skeleton-line" style={{ height: 42 }} />
            </div>
          ) : users.length === 0 ? (
            <Body1 className="tq-muted">没有符合条件的用户。</Body1>
          ) : (
            <div className="tq-table-wrap">
              <table className="tq-table">
                <thead>
                  <tr>
                    <th scope="col">GitHub 账号</th>
                    <th scope="col">中枢角色</th>
                    <th scope="col">状态</th>
                    <th scope="col">可用仓库</th>
                    <th scope="col">最近登录</th>
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((u) => {
                    const isOwnerRow = u.hubRole === "owner";
                    return (
                      <tr key={u.userId} data-testid="site-user-row">
                        <td data-label="GitHub 账号">
                          <div className="tq-stack-xs" style={{ gap: 2 }}>
                            <strong className="tq-text-main">
                              {u.login ? `@${u.login}` : "未命名用户"}
                            </strong>
                            <Caption1 className="tq-muted tq-tabular">ID {u.githubId}</Caption1>
                          </div>
                        </td>
                        <td data-label="中枢角色">
                          {isOwnerRow ? (
                            <span
                              className={hubRolePillClass("owner")}
                              data-testid="owner-role-locked"
                            >
                              <LockClosed16Regular aria-hidden="true" style={{ width: 13, height: 13 }} />
                              站长（唯一，不可降级）
                            </span>
                          ) : (
                            <TqDropdown
                              size="small"
                              testId="site-user-role-select"
                              ariaLabel={`修改 ${u.login ?? u.githubId} 的中枢角色`}
                              value={u.hubRole as Exclude<HubRole, "owner">}
                              disabled={busy}
                              onChange={(next) =>
                                void handleRoleChange(u, next)
                              }
                              options={[
                                { value: "guest", label: "访客", description: HUB_ROLE_META.guest.shortDesc },
                                { value: "user", label: "普通用户", description: HUB_ROLE_META.user.shortDesc },
                                { value: "hub_admin", label: "中枢管理员", description: HUB_ROLE_META.hub_admin.shortDesc }
                              ]}
                            />
                          )}
                        </td>
                        <td data-label="状态">
                          <span className={`tq-pill ${u.enabled ? "tq-pill-success" : "tq-pill-danger"}`}>
                            {u.enabled ? "正常" : "已停用"}
                          </span>
                        </td>
                        <td data-label="可用仓库" className="tq-tabular">{u.authorizedRepoCount}</td>
                        <td data-label="最近登录" className="tq-tabular">
                          {u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString("zh-CN") : "—"}
                        </td>
                        <td data-label="操作">
                          {isOwnerRow ? (
                            <Caption1 className="tq-muted">不可停用</Caption1>
                          ) : (
                            <Button
                              size="small"
                              appearance="outline"
                              data-testid="site-user-status-btn"
                              disabled={busy}
                              onClick={() => void handleStatusToggle(u)}
                            >
                              {u.enabled ? "停用" : "恢复"}
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {usersCursor ? (
            <Button
              size="small"
              appearance="outline"
              disabled={loadingUsers}
              onClick={() => void loadUsers(usersCursor, true)}
              style={{ alignSelf: "flex-start" }}
            >
              加载更多用户
            </Button>
          ) : null}
        </section>
      ) : null}

      {/* Tab 3: Migration & Compatibility */}
      {tab === "migration" ? (
        <section className="tq-card tq-stack-md">
          <div className="tq-row-between">
            <Subtitle2 as="h3" className="tq-text-main" style={{ margin: 0 }}>
              迁移与兼容状态
            </Subtitle2>
            <div className="tq-row">
              {migration ? (
                <span className={SCHEMA_PHASE_META[migration.schemaPhase].pill}>
                  {SCHEMA_PHASE_META[migration.schemaPhase].label}
                </span>
              ) : null}
              <Button
                size="small"
                appearance="outline"
                icon={<ArrowSync16Regular />}
                disabled={loadingMigration}
                onClick={() => void loadMigration()}
              >
                刷新
              </Button>
            </div>
          </div>

          {!migration ? (
            <div className="tq-skeleton tq-skeleton-line" style={{ height: 64 }} />
          ) : (
            <>
              <div className="tq-bento-grid">
                {[
                  { label: "站长", value: migration.counts.owners },
                  { label: "中枢成员", value: migration.counts.members },
                  { label: "仓库策略", value: migration.counts.policies },
                  { label: "白名单项", value: migration.counts.whitelist },
                  { label: "待补成员", value: migration.counts.missingUsers },
                  { label: "待补策略", value: migration.counts.missingPolicies },
                  { label: "活跃旧证明", value: migration.counts.activeProofs },
                  { label: "待补白名单", value: migration.counts.missingWhitelist }
                ].map((metric) => (
                  <div key={metric.label} className="tq-inner-surface tq-col-3 tq-stack-xs" style={{ gap: 2 }}>
                    <Caption1 className="tq-secondary">{metric.label}</Caption1>
                    <strong className="tq-tabular tq-text-main" style={{ fontSize: 20 }}>
                      {metric.value}
                    </strong>
                  </div>
                ))}
              </div>

              <div className="tq-callout tq-callout-info">
                <span>
                  旧表回退：<strong>{migration.legacyFallbackEnabled ? "已启用" : "已关闭"}</strong> ·{" "}
                  {migration.rollbackNotes}
                </span>
              </div>

              {migration.lastRun ? (
                <Caption1 className="tq-muted tq-tabular">
                  最近对账：{new Date(migration.lastRun.sentAt).toLocaleString("zh-CN")} · 结果：
                  {migration.lastRun.equivalent ? "一致" : "有差异"}
                </Caption1>
              ) : null}

              <div className="tq-row">
                <Button
                  appearance="outline"
                  disabled={busy}
                  onClick={() => void handleReconcile()}
                >
                  运行对账检查
                </Button>
                {isOwner ? (
                  <>
                    {migration.schemaPhase === "dual_read" ? (
                      <Button
                        appearance="primary"
                        disabled={busy || !migration.canCutover}
                        onClick={() => void handleCutover()}
                      >
                        切换至仅新模型
                      </Button>
                    ) : null}
                    {migration.schemaPhase === "new_only" ? (
                      <Button
                        appearance="outline"
                        disabled={busy}
                        onClick={() => void handleRollback()}
                      >
                        回退至双读兼容
                      </Button>
                    ) : null}
                  </>
                ) : (
                  <Caption1 className="tq-muted">切换或回退阶段仅限「站长」操作。</Caption1>
                )}
              </div>
            </>
          )}
        </section>
      ) : null}

      {/* Tab 4: Owner-only Top-level Settings & Ownership Transfer */}
      {tab === "owner" && isOwner ? (
        <div className="tq-stack-lg">
          <section className="tq-card tq-stack-md">
            <Subtitle2 as="h3" className="tq-text-main" style={{ margin: 0 }}>
              站长顶级设置
            </Subtitle2>
            {!settings ? (
              <div className="tq-skeleton tq-skeleton-line" style={{ height: 52 }} />
            ) : (
              <form onSubmit={handleSaveSettings} className="tq-stack-md">
                <Field label="站点名称（可选）">
                  <Input
                    value={siteNameDraft}
                    maxLength={80}
                    placeholder="例如：同契研发中枢"
                    disabled={busy}
                    onChange={(_, d) => setSiteNameDraft(d.value)}
                  />
                </Field>
                <div className="tq-inner-surface tq-stack-xs">
                  <label className="tq-row" style={{ cursor: settings.legacy.schemaPhase === "dual_read" ? "pointer" : "default" }}>
                    <input
                      type="checkbox"
                      checked={fallbackDraft}
                      disabled={busy || settings.legacy.schemaPhase !== "dual_read"}
                      onChange={(e) => setFallbackDraft(e.target.checked)}
                    />
                    <span className="tq-text-main" style={{ fontSize: 13.5, fontWeight: 500 }}>
                      启用旧允许名单兼容回退（仅双读阶段可调整）
                    </span>
                  </label>
                  <Caption1 className="tq-muted">
                    阶段：{SCHEMA_PHASE_META[settings.legacy.schemaPhase].label} · 兼容表：
                    {settings.legacy.legacyTables.join("、")}
                  </Caption1>
                  <Caption1 className="tq-muted">
                    GitHub 应用已配置：{settings.legacy.envFlags.appConfigured ? "是" : "否"} · 旧引导 ID 环境变量：
                    {settings.legacy.envFlags.bootstrapConfigured ? "已设置（已废弃）" : "未设置"}
                  </Caption1>
                </div>
                <div>
                  <Button type="submit" appearance="primary" disabled={busy}>
                    保存设置
                  </Button>
                </div>
              </form>
            )}
          </section>

          <section
            className="tq-card tq-stack-md"
            data-testid="ownership-transfer-card"
            style={{ borderColor: "var(--tq-pill-warning-fg)" }}
          >
            <div className="tq-row">
              <Warning20Regular style={{ color: "var(--tq-pill-warning-fg)" }} aria-hidden="true" />
              <Subtitle2 as="h3" className="tq-text-main" style={{ margin: 0 }}>
                转让站长身份
              </Subtitle2>
            </div>
            <Body1 className="tq-secondary" style={{ fontSize: 13.5, lineHeight: 1.6 }}>
              站长是全站唯一角色且不可降级。如需交接或停用当前账号，请先将站长身份转让给另一位已启用的 GitHub 用户；转让后你的角色将变为「中枢管理员」。
            </Body1>
            <div className="tq-row" style={{ alignItems: "flex-end" }}>
              <Field label="目标用户" style={{ flex: "1 1 240px" }}>
                <TqCombobox
                  ariaLabel="选择接收站长的账号"
                  value={transferTargetId}
                  disabled={busy || transferableCandidates.length === 0}
                  fullWidth
                  placeholder={transferableCandidates.length === 0 ? "暂无可选用户" : "请选择接收站长的账号"}
                  searchPlaceholder="搜索用户名或 GitHub ID…"
                  onChange={setTransferTargetId}
                  options={transferableCandidates.map((u) => ({
                    value: u.userId,
                    label: u.login ? `@${u.login}` : `ID ${u.githubId}`,
                    badge: HUB_ROLE_META[u.hubRole].label
                  }))}
                />
              </Field>
              <Button
                appearance="outline"
                disabled={busy || !transferTargetId}
                onClick={() => void handleTransferOwnership()}
              >
                确认转让站长
              </Button>
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}
