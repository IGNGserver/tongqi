"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Body1,
  Button,
  Caption1,
  Field,
  Input,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Subtitle2
} from "@fluentui/react-components";
import {
  ArrowRotateClockwise16Regular,
  ArrowSync16Regular,
  Checkmark16Regular,
  Copy16Regular,
  Delete16Regular,
  Dismiss16Regular,
  EyeOff16Regular,
  Key20Regular,
  PlugConnected20Regular,
  ShieldCheckmark20Regular
} from "@fluentui/react-icons";
import {
  ACCESS_REASON_META,
  accessReasonPillClass,
  createMcpToken,
  getUsageSettings,
  listMcpTokens,
  revokeMcpToken,
  rotateMcpToken,
  type McpTokenMetadata,
  type RestResponse
} from "@/lib/access";
import {
  callV1,
  formatErrorForUser,
  IdempotentRequestTracker,
  TongqiApiError
} from "@/lib/api";
import { formatUtcTime } from "@/lib/presence";
import { McpQuickConnectPanel, RepoSessionHint } from "./McpQuickConnectPanel";
import { TqCombobox, TqDropdown, TqSegmentedControl } from "@/components/ui";

interface UsageSettingsPanelProps {
  token: string;
  onOpenSessions: (projectId: string) => void;
}

type ExpiryOption = "never" | "7d" | "30d" | "90d";

