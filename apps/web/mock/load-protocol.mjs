import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

const webDir = path.resolve(import.meta.dirname, "..");
const zodEntry = pathToFileURL(path.join(webDir, "node_modules/zod/index.js")).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "zod") {
      return { url: zodEntry, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
});

const protocolPath = pathToFileURL(
  path.resolve(webDir, "../../packages/protocol/v1.ts")
).href;
const accessProtocolPath = pathToFileURL(
  path.resolve(webDir, "../../packages/protocol/access.ts")
).href;

export const protocol = await import(protocolPath);
export const accessProtocol = await import(accessProtocolPath);
export const fixtureFlowPath = path.resolve(
  webDir,
  "../../packages/protocol/fixtures/flow.json"
);
