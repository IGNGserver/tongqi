"use client";

import { useEffect, useState } from "react";
import { Body1, Button, Caption1, Subtitle2, Tab, TabList } from "@fluentui/react-components";
import { Checkmark16Regular, Copy16Regular } from "@fluentui/react-icons";
import { TqSegmentedControl } from "@/components/ui";
import { mcpSnippets } from "@/lib/mcpSnippets";

const clients = {
  codex: "Codex",
  opencode: "OpenCode",
  dsh: "DSH",
  verify: "验证 · curl"
};

function CopyButton({ text, label }: { text: string; label: string }) {
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(""), 2500);
    return () => clearTimeout(timer);
  }, [feedback]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback("已复制");
    } catch {
      setFeedback("请手动选择复制");
    }
  }

  return (
    <Button
      type="button"
      size="small"
      appearance="outline"
      icon={feedback === "已复制" ? <Checkmark16Regular /> : <Copy16Regular />}
      onClick={copy}
    >
      <span aria-live="polite">{feedback || label}</span>
    </Button>
  );
}

export function RepoSessionHint({ onOpen }: { onOpen: () => void }) {
  const command = "tongqi session open --device local --harness Codex";
  return (
    <div className="tq-stack-xs">
      <Body1>
        创建或轮换仓库级令牌前，请在目标仓库的「在线设备」点击「开启协作」，在最近一次心跳后 90 秒内重试。
      </Body1>
      <div className="tq-row">
        <Button type="button" size="small" appearance="outline" onClick={onOpen}>
          前往在线设备
        </Button>
        <Caption1 className="tq-secondary">或在已登录并选好项目的 CLI 中运行</Caption1>
        <code className="mono">{command}</code>
        <CopyButton text={command} label="复制会话命令" />
      </div>
    </div>
  );
}

export function McpQuickConnectPanel({ endpoint }: { endpoint: string }) {
  const [client, setClient] = useState<keyof typeof clients>("codex");
  const [mode, setMode] = useState<"http" | "stdio">("http");
  const snippets = mcpSnippets(endpoint);
  const config = client === "verify" ? null : snippets[client];
  const text = config ? config[mode] : snippets.verify;

  return (
    <section className="tq-card tq-stack-md" aria-labelledby="quick-connect-title">
      <div className="tq-row-between">
        <Subtitle2 as="h2" id="quick-connect-title" className="tq-text-main" style={{ margin: 0 }}>
          快速接入 · Quick Connect
        </Subtitle2>
        <a className="tq-link-inline" href="https://github.com/IGNGserver/tongqi/blob/main/docs/clients.md"
          target="_blank" rel="noreferrer">
          客户端指南 ↗
        </a>
      </div>
      <div className="tq-stack-xs">
        <Body1>
          <strong>HTTP 直连</strong>　只需<a className="tq-link-inline" href="#mcp-tokens">创建令牌</a>并选择访问范围，无需安装 CLI。适合查看上下文和检查冲突。
        </Body1>
        <Body1>
          <strong>CLI stdio + Git 钩子</strong>　适合认领任务和提交代码。post-commit 自动记录改动路径，心跳每 30 秒续期一次，租约有效期为 90 秒。
        </Body1>
      </div>

      <TabList
        aria-label="MCP 客户端与验证"
        size="small"
        style={{ flexWrap: "wrap" }}
        selectedValue={client}
        onTabSelect={(_, data) => setClient(data.value as keyof typeof clients)}
      >
        {Object.entries(clients).map(([value, name]) => (
          <Tab key={value} id={`mcp-tab-${value}`} value={value} aria-controls="mcp-snippet">
            {name}
          </Tab>
        ))}
      </TabList>
      <div id="mcp-snippet" role="tabpanel" aria-labelledby={`mcp-tab-${client}`} className="tq-stack-sm">
        <div className="tq-row-between">
          {config && (
            <TqSegmentedControl
              ariaLabel="接入方式"
              size="small"
              value={mode}
              onChange={setMode}
              options={[{ value: "http", label: "HTTP 直连" }, { value: "stdio", label: "CLI stdio" }]}
            />
          )}
          <div className="tq-row">
            <Caption1 className="mono tq-secondary">{config?.file ?? "Bash · initialize"}</Caption1>
            <CopyButton key={text} text={text} label={config ? "复制配置" : "复制验证命令"} />
          </div>
        </div>
        <Caption1 className="tq-secondary">
          {!config ? (
            <>在已设置 TONGQI_MCP_TOKEN 的终端运行。返回 HTTP 200 且 result.serverInfo.name 为 tongqi 即接入成功。</>
          ) : mode === "http" ? (
            <>将令牌设为客户端环境变量 <code>TONGQI_MCP_TOKEN</code>，合并配置后重启客户端，再用 curl 验证。请保留配置中的变量引用。</>
          ) : (
            <>确保 PATH 中有 tongqi，在工作区打开会话，用 tongqi heartbeat --loop 保持在线。安装钩子请运行 tongqi hooks install。</>
          )}
          {client === "opencode" && " 沿用旧版配置时，将 tongqi 从 mcp.servers 移到 mcp 下。"}
          {client === "dsh" && mode === "http" && " 需启用 DSH 本地凭据提供方以读取环境变量。"}
        </Caption1>
        <pre className="mono tq-code-box" tabIndex={0}><code>{text}</code></pre>
      </div>
      <Caption1 className="tq-muted">
        支持 instructions 的同契版本会在 MCP 初始化时自动下发协作说明。项目约定可补充到 AGENTS.md。
      </Caption1>
    </section>
  );
}