function buildExpiresAt(opt: ExpiryOption): string | undefined {
  if (opt === "never") return undefined;
  const days = opt === "7d" ? 7 : opt === "30d" ? 30 : 90;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

export function UsageSettingsPanel({
  token,
  onOpenSessions
}: UsageSettingsPanelProps) {
  const [usage, setUsage] = useState<RestResponse<"usage"> | null>(null);
  const [tokens, setTokens] = useState<McpTokenMetadata[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [needsSessionProjectId, setNeedsSessionProjectId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [scope, setScope] = useState<"user" | "repo">("user");
  const [projectId, setProjectId] = useState("");
  const [expiry, setExpiry] = useState<ExpiryOption>("30d");

  // One-time secret banner (never persisted or logged)
  const [mintedToken, setMintedToken] = useState<{
    tokenId: string;
    token: string;
    scope: "user" | "repo";
  } | null>(null);
  const bannerRef = useRef<HTMLElement>(null);
  const [copiedMinted, setCopiedMinted] = useState(false);
  const [copiedEndpoint, setCopiedEndpoint] = useState(false);

  // CLI one-time login code
  const [cliCode, setCliCode] = useState("");
  const [copiedCli, setCopiedCli] = useState(false);

  const idempotencyRef = useRef(new IdempotentRequestTracker());
  const endpointUrl =
    typeof window !== "undefined" && usage
      ? `${window.location.origin}${usage.mcpEndpoint}`
      : usage?.mcpEndpoint ?? "/mcp";

  const loadUsage = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const res = await getUsageSettings({ limit: 20 }, { token, signal });
        setUsage(res);
        setTokens(res.tokens);
        setNextCursor(res.nextCursor);
        if (res.effectiveRepos.length > 0) {
          setProjectId((prev) =>
            prev && res.effectiveRepos.some((r) => r.projectId === prev)
              ? prev
              : res.effectiveRepos[0].projectId
          );
        }
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") return;
        setError(formatErrorForUser(err, [token]));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [token]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadUsage(controller.signal);
    return () => {
      controller.abort();
      setMintedToken(null);
      setCliCode("");
    };
  }, [loadUsage]);

  useEffect(() => {
    if (!cliCode) {
      setCopiedCli(false);
      return;
    }
    const timer = setTimeout(() => setCliCode(""), 60_000);
    return () => clearTimeout(timer);
  }, [cliCode]);

  useEffect(() => {
    if (mintedToken) bannerRef.current?.scrollIntoView({ block: "nearest" });
  }, [mintedToken]);

  useEffect(() => {
    if (!copiedMinted) return;
    const t = setTimeout(() => setCopiedMinted(false), 2000);
    return () => clearTimeout(t);
  }, [copiedMinted]);

  useEffect(() => {
    if (!copiedEndpoint) return;
    const t = setTimeout(() => setCopiedEndpoint(false), 2000);
    return () => clearTimeout(t);
  }, [copiedEndpoint]);

  async function handleLoadMore() {
    if (!nextCursor) return;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await listMcpTokens({ limit: 20, cursor: nextCursor }, { token });
      setTokens((prev) => [...prev, ...res.tokens]);
      setNextCursor(res.nextCursor);
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    } finally {
      setLoadingMore(false);
    }
  }

  async function handleCreateToken(e: React.FormEvent) {
    e.preventDefault();
    const cleanLabel = label.trim();
    if (!cleanLabel) {
      setError("请填写令牌名称，便于日后识别和吊销。");
      return;
    }
    if (scope === "repo" && !projectId) {
      setError("请先选择一个当前可访问的仓库。");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    setNeedsSessionProjectId(null);
    const payloadBase = {
      scope,
      label: cleanLabel,
      ...(scope === "repo" ? { projectId } : {}),
      ...(expiry !== "never" ? { expiresAt: buildExpiresAt(expiry) } : {})
    };
    const actionKey = `create_mcp:${scope}:${projectId}:${cleanLabel}`;
    const requestId = idempotencyRef.current.getRequestId(actionKey, { scope, projectId, label: cleanLabel, expiry });
    try {
      const res = await createMcpToken({ ...payloadBase, requestId }, { token });
      idempotencyRef.current.complete(actionKey);
      if (res.token) {
        setMintedToken({ tokenId: res.tokenId, token: res.token, scope: res.scope });
        setCopiedMinted(false);
      }
      setLabel("");
      setCreateOpen(false);
      setNotice("MCP 令牌已创建。");
      await loadUsage();
    } catch (err) {
      if (err instanceof TongqiApiError && err.code !== "INTERNAL") {
        idempotencyRef.current.complete(actionKey);
      }
      if (err instanceof TongqiApiError && err.code === "MCP_SESSION_REQUIRED" && scope === "repo") {
        setNeedsSessionProjectId(projectId);
      }
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function handleRotate(target: McpTokenMetadata) {
    if (!window.confirm(`确认轮换令牌「${target.label}」？旧令牌会立即失效，新明文令牌仅显示一次。`)) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    setNeedsSessionProjectId(null);
    const requestId = idempotencyRef.current.getRequestId(`rotate:${target.tokenId}`, { tokenId: target.tokenId });
    try {
      const res = await rotateMcpToken(target.tokenId, requestId, { token });
      idempotencyRef.current.complete(`rotate:${target.tokenId}`);
      if (res.token) {
        setMintedToken({ tokenId: res.tokenId, token: res.token, scope: res.scope });
        setCopiedMinted(false);
      }
      setNotice(`已轮换「${target.label}」，旧令牌已立即失效。`);
      await loadUsage();
    } catch (err) {
      if (err instanceof TongqiApiError && err.code !== "INTERNAL") {
        idempotencyRef.current.complete(`rotate:${target.tokenId}`);
      }
      if (err instanceof TongqiApiError && err.code === "MCP_SESSION_REQUIRED") {
        setNeedsSessionProjectId(target.projectId);
      }
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(target: McpTokenMetadata) {
    if (!window.confirm(`确认吊销令牌「${target.label}」？吊销后下一次 MCP 调用会立即被拒绝。`)) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    setNeedsSessionProjectId(null);
    const requestId = idempotencyRef.current.getRequestId(`revoke:${target.tokenId}`, { tokenId: target.tokenId });
    try {
      await revokeMcpToken(target.tokenId, requestId, { token });
      idempotencyRef.current.complete(`revoke:${target.tokenId}`);
      setNotice(`已吊销「${target.label}」。`);
      await loadUsage();
    } catch (err) {
      if (err instanceof TongqiApiError && err.code !== "INTERNAL") {
        idempotencyRef.current.complete(`revoke:${target.tokenId}`);
      }
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function handleIssueCliCode() {
    setBusy(true);
    setError(null);
    try {
      const res = await callV1("issue_cli_code", {}, { token });
      setCliCode(res.code);
      setCopiedCli(false);
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function copyText(text: string, onSuccess: () => void) {
    try {
      await navigator.clipboard.writeText(text);
      onSuccess();
    } catch {
      setError("未能自动复制，请手动选择内容复制。");
    }
  }

  function tokenStatus(item: McpTokenMetadata): { label: string; pill: string; active: boolean } {
    if (item.revoked) return { label: "已吊销", pill: "tq-pill tq-pill-neutral", active: false };
    if (item.expiresAt && Date.parse(item.expiresAt) <= Date.now()) {
      return { label: "已过期", pill: "tq-pill tq-pill-warning", active: false };
    }
    return { label: "有效", pill: "tq-pill tq-pill-success", active: true };
  }

  const repoNameById = new Map(
    (usage?.effectiveRepos ?? []).map((r) => [r.projectId, r.fullName])
  );

  return (
    <div className="tq-stack-lg" data-testid="panel-usage">
      <h1>使用设置</h1>
      <section className="tq-card tq-stack-md">
        <div className="tq-row-between">
          <div className="tq-row">
            <PlugConnected20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
            <Subtitle2 as="h2" className="tq-text-main" style={{ margin: 0 }}>
              MCP 接入地址
            </Subtitle2>
          </div>
          <Button
            size="small"
            appearance="outline"
            icon={<ArrowSync16Regular />}
            disabled={loading}
            onClick={() => void loadUsage()}
          >
            刷新
          </Button>
        </div>

        <div className="tq-list-item-card">
          <code className="mono tq-text-main" style={{ fontSize: 13.5 }} data-testid="mcp-endpoint-url">
            {endpointUrl}
          </code>
          <Button
            size="small"
            appearance="outline"
            icon={copiedEndpoint ? <Checkmark16Regular /> : <Copy16Regular />}
            onClick={() => void copyText(endpointUrl, () => setCopiedEndpoint(true))}
          >
            {copiedEndpoint ? "已复制" : "复制地址"}
          </Button>
        </div>

        <div className="tq-callout tq-callout-info">
          <ShieldCheckmark20Regular aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>
            <strong>每次调用实时鉴权</strong>：权限变更或令牌吊销后，下次调用立即生效。
          </span>
        </div>
      </section>

      {/* One-time minted token banner */}
      {mintedToken ? (
        <section ref={bannerRef} className="tq-card tq-stack-sm" style={{ borderColor: "var(--tq-pill-warning-fg)" }}>
          <MessageBar intent="warning" role="alert">
            <MessageBarBody>
              <MessageBarTitle>一次性 MCP 令牌（仅显示这一次）</MessageBarTitle>
              作用域：<strong>{mintedToken.scope === "user" ? "用户级" : "仓库级"}</strong>。请将令牌设为环境变量 <code>TONGQI_MCP_TOKEN</code>，不要写入配置文件。隐藏或离开后无法再次查看。
            </MessageBarBody>
          </MessageBar>
          <div className="tq-inner-surface tq-row" style={{ gap: 10 }}>
            <code className="mono tq-text-main" style={{ flex: 1 }} data-testid="minted-mcp-token">
              {mintedToken.token}
            </code>
            <Button
              size="small"
              appearance="outline"
              icon={copiedMinted ? <Checkmark16Regular /> : <Copy16Regular />}
              onClick={() => void copyText(mintedToken.token, () => setCopiedMinted(true))}
            >
              {copiedMinted ? "已复制" : "复制"}
            </Button>
            <Button
              size="small"
              appearance="subtle"
              data-testid="dismiss-mcp-token-btn"
              icon={<Dismiss16Regular />}
              onClick={() => {
                setCopiedMinted(false);
                setMintedToken(null);
              }}
            >
              我已保存，立即隐藏
            </Button>
          </div>
        </section>
      ) : null}

      {usage && <McpQuickConnectPanel endpoint={endpointUrl} />}

      {error ? (
        <div className="tq-callout tq-callout-danger tq-row-between" role="alert">
          {needsSessionProjectId ? (
            <RepoSessionHint onOpen={() => onOpenSessions(needsSessionProjectId)} />
          ) : (
            <>
              <span>{error}</span>
              <Button size="small" appearance="outline" onClick={() => void loadUsage()}>
                重试
              </Button>
            </>
          )}
        </div>
      ) : null}

      {notice ? (
        <div className="tq-callout tq-callout-success" role="status">
          {notice}
        </div>
      ) : null}

      {/* Token management */}
      <section id="mcp-tokens" className="tq-card tq-stack-md">
        <div className="tq-row-between">
          <div className="tq-row">
            <Key20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
            <Subtitle2 as="h2" className="tq-text-main" style={{ margin: 0 }}>
              MCP 令牌管理 · {tokens.length}{nextCursor ? "+" : ""}
            </Subtitle2>
          </div>
          <Button
            data-testid="mcp-create-toggle"
            appearance={createOpen || tokens.length ? "outline" : "primary"}
            aria-expanded={createOpen}
            disabled={busy}
            onClick={() => setCreateOpen(!createOpen)}
          >
            {createOpen ? "收起表单" : "创建令牌"}
          </Button>
        </div>

        {createOpen && (
          <form onSubmit={handleCreateToken} className="tq-inner-surface tq-stack-sm">
            <div className="tq-form-row">
              <Field label="令牌名称" required>
                <Input
                  data-testid="mcp-token-label-input"
                  value={label}
                  maxLength={120}
                  placeholder="例如：MacBook Codex"
                  disabled={busy}
                  onChange={(_, d) => setLabel(d.value)}
                />
              </Field>
              <Field label="作用域">
                <TqSegmentedControl
                  testId="mcp-token-scope-select"
                  ariaLabel="令牌作用域"
                  value={scope}
                  disabled={busy}
                  onChange={(v) => { setScope(v); setNeedsSessionProjectId(null); setError(null); }}
                  options={[
                    { value: "user", label: "用户级" },
                    { value: "repo", label: "仓库级", disabled: !usage?.effectiveRepos.length }
                  ]}
                />
              </Field>
              {scope === "repo" ? (
                <Field label="目标仓库" required>
                  <TqCombobox
                    ariaLabel="目标仓库"
                    value={projectId}
                    disabled={busy || !usage?.effectiveRepos.length}
                    fullWidth
                    searchPlaceholder="搜索仓库名…"
                    onChange={(v) => { setProjectId(v); setNeedsSessionProjectId(null); setError(null); }}
                    options={(usage?.effectiveRepos ?? []).map((r) => ({
                      value: r.projectId,
                      label: r.fullName
                    }))}
                  />
                </Field>
              ) : null}
              <Field label="有效期">
                <TqDropdown
                  ariaLabel="有效期"
                  value={expiry}
                  disabled={busy}
                  fullWidth
                  onChange={(v) => setExpiry(v as ExpiryOption)}
                  options={[
                    { value: "7d", label: "7 天" },
                    { value: "30d", label: "30 天" },
                    { value: "90d", label: "90 天" },
                    { value: "never", label: "永不过期" }
                  ]}
                />
              </Field>
            </div>
            {scope === "repo" ? (
              !needsSessionProjectId && <RepoSessionHint onOpen={() => onOpenSessions(projectId)} />
            ) : (
              <Caption1 className="tq-muted">
                用户级令牌可直接创建，用于查询有权访问的仓库。只连接一个仓库时可选择仓库级。
              </Caption1>
            )}
            <div>
              <Button
                type="submit"
                appearance="primary"
                data-testid="create-mcp-token-btn"
                icon={<Key20Regular style={{ width: 16, height: 16 }} />}
                disabled={busy}
              >
                创建 MCP 令牌
              </Button>
            </div>
          </form>
        )}

        {loading ? (
          <div className="tq-stack-xs">
            <div className="tq-skeleton tq-skeleton-line" style={{ width: "100%", height: 40 }} />
            <div className="tq-skeleton tq-skeleton-line" style={{ width: "100%", height: 40 }} />
          </div>
        ) : tokens.length === 0 ? (
          <Body1 className="tq-muted" style={{ fontSize: 13.5 }}>
            还没有创建过 MCP 令牌。
          </Body1>
        ) : (
          <div className="tq-table-wrap">
            <table className="tq-table">
              <thead>
                <tr>
                  <th scope="col">名称</th>
                  <th scope="col">作用域</th>
                  <th scope="col">状态</th>
                  <th scope="col">创建时间</th>
                  <th scope="col">最近使用</th>
                  <th scope="col">到期时间</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {tokens.map((t) => {
                  const st = tokenStatus(t);
                  return (
                    <tr key={t.tokenId} data-testid="mcp-token-row">
                      <td data-label="名称">
                        <strong className="tq-text-main">{t.label}</strong>
                      </td>
                      <td data-label="作用域">
                        <span className={`tq-pill ${t.scope === "user" ? "tq-pill-brand" : "tq-pill-info"}`}>
                          {t.scope === "user"
                            ? "用户级"
                            : repoNameById.get(t.projectId ?? "") ?? "仓库级"}
                        </span>
                      </td>
                      <td data-label="状态">
                        <span className={st.pill}>{st.label}</span>
                      </td>
                      <td data-label="创建时间" className="tq-tabular">{formatUtcTime(t.createdAt)}</td>
                      <td data-label="最近使用" className="tq-tabular">
                        {t.lastUsedAt ? formatUtcTime(t.lastUsedAt) : "未使用"}
                      </td>
                      <td data-label="到期时间" className="tq-tabular">
                        {t.expiresAt ? formatUtcTime(t.expiresAt) : "永不过期"}
                      </td>
                      <td data-label="操作">
                        {!t.revoked ? (
                          <div className="tq-row" style={{ gap: 6, flexWrap: "nowrap" }}>
                            {st.active ? (
                              <Button
                                size="small"
                                appearance="outline"
                                data-testid="rotate-mcp-token-btn"
                                icon={<ArrowRotateClockwise16Regular />}
                                disabled={busy}
                                onClick={() => void handleRotate(t)}
                              >
                                轮换
                              </Button>
                            ) : null}
                            <Button
                              size="small"
                              appearance="subtle"
                              data-testid="revoke-mcp-token-btn"
                              icon={<Delete16Regular />}
                              disabled={busy}
                              onClick={() => void handleRevoke(t)}
                            >
                              吊销
                            </Button>
                          </div>
                        ) : (
                          <Caption1 className="tq-muted">—</Caption1>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {nextCursor ? (
          <div style={{ display: "flex", justifyContent: "center" }}>
            <Button
              appearance="outline"
              size="small"
              disabled={loadingMore}
              onClick={() => void handleLoadMore()}
            >
              {loadingMore ? "加载中…" : "加载更多令牌"}
            </Button>
          </div>
        ) : null}
      </section>

      <section className="tq-card tq-stack-md">
        <div className="tq-row-between">
          <Subtitle2 as="h2" className="tq-text-main" style={{ margin: 0 }}>
            MCP 当前可访问仓库
          </Subtitle2>
          <span className="tq-pill tq-pill-neutral tq-tabular">
            {usage?.effectiveRepos.length ?? 0}
          </span>
        </div>

        {loading ? (
          <div className="tq-stack-xs">
            <div className="tq-skeleton tq-skeleton-line" style={{ width: "80%" }} />
            <div className="tq-skeleton tq-skeleton-line" style={{ width: "65%" }} />
          </div>
        ) : !usage || usage.effectiveRepos.length === 0 ? (
          <div className="tq-inner-surface">
            <Body1 className="tq-muted" style={{ fontSize: 13 }}>
              当前没有可经 MCP 访问的仓库。用户级令牌仍可提前创建，获授权后即可调用对应仓库。
            </Body1>
          </div>
        ) : (
          <div className="tq-stack-xs">
            {usage.effectiveRepos.map((repo) => (
              <div key={repo.projectId} className="tq-list-item-card">
                <span className="mono tq-text-main" style={{ fontSize: 13 }}>
                  {repo.fullName}
                </span>
                <span className={accessReasonPillClass(repo.reason)}>
                  {ACCESS_REASON_META[repo.reason].label}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      <details className="tq-card">
        <summary>命令行登录</summary>
        <div className="tq-stack-sm">
          <div className="tq-row" style={{ gap: 8 }}>
            <Button
              size="small"
              appearance="outline"
              icon={<Key20Regular style={{ width: 16, height: 16 }} />}
              disabled={busy}
              onClick={() => void handleIssueCliCode()}
            >
              获取命令行一次性登录码
            </Button>
            <Caption1 className="tq-muted">
              仅供本人使用，60 秒内兑换一次
            </Caption1>
          </div>

          {cliCode ? (
            <div className="tq-inner-surface tq-stack-sm">
              <div className="tq-row-between">
                <Caption1 className="tq-secondary">
                  运行 <code className="mono">tongqi login --code-stdin</code> 兑换
                </Caption1>
                <span className="tq-pill tq-pill-warning tq-tabular">60s 有效</span>
              </div>
              <pre className="mono tq-code-box">{cliCode}</pre>
              <div className="tq-row">
                <Button
                  size="small"
                  appearance="outline"
                  icon={copiedCli ? <Checkmark16Regular /> : <Copy16Regular />}
                  onClick={() => void copyText(cliCode, () => setCopiedCli(true))}
                >
                  {copiedCli ? "已复制" : "复制登录码"}
                </Button>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<EyeOff16Regular />}
                  onClick={() => setCliCode("")}
                >
                  隐藏
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      </details>
    </div>
  );
}
