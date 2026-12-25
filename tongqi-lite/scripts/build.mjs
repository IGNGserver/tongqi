#!/usr/bin/env node
// Build host-specific installable packages under dist/.
// Sources live in src/ (plain Node ESM); skills text in templates/SKILL.md.
// This script is regex-free, dependency-free and safe to re-run: dist/ is rebuilt.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const DIST = path.join(ROOT, "dist");
const SRC = path.join(ROOT, "src");
const SKILL_SRC = path.join(ROOT, "templates", "SKILL.md");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const VERSION = pkg.version;
const LICENSE = path.join(ROOT, "LICENSE");
const NOTICE = path.join(ROOT, "NOTICE");
const README = path.join(ROOT, "README.md");
const NODE = process.execPath;

const DESCRIPTION =
  "同契轻量协作：本地优先的 MCP 工具，让同一项目里的 AI 编程助手共享任务、修改范围、接口契约和消息，在动手前发现冲突。";

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

function stageRuntime(hostDir) {
  fs.cpSync(SRC, path.join(hostDir, "runtime", "src"), { recursive: true });
  fs.chmodSync(path.join(hostDir, "runtime", "src", "bin", "tongqi-mcp.mjs"), 0o755);
  fs.copyFileSync(LICENSE, path.join(hostDir, "LICENSE"));
  fs.copyFileSync(NOTICE, path.join(hostDir, "NOTICE"));
  if (fs.existsSync(README)) fs.copyFileSync(README, path.join(hostDir, "README.md"));
}

function stageSkill(hostDir) {
  const skillDir = path.join(hostDir, "skills", "tongqi-lite");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.copyFileSync(SKILL_SRC, path.join(skillDir, "SKILL.md"));
}

function claudeBuild() {
  const dir = path.join(DIST, "claude");
  stageRuntime(dir);
  stageSkill(dir);
  writeJson(path.join(dir, ".claude-plugin", "plugin.json"), {
    name: "tongqi-lite",
    version: VERSION,
    description: DESCRIPTION,
    author: { name: "Tongqi Lite contributors" },
    homepage: "https://github.com/IGNGserver/tongqi",
    repository: "https://github.com/IGNGserver/tongqi",
    license: "Apache-2.0",
    keywords: ["tongqi", "collaboration", "mcp", "multi-agent"],
  });
  // Claude expands ${CLAUDE_PLUGIN_ROOT} in plugin MCP server configs.
  writeJson(path.join(dir, ".mcp.json"), {
    mcpServers: {
      tongqi: {
        type: "stdio",
        command: "node",
        args: ["${CLAUDE_PLUGIN_ROOT}/runtime/src/bin/tongqi-mcp.mjs"],
      },
    },
  });
  writeJson(path.join(dir, "INSTALL.json"), {
    host: "claude-code",
    pluginDir: path.relative(ROOT, dir),
    validate: `claude plugin validate --strict ${JSON.stringify(dir)}`,
    try: `claude --plugin-dir ${JSON.stringify(dir)}`,
    marketplaceDir: path.relative(ROOT, path.join(DIST, "claude-marketplace")),
    install: [
      `claude plugin marketplace add ${JSON.stringify(path.join(DIST, "claude-marketplace"))}`,
      "claude plugin install tongqi-lite@tongqi-local",
    ],
    note: "Claude Code sets CLAUDE_PROJECT_DIR; if it is absent, call the first tongqi_context with root=<project absolute path>. The bundled skill teaches this.",
  });

  // Optional local marketplace so the same build can be installed with `claude plugin install`.
  const mp = path.join(DIST, "claude-marketplace");
  fs.cpSync(dir, path.join(mp, "plugins", "tongqi-lite"), { recursive: true });
  writeJson(path.join(mp, ".claude-plugin", "marketplace.json"), {
    name: "tongqi-local",
    owner: { name: "Tongqi Lite contributors" },
    plugins: [
      {
        name: "tongqi-lite",
        source: "./plugins/tongqi-lite",
        description: DESCRIPTION,
        version: VERSION,
        author: { name: "Tongqi Lite contributors" },
        category: "productivity",
      },
    ],
  });
}

