"use client";
import { useEffect, useRef, useState } from "react";
import { Body1, Button, Caption1, Field, Input, Select, Subtitle2 } from "@fluentui/react-components";
import { callV1 } from "@/lib/api";
import type { Response } from "@/lib/protocol";

type Listing = Response<"list_github_apps">;
type Link = Response<"connect_github_app">;
const check = { unknown: "未知", pending: "进行中", passed: "通过", failed: "失败" };
const state = { open: "开放", closed: "已关闭", merged: "已合入" };

export function GithubApp({
  projectId,
  token,
  repos,
  cursor,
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
      old ? { ...old, links: [...old.links.filter((l) => l.repo !== repo), ...(value ? [value] : [])] } : old,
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
            { token },
          );
          update(result);
          setNotice("已验证并连接。可立即补同步，读取近期 PR 和检查结果。");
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
          { token },
        );
        update(result);
        const selected = result.pulls.find((r) => r.pr === Number(pr));
        setNotice(
          selected
            ? `补同步时 #${selected.pr} · ${state[selected.state]} · 检查${check[selected.checks]} · ${selected.sha.slice(0, 8)}`
            : "已补同步。页面仅显示服务收到的事实。",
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
    <section style={{ display: "grid", gap: 8, overflowWrap: "anywhere" }}>
      <Subtitle2 as="h2">GitHub App</Subtitle2>
      <Field label="已登记仓库">
        <Select
          value={repo}
          disabled={busy}
          onChange={(e) => {
            cancel.current();
            select(e.target.value);
            setNotice("");
            setPr("");
          }}
        >
          {repos.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </Select>
      </Field>
      {notice && <Body1 role="status">{notice}</Body1>}
      {link ? (
        <>
          <Body1>
            已连接 · 安装 {link.installationId} · 仓库 {link.repositoryId}
          </Body1>
          <Caption1>
            上次补同步 {link.syncedAt ? new Date(link.syncedAt).toLocaleString() : "尚未执行"}
            。下列记录为已知状态，未收到的检查不计入。断开后将清除该连接的同步缓存，不会卸载 GitHub 端的 App。
          </Caption1>
          <Field label="指定 PR 编号（留空读取最近更新的 10 个）">
            <Input type="number" min={1} value={pr} onChange={(_, d) => setPr(d.value)} />
          </Field>
          <Button
            disabled={!list?.slug || busy || (!!pr && (!Number.isSafeInteger(Number(pr)) || Number(pr) < 1))}
            onClick={() => void change(false)}
          >
            补同步
          </Button>
          {link.pulls.length === 0 && <Caption1>暂无已知 PR。</Caption1>}
          {link.pulls.map((r) => (
            <Body1 key={r.pr}>
              #{r.pr} · {state[r.state]} · 检查{check[r.checks]} · {r.branch} → {r.target} ·{" "}
              {r.sha.slice(0, 8)}
            </Body1>
          ))}
          <Button disabled={busy} onClick={() => void change(true)}>
            断开本项目连接
          </Button>
        </>
      ) : list?.slug ? (
        <>
          <Caption1>
            这里的授权仅用于补同步 PR 和检查记录，断开后仍同步协作权限。请使用当前 GitHub 管理员账号授权。
          </Caption1>
          <a
            href={"https://github.com/apps/" + list.slug + "/installations/new"}
            target="_blank"
            rel="noopener noreferrer"
          >
            在 GitHub 安装或配置 App
          </a>
          {url ? (
            <>
              <a target="_blank" rel="noopener noreferrer" href={url}>
                在 GitHub 授权并连接 {repo}
              </a>
              <Caption1>保留本页，在新标签页完成授权。有效期 5 分钟。</Caption1>
              <Button onClick={() => cancel.current()}>取消本次连接</Button>
            </>
          ) : (
            <Button disabled={busy} onClick={() => void connect()}>
              开始连接 GitHub App
            </Button>
          )}
        </>
      ) : null}
    </section>
  );
}
