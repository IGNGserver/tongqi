"use client";

import { useEffect, useRef, useState } from "react";
import { Button, Spinner } from "@fluentui/react-components";
import {
  ArrowLeft20Regular,
  ArrowRight20Regular,
  ArrowSync20Regular,
  BranchFork24Regular,
  Checkmark16Regular,
  ErrorCircle20Regular,
  Key20Regular,
  Open20Regular
} from "@fluentui/react-icons";
import { githubCallback, setupRequest, type SetupSession, type SetupStatus } from "@/lib/setup";
import type { StoredUserAuth } from "@/lib/storage";
import { AuthView } from "./AuthView";
import { ThemeSwitcher } from "./ThemeSwitcher";

const steps = ["验证部署", "注册应用", "确认账号", "进入中枢"];
const titles = ["欢迎使用同契", "注册 GitHub App", "确认中枢管理员", "安装完成"];

function lockedMessage(reason: SetupStatus["reason"]) {
  switch (reason) {
    case "existing":
      return "检测到已有的中枢数据，首次安装已关闭。请让部署者恢复原 GitHub App 的配置和密钥后重启服务。";
    case "https":
      return "请使用本站的 HTTPS 地址打开面板，并让部署者检查反向代理是否保留了原始 Host 和 Origin。";
    default:
      return "安装密钥尚未就绪。请让部署者在 .env 或 .env.external 中为 TONGQI_SETUP_TOKEN 和 TONGQI_SETUP_KEY 分别设置独立的 64 位十六进制随机值，然后重新创建中枢服务。";
  }
}

type SetupProps = {
  notice?: string | null;
  onAuthenticated: (auth: StoredUserAuth) => void;
};

