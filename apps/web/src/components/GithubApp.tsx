"use client";

import { useEffect, useRef, useState } from "react";
import { Body1, Button, Caption1, Field, Input, Subtitle2 } from "@fluentui/react-components";
import {
  ArrowSync16Regular,
  Link20Regular,
  LinkDismiss20Regular,
  Open16Regular,
  PlugConnected20Regular
} from "@fluentui/react-icons";
import { callV1 } from "@/lib/api";
import type { Response } from "@/lib/protocol";
import { TqCombobox } from "@/components/ui";

type Listing = Response<"list_github_apps">;
type Link = Response<"connect_github_app">;
const check = { unknown: "无检查", pending: "检查中", passed: "通过", failed: "失败" };
const state = { open: "开放", closed: "已关闭", merged: "已合并" };

function prStatePill(s: keyof typeof state): string {
  if (s === "merged") return "tq-pill tq-pill-success";
  if (s === "open") return "tq-pill tq-pill-info";
  return "tq-pill tq-pill-neutral";
}

function checkStatePill(c: keyof typeof check): string {
  if (c === "passed") return "tq-pill tq-pill-success";
  if (c === "failed") return "tq-pill tq-pill-danger";
  if (c === "pending") return "tq-pill tq-pill-warning";
  return "tq-pill tq-pill-neutral";
}

