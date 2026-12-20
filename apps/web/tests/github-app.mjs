// Loaded by the disposable server test only. No external OAuth navigation or tracing.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";

export async function run(local, actor, setOrigin, setProof) {
  const web = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL("../", import.meta.url),
    env: {
      NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1",
      HOSTNAME: "127.0.0.1",
      PORT: "0",
      TONGQI_API_ORIGIN: local,
      PATH: process.env.PATH,
    },
    stdio: ["ignore", "pipe", "ignore"],
  });
  let browser;
  let phase = "startup";
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Startup timeout")), 15000);
      web.once("exit", () => {
        clearTimeout(timer);
        reject(Error("Startup failed"));
      });
      web.stdout.on("data", (chunk) => {
        const match = /listening on port (\d+)/.exec(String(chunk));
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
    });
    const origin = "http://127.0.0.1:" + port;
    setOrigin(origin);
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH,
      args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    const context = await browser.newContext({ serviceWorkers: "block" });
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(7500);
    await page.addInitScript(
      (auth) => sessionStorage.setItem("tongqi.web.userAuth.v1", JSON.stringify(auth)),
      actor,
    );
    phase = "navigation";
    await page.goto(origin);
    await page.getByTestId("nav-admin").click();
    await page.getByTestId("admin-tab-github").click();
    await page.getByTestId("admin-advanced-integrations").locator("summary").click();
    phase = "start";
    await page.getByTestId("github-app-connect-btn").click();
    phase = "authorize";
    const target = new URL(
      await page.getByRole("link", { name: /在 GitHub 授权并连接/ }).getAttribute("href"),
    );
    if (
      target.origin !== "https://github.com" ||
      target.searchParams.get("redirect_uri") !== origin + "/github/callback"
    )
      throw Error("Bad authorization origin");
    setProof(target.searchParams.get("code_challenge"));
    phase = "callback";
    const callback = await context.newPage();
    const query = new URLSearchParams({ state: target.searchParams.get("state"), code: randomUUID() });
    await callback.goto(origin + "/github/callback?" + query);
    phase = "clear-query";
    if (new URL(callback.url()).search) throw Error("Callback query retained");
    phase = "sync";
    await page.getByTestId("github-app-sync-btn").click();
    phase = "history";
    await page
      .getByText(/#17 .*已合并.*检查通过/)
      .first()
      .waitFor();
    phase = "disconnect";
    await page.getByTestId("github-app-disconnect-btn").click();
    phase = "start";
    await page.getByTestId("github-app-connect-btn").waitFor();
  } catch {
    console.error("Browser step failed", phase);
    throw Error("UI failed");
  } finally {
    await browser?.close();
    if (web.exitCode === null) {
      const exited = once(web, "exit");
      web.kill();
      await exited;
    }
  }
}