export function SetupView({ notice, onAuthenticated }: SetupProps) {
  const [status, setStatus] = useState<SetupStatus>();
  const [attempt, setAttempt] = useState(0);
  const [session, setSession] = useState<SetupSession | null>(null);
  const [account, setAccount] = useState<StoredUserAuth>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [waitingUntil, setWaitingUntil] = useState("");
  const token = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const app = session?.app;
  const step = account ? 3 : app ? 2 : session ? 1 : 0;

  useEffect(() => {
    const controller = new AbortController();
    setupRequest("status", {}, controller.signal)
      .then((result) => {
        if (!["configured", "setup", "locked"].includes(result?.phase)) throw Error();
        if (controller.signal.aborted) return;
        if (result.phase === "setup" && location.protocol !== "https:")
          setStatus({ phase: "locked", reason: "https" });
        else setStatus(result);
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        if (failure instanceof Error && failure.message === "FORBIDDEN")
          setStatus({ phase: "locked", reason: "https" });
        else setError("无法读取安装状态，请检查网络和中枢服务后重试。");
      });
    return () => {
      controller.abort();
      pending.current?.abort();
    };
  }, [attempt]);

  function recheck(message = "") {
    setError(message);
    setSession(null);
    setStatus(undefined);
    setAttempt((value) => value + 1);
  }

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    try {
      await action(controller.signal);
    } catch (failure) {
      switch (failure instanceof Error ? failure.message : "") {
        case "UNAUTHENTICATED":
          setSession(null);
          setError(
            session ? "安装会话已过期。重新输入口令即可恢复进度。" : "安装口令无效，请核对后重试。"
          );
          break;
        case "CONFLICT":
          recheck("安装进度已变化。请回到原安装地址，重新验证部署权限以继续。");
          break;
        case "LOCKED":
          recheck();
          break;
        case "FORBIDDEN":
          setError(
            app
              ? "未能核对注册身份。请确认正在使用注册应用的个人账号，并检查 GitHub 授权和网络后重试。无需重新注册。"
              : "无法验证应用。请检查本站地址、网络和只读权限。组织名不能证明注册人身份，请用个人账号注册。重试前请在 GitHub 核对是否已创建多余的应用。"
          );
          break;
        case "POPUP":
          setError("浏览器阻止了新窗口。请允许本站打开弹窗，然后重试。");
          break;
        case "CALLBACK":
          setError("回调地址或参数异常，请核对本站地址及反向代理配置。");
          break;
        case "EXPIRED":
        case "CANCELLED":
          setError("本次 GitHub 操作已取消或超时。请关闭旧窗口，在此重新发起。");
          break;
        default:
          setError("请求未完成。请检查网络后重试，或刷新页面并重新验证口令以核对进度。");
      }
    } finally {
      pending.current = null;
      setWaitingUntil("");
      setBusy(false);
    }
  }

  function unlock() {
    const value = token.current!.value.trim();
    token.current!.value = "";
    void run(async (signal) => {
      const next = await setupRequest("unlock", { token: value }, signal);
      if (!/^[\w-]{43}$/.test(next.binding)) throw Error();
      setSession(next);
      if (next.expired)
        setError("待确认的应用已超过 24 小时，本站已清除配置。请重新注册，并在 GitHub 检查之前创建的应用。");
    });
  }

  function connect({ binding, app }: SetupSession) {
    void run(async (signal) => {
      const popup = window.open("about:blank", "_blank");
      if (!popup) throw Error("POPUP");
      popup.opener = null;
      try {
        const start = await setupRequest(app ? "authorize" : "manifest", { binding }, signal);
        setWaitingUntil(new Date(Date.now() + start.validForMs).toLocaleTimeString("zh-CN"));
        let callback;
        try {
          callback = await githubCallback(popup, start, signal);
        } catch (failure) {
          setWaitingUntil("");
          popup.close();
          // The local cancellation signal has already fired. Close the same
          // challenge on the server with a separate, bounded request.
          await setupRequest("stop", { binding, state: start.state }, AbortSignal.timeout(5000));
          throw failure;
        }
        setWaitingUntil("");
        if (app) {
          const { token, userId, username } = await setupRequest("finish", { binding, ...callback }, signal);
          setAccount({ token, userId, username });
          setSession(null);
        } else {
          const result = await setupRequest("convert", { binding, ...callback }, signal);
          setSession({ binding, app: result.app });
        }
      } finally {
        popup.close();
      }
    });
  }

  function leave({ binding }: SetupSession) {
    void run(async (signal) => {
      await setupRequest("cancel", { binding }, signal);
      recheck();
    });
  }

  function reset({ binding }: SetupSession) {
    if (
      !window.confirm("清除本次待确认的应用配置并重新注册？GitHub 上的应用仍会保留，请自行清理误建的应用。")
    )
      return;
    void run(async (signal) => {
      await setupRequest("reset", { binding }, signal);
      setSession({ binding, app: null });
    });
  }

  if (status?.phase === "configured") {
    return <AuthView notice={notice} onAuthenticated={onAuthenticated} />;
  }

  if (!status && !error) {
    return (
      <main className="setup" id="main-content">
        <div
          className="tq-card"
          style={{
            padding: "28px 36px",
            display: "grid",
            placeItems: "center",
            gap: 12
          }}
        >
          <Spinner label="正在检查中枢配置…" />
        </div>
      </main>
    );
  }

  return (
    <main className="setup" id="main-content">
      <div className="setup-panel">
        <aside className="setup-rail">
          <div className="setup-brand">
            <BranchFork24Regular aria-hidden="true" /> 同契 <span>首次安装</span>
          </div>
          <ol aria-label="安装进度">
            {steps.map((label, index) => (
              <li
                key={label}
                aria-current={step === index ? "step" : undefined}
                data-done={step > index}
              >
                <span className="tq-tabular">
                  {step > index ? <Checkmark16Regular aria-label="已完成" /> : index + 1}
                </span>
                {label}
              </li>
            ))}
          </ol>
          <span className="setup-origin mono">{location.origin}</span>
        </aside>

        <section className="setup-stage" aria-labelledby="setup-title">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              flexWrap: "wrap"
            }}
          >
            <small className="tq-tabular" style={{ fontWeight: 600 }}>
              第 {step + 1} 步，共 {steps.length} 步
            </small>
            <ThemeSwitcher compact />
          </div>

          <header aria-live="polite" style={{ marginTop: -6 }}>
            <h1 id="setup-title">{titles[step]}</h1>
          </header>

          {step === 0 && (
            <p style={{ color: "var(--tq-text-secondary)" }}>
              先验证部署权限，再到 GitHub
              注册应用。完成身份核验后，注册应用的个人账号将成为本站唯一的中枢管理员。
            </p>
          )}

          {(status?.phase === "locked" || error) && (
            <div role="alert" className="setup-alert">
              <ErrorCircle20Regular aria-hidden="true" />
              <span>{status?.phase === "locked" ? lockedMessage(status.reason) : error}</span>
            </div>
          )}

          {status?.phase !== "setup" ? (
            <div className="setup-actions">
              <Button appearance="outline" icon={<ArrowSync20Regular />} onClick={() => recheck()}>
                重新检查
              </Button>
            </div>
          ) : account ? (
            <>
              <p style={{ color: "var(--tq-text)" }}>
                <strong>@{account.username}</strong> 已通过 GitHub 验证并绑定为中枢管理员。
              </p>
              <p className="setup-note" style={{ color: "var(--tq-text-secondary)" }}>
                接下来，在「管理本站准入」邀请成员（包括自己）。安装应用后按仓库批准权限，再同步 GitHub 权限。
              </p>
              <div className="setup-actions">
                <Button
                  appearance="primary"
                  size="large"
                  icon={<ArrowRight20Regular />}
                  iconPosition="after"
                  onClick={() => onAuthenticated(account)}
                >
                  进入中枢
                </Button>
              </div>
            </>
          ) : !session ? (
            <form
              method="post"
              autoComplete="off"
              onSubmit={(event) => {
                event.preventDefault();
                unlock();
              }}
            >
              <label htmlFor="setup-token" style={{ fontWeight: 500, fontSize: 13.5 }}>
                安装口令
              </label>
              <div className="setup-token">
                <Key20Regular aria-hidden="true" />
                <input
                  id="setup-token"
                  ref={token}
                  type="password"
                  autoComplete="one-time-code"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="粘贴 TONGQI_SETUP_TOKEN 的值"
                  required
                  disabled={busy}
                />
              </div>
              <p className="setup-hint">
                请在服务器部署目录的 <code className="mono">.env</code> 或{" "}
                <code className="mono">.env.external</code> 文件中查找此值。
                请勿输入加密密钥或 GitHub 密码。普通成员请等待部署者完成安装。
              </p>
              <div className="setup-actions">
                <Button
                  appearance="primary"
                  type="submit"
                  disabled={busy}
                  size="large"
                  icon={<ArrowRight20Regular />}
                  iconPosition="after"
                >
                  {busy ? "正在验证…" : "验证并继续"}
                </Button>
              </div>
            </form>
          ) : (
            <>
              {app ? (
                <>
                  <p style={{ color: "var(--tq-text-secondary)" }}>
                    请用注册应用的个人账号登录 GitHub。只有数字 ID 一致才会绑定管理员。待确认配置保留 24
                    小时。
                  </p>
                  <div className="setup-note" style={{ display: "grid", gap: 4 }}>
                    <div>
                      <strong>@{app.login}</strong> ·{" "}
                      <span className="tq-tabular">GitHub ID {app.githubId}</span>
                    </div>
                    <div>
                      应用 · <span className="mono">{app.slug}</span>
                    </div>
                    <div>
                      确认截止时间 ·{" "}
                      <time className="tq-tabular" dateTime={app.expiresAt}>
                        {new Date(app.expiresAt).toLocaleString("zh-CN")}
                      </time>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <p style={{ color: "var(--tq-text-secondary)" }}>
                    在 GitHub 使用将担任管理员的个人账号，输入应用名称并确认创建。回调地址、Webhook
                    和只读权限已填好。
                  </p>
                  <p className="setup-note" style={{ color: "var(--tq-text-secondary)" }}>
                    请选择个人账号注册。此应用对外公开，之后也能安装到组织仓库。本站仍按邀请和逐仓审批开放访问。
                  </p>
                </>
              )}
              <p className="setup-hint" role="status">
                {waitingUntil
                  ? `请在 ${waitingUntil} 前于新窗口完成 GitHub 操作。未返回时可停止等待并重试。`
                  : "请保留本页。每次 GitHub 操作最多 10 分钟，安装会话有效 30 分钟。刷新后可重新输入口令恢复进度。"}
              </p>
              <div className="setup-actions">
                {waitingUntil ? (
                  <Button appearance="outline" onClick={() => pending.current?.abort()}>
                    停止等待
                  </Button>
                ) : (
                  <>
                    <Button
                      appearance="outline"
                      icon={<ArrowLeft20Regular />}
                      disabled={busy}
                      onClick={() => leave(session)}
                    >
                      {app ? "返回验证部署" : "返回上一步"}
                    </Button>
                    {app && (
                      <Button appearance="subtle" disabled={busy} onClick={() => reset(session)}>
                        重新注册
                      </Button>
                    )}
                    <Button
                      appearance="primary"
                      size="large"
                      icon={<Open20Regular />}
                      iconPosition="after"
                      disabled={busy}
                      onClick={() => connect(session)}
                    >
                      {busy ? "正在处理…" : app ? "验证 GitHub 账号" : "前往 GitHub 注册"}
                    </Button>
                  </>
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