export function GithubApp({
  projectId,
  token,
  repos,
  cursor
}: {
  projectId: string;
  token: string;
  repos: string[];
  cursor: number;
}) {
  const [list, setList] = useState<Listing>();
  const [repo, select] = useState(repos[0]);
  const [pr, setPr] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState("");
  const cancel = useRef<() => void>(() => {});
  const link = list?.links.find((l) => l.repo === repo);

  useEffect(() => {
    const controller = new AbortController();
    callV1("list_github_apps", { projectId }, { token, signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setList(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setNotice("无法读取 GitHub App 连接，请检查管理员权限。");
      });
    return () => controller.abort();
  }, [projectId, token, cursor]);

  useEffect(() => () => cancel.current(), []);

  function update(value?: Link) {
    setList((old) =>
      old
        ? { ...old, links: [...old.links.filter((l) => l.repo !== repo), ...(value ? [value] : [])] }
        : old
    );
  }

  async function connect() {
    setBusy(true);
    setNotice("");
    try {
      const start = await callV1("start_github_app", { projectId, repo }, { token });
      const auth = new URL(start.authorizeUrl);
      if (
        auth.origin !== "https://github.com" ||
        auth.pathname !== "/login/oauth/authorize" ||
        auth.searchParams.get("redirect_uri") !== location.origin + "/github/callback"
      )
        throw Error();
      const channel = new BroadcastChannel("tongqi.github." + start.state);
      const timeout = setTimeout(() => {
        cancel.current();
        setNotice("本次授权已过期，请重新开始。");
      }, 300000);
      cancel.current = () => {
        clearTimeout(timeout);
        channel.close();
        setUrl("");
      };
      channel.onmessage = async ({ data }) => {
        cancel.current();
        if (!data || data.state !== start.state || !data.code) {
          setNotice("授权未完成，未连接仓库。");
          return;
        }
        setBusy(true);
        try {
          const result = await callV1(
            "connect_github_app",
            { projectId, repo, state: start.state, code: data.code },
            { token }
          );
          update(result);
          setNotice("已验证并连接。可立即同步 PR 和检查结果。");
        } catch {
          setNotice("连接失败。请确认当前 GitHub 账号有仓库管理权限，且 App 已获该仓库的只读授权。");
        } finally {
          setBusy(false);
        }
      };
      setUrl(start.authorizeUrl);
    } catch {
      setNotice("无法开始授权。请核对回调地址，并确认本仓库没有启用独立 Webhook。");
    } finally {
      setBusy(false);
    }
  }

  async function change(disconnect: boolean) {
    if (!link) return;
    const linkId = link.linkId;
    setBusy(true);
    setNotice("");
    try {
      if (disconnect) {
        await callV1("disconnect_github_app", { projectId, linkId }, { token });
        update();
        setNotice("已断开本项目连接。GitHub 端的安装保持不变。");
      } else {
        const result = await callV1(
          "sync_github_app",
          { projectId, linkId, ...(pr ? { pr: Number(pr) } : {}) },
          { token }
        );
        update(result);
        const selected = result.pulls.find((r) => r.pr === Number(pr));
        setNotice(
          selected
            ? `同步时 #${selected.pr} · ${state[selected.state]} · 检查${check[selected.checks]} · ${selected.sha.slice(0, 8)}`
            : "已同步完成。"
        );
      }
    } catch {
      setNotice("操作未确认。请刷新后检查安装、仓库权限与 PR 编号，若有并发投递请重试。");
    } finally {
      setBusy(false);
    }
  }

  if (!list?.slug && !list?.links.length && !notice) return null;

  return (
    <section
      className="tq-inner-surface"
      style={{
        display: "grid",
        gap: 12,
        padding: 16,
        overflowWrap: "anywhere"
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap"
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <PlugConnected20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
          <Subtitle2 as="h2" style={{ color: "var(--tq-text)" }}>
            GitHub App
          </Subtitle2>
        </div>
        <span className={`tq-pill ${link ? "tq-pill-success" : "tq-pill-neutral"}`}>
          {link ? "已连接" : "未连接"}
        </span>
      </div>

      <Field label="已登记仓库">
        <TqCombobox
          ariaLabel="已登记仓库"
          value={repo}
          disabled={busy}
          fullWidth
          searchPlaceholder="搜索仓库名…"
          options={repos.map((r) => ({ value: r, label: r }))}
          onChange={(nextRepo) => {
            cancel.current();
            select(nextRepo);
            setNotice("");
            setPr("");
          }}
        />
      </Field>

      {notice && (
        <div role="status" className="tq-callout tq-callout-info" style={{ overflowWrap: "anywhere" }}>
          {notice}
        </div>
      )}

      {link ? (
        <div style={{ display: "grid", gap: 12 }}>
          <div
            style={{
              display: "grid",
              gap: 6,
              padding: "10px 12px",
              background: "var(--tq-surface)",
              border: "1px solid var(--tq-border)",
              borderRadius: "var(--tq-radius-inner)"
            }}
          >
            <Body1 style={{ fontSize: 13.5, color: "var(--tq-text)" }}>
              已连接 · 安装 <span className="tq-tabular">{link.installationId}</span> · 仓库{" "}
              <span className="tq-tabular">{link.repositoryId}</span>
            </Body1>
            <Caption1 className="tq-tabular" style={{ color: "var(--tq-text-muted)", lineHeight: 1.5 }}>
              上次补同步 {link.syncedAt ? new Date(link.syncedAt).toLocaleString() : "尚未执行"}
              。下列记录为已知状态，未收到的检查不计入。断开后将清除该连接的同步缓存，不会卸载 GitHub 端的 App。
            </Caption1>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "flex-end",
              gap: 8,
              flexWrap: "wrap"
            }}
          >
            <div style={{ flex: "1 1 200px", minWidth: 0 }}>
              <Field label="指定 PR 编号（留空读取最近更新的 10 个）">
                <Input
                  type="number"
                  min={1}
                  className="tq-tabular"
                  value={pr}
                  onChange={(_, d) => setPr(d.value)}
                />
              </Field>
            </div>
            <Button
              appearance="outline"
              size="small"
              data-testid="github-app-sync-btn"
              icon={<ArrowSync16Regular />}
              disabled={!list?.slug || busy || (!!pr && (!Number.isSafeInteger(Number(pr)) || Number(pr) < 1))}
              onClick={() => void change(false)}
            >
              立即同步 PR
            </Button>
          </div>

          {link.pulls.length === 0 ? (
            <Caption1 style={{ color: "var(--tq-text-muted)" }}>暂无已知 PR。</Caption1>
          ) : (
            <div style={{ display: "grid", gap: 6 }}>
              {link.pulls.map((r) => (
                <div
                  key={r.pr}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap",
                    padding: "9px 12px",
                    background: "var(--tq-surface)",
                    border: "1px solid var(--tq-border)",
                    borderRadius: "var(--tq-radius-inner)",
                    fontSize: 13
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <span className="tq-tabular mono" style={{ fontWeight: 600, color: "var(--tq-text)" }}>
                      #{r.pr}
                    </span>
                    <span style={{ color: "var(--tq-text-muted)" }}>·</span>
                    <span className={prStatePill(r.state)}>{state[r.state]}</span>
                    <span style={{ color: "var(--tq-text-muted)" }}>·</span>
                    <span className={checkStatePill(r.checks)}>检查{check[r.checks]}</span>
                  </div>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      flexWrap: "wrap",
                      color: "var(--tq-text-secondary)",
                      fontSize: 12.5
                    }}
                  >
                    <span className="mono">{r.branch}</span>
                    <span>→</span>
                    <span className="mono">{r.target}</span>
                    <span className="tq-pill tq-pill-neutral mono tq-tabular">{r.sha.slice(0, 8)}</span>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div style={{ display: "flex", justifyContent: "flex-start" }}>
            <Button
              appearance="subtle"
              size="small"
              data-testid="github-app-disconnect-btn"
              icon={<LinkDismiss20Regular style={{ width: 16, height: 16 }} />}
              disabled={busy}
              onClick={() => void change(true)}
            >
              断开本项目连接
            </Button>
          </div>
        </div>
      ) : list?.slug ? (
        <div style={{ display: "grid", gap: 10 }}>
          <Caption1 style={{ color: "var(--tq-text-secondary)", lineHeight: 1.55 }}>
            这里的授权仅用于补同步 PR 和检查记录，断开后仍同步协作权限。请使用当前 GitHub 管理员账号授权。
          </Caption1>
          <a
            href={"https://github.com/apps/" + list.slug + "/installations/new"}
            target="_blank"
            rel="noopener noreferrer"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              fontSize: 13,
              fontWeight: 500,
              color: "var(--tq-accent-text)",
              textDecoration: "none",
              width: "fit-content"
            }}
          >
            在 GitHub 安装或配置 App
            <Open16Regular aria-hidden="true" />
          </a>

          {url ? (
            <div
              style={{
                display: "grid",
                gap: 8,
                padding: 12,
                background: "var(--tq-surface)",
                border: "1px solid var(--tq-border)",
                borderRadius: "var(--tq-radius-inner)"
              }}
            >
              <a
                target="_blank"
                rel="noopener noreferrer"
                href={url}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 13.5,
                  fontWeight: 600,
                  color: "var(--tq-accent-text)",
                  textDecoration: "none",
                  width: "fit-content"
                }}
              >
                在 GitHub 授权并连接 {repo}
                <Open16Regular aria-hidden="true" />
              </a>
              <Caption1 style={{ color: "var(--tq-text-muted)" }}>
                保留本页，在新标签页完成授权。有效期 5 分钟。
              </Caption1>
              <Button
                appearance="outline"
                size="small"
                onClick={() => cancel.current()}
                style={{ justifySelf: "start" }}
              >
                取消本次连接
              </Button>
            </div>
          ) : (
            <Button
              appearance="outline"
              size="small"
              data-testid="github-app-connect-btn"
              icon={<Link20Regular style={{ width: 16, height: 16 }} />}
              disabled={busy}
              onClick={() => void connect()}
              style={{ justifySelf: "start" }}
            >
              开始连接 GitHub App
            </Button>
          )}
        </div>
      ) : null}
    </section>
  );
}