function codexBuild() {
  const dir = path.join(DIST, "codex");
  stageRuntime(dir);
  stageSkill(dir);
  writeJson(path.join(dir, ".codex-plugin", "plugin.json"), {
    name: "tongqi-lite",
    version: VERSION,
    description: DESCRIPTION,
    author: { name: "Tongqi Lite contributors" },
    homepage: "https://github.com/IGNGserver/tongqi",
    repository: "https://github.com/IGNGserver/tongqi",
    license: "Apache-2.0",
    keywords: ["tongqi", "collaboration", "mcp", "multi-agent", "codex"],
    skills: "./skills/",
    mcpServers: "./.mcp.json",
    interface: {
      displayName: "同契 · 轻量协作",
      shortDescription: "让 Codex 与其他 AI 编程助手共享修改范围，提前发现冲突。",
      longDescription: DESCRIPTION,
      developerName: "Tongqi Lite contributors",
      category: "Productivity",
      capabilities: ["Interactive", "Write"],
      brandColor: "#C4552D",
      defaultPrompt: "用同契看看当前项目里其他助手正在改什么，再开始工作。",
    },
  });
  // Codex resolves cwd "." to the plugin root and runs ./ scripts relative to it.
  writeJson(path.join(dir, ".mcp.json"), {
    mcpServers: {
      tongqi: {
        command: "./runtime/src/bin/tongqi-mcp.mjs",
        args: [],
        cwd: ".",
      },
    },
  });
  writeJson(path.join(dir, "INSTALL.json"), {
    host: "codex",
    pluginDir: path.relative(ROOT, dir),
    marketplaceDir: path.relative(ROOT, path.join(DIST, "codex-marketplace")),
    install: [
      `codex plugin marketplace add ${JSON.stringify(path.join(DIST, "codex-marketplace"))}`,
      "codex plugin add tongqi-lite@tongqi-local",
    ],
    note: "If auto-detection fails, call the first tongqi_context with root=<project absolute path>. The bundled skill teaches this.",
  });

  // Codex installs from marketplaces only. Reproduce the OpenAI-bundled layout:
  // <marketplace>/.agents/plugins/marketplace.json + <marketplace>/plugins/<name>.
  const mp = path.join(DIST, "codex-marketplace");
  fs.cpSync(dir, path.join(mp, "plugins", "tongqi-lite"), { recursive: true });
  writeJson(path.join(mp, ".agents", "plugins", "marketplace.json"), {
    name: "tongqi-local",
    interface: { displayName: "Tongqi Local" },
    plugins: [
      {
        name: "tongqi-lite",
        source: { source: "local", path: "./plugins/tongqi-lite" },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
        category: "Productivity",
      },
    ],
  });
}

function dshBuild() {
  const dir = path.join(DIST, "deepseek-harness");
  stageRuntime(dir);
  stageSkill(dir);
  writeJson(path.join(dir, "package.json"), {
    name: "tongqi-lite-dsh",
    version: VERSION,
    private: true,
    description: DESCRIPTION,
    license: "Apache-2.0",
    files: ["cordis.patch.yml", "runtime", "skills", "README.md", "LICENSE", "NOTICE"],
    dsh: { bundle: { patch: "./cordis.patch.yml" } },
  });
  // DSH's mcp-client must receive an absolute command; Node is already running this build.
  const command = JSON.stringify(NODE);
  const entry = JSON.stringify(path.join(dir, "runtime", "src", "bin", "tongqi-mcp.mjs"));
  fs.writeFileSync(
    path.join(dir, "cordis.patch.yml"),
    [
      "# Generated by scripts/build.mjs — re-run build after moving this repo.",
      "# The profile loader copies this file; command and args must stay absolute.",
      "- insert:",
      "    - id: tongqi-lite",
      "      name: '@deepseek-ai/dsh-mcp-client'",
      "      config:",
      "        serverName: tongqi",
      "        transport: stdio",
      `        command: ${command}`,
      "        args:",
      `          - ${entry}`,
      "        toolCallTimeoutMs: 30000",
      "        failOnStartupError: false",
      "",
    ].join("\n"),
  );
  writeJson(path.join(dir, "INSTALL.json"), {
    host: "deepseek-harness",
    bundleDir: path.relative(ROOT, dir),
    install: [
      "Install this bundle directory through DSH plugin_manager install_bundle (or DSH's plugin UI), using its absolute path.",
      "Then call mcp__tongqi__tongqi_context once with root=<project absolute path>.",
    ],
    skill: "DSH does not auto-load skills from an MCP config-only bundle. The installer can copy skills/tongqi-lite/SKILL.md to ~/.dsh/skills/tongqi-lite/SKILL.md.",
  });
}

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });
claudeBuild();
codexBuild();
dshBuild();
console.log(`Built tongqi-lite ${VERSION} → ${path.relative(ROOT, DIST)}/`);
console.log("  claude/  codex/  deepseek-harness/");
console.log("  claude-marketplace/  codex-marketplace/");
