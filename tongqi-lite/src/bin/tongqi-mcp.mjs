#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TongqiService } from "../service.mjs";
import { startStdioServer } from "../server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
// dist/<host>/runtime/bin/tongqi-mcp.mjs → dist/<host>
const pluginRoot = path.resolve(here, "..", "..");

const env = { ...process.env };
const argv = process.argv.slice(2);
let rootArg = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--root" && argv[i + 1]) {
    rootArg = argv[i + 1];
    i++;
  }
}
if (rootArg) env.TONGQI_LITE_ROOT = path.resolve(process.cwd(), rootArg);

const roots = [];
const extraRoots = String(env.TONGQI_LITE_ROOTS ?? "");
if (extraRoots.trim()) {
  for (const part of extraRoots.split(path.delimiter)) {
    if (part.trim()) roots.push(part);
  }
}

const service = new TongqiService({ env, cwd: process.cwd(), pluginRoot, roots });
startStdioServer({ service });
