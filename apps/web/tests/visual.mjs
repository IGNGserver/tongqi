import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// Only invoke at known-safe checkpoints in the synthetic browser suite.
export async function matrix(page, state, openOverlay) {
  const dir = process.env.TONGQI_MATRIX_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  const original = page.viewportSize();
  const preference = await page.evaluate(() => localStorage.getItem("tongqi.web.theme.v1") || "system");
  const select = async (choice) => {
    await page.getByTestId("theme-option-" + choice).click();
    await page.waitForFunction((mode) => mode === "system" || document.documentElement.dataset.theme === mode, choice);
  };
  for (const [width, height] of [[1280, 860], [375, 812]]) {
    await page.setViewportSize({ width, height });
    for (const theme of ["light", "dark"]) {
      await select(theme);
      if (openOverlay) await openOverlay(width);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      const overflow = await page.evaluate(() =>
        [...document.querySelectorAll("html, .tq-main-canvas, .tq-sidebar-list, .fui-PopoverSurface, .fui-Drawer")]
          .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
          .map(el => [el.tagName, el.scrollWidth - el.clientWidth]));
      const name = [state, width, theme].join("--");
      assert.deepEqual(overflow, [], name);
      await page.screenshot({
        path: path.join(dir, name + ".png"), animations: "disabled", caret: "hide",
        mask: [page.locator('input[type="password"]:not(:placeholder-shown), [data-testid="issued-agent-token"], [data-testid="minted-mcp-token"], [data-testid="hook-secret"]')]
      });
      if (openOverlay) await page.keyboard.press("Escape");
    }
  }
  await page.setViewportSize(original);
  await select(preference);
}

// Only vary synthetic snapshots from the loopback mock. Keep requests and auth unchanged.
export async function overviewExamples(page) {
  if (!process.env.TONGQI_MATRIX_DIR) return;
  await matrix(page, "account", async () => {
    await page.getByTestId("user-menu-trigger").click();
    await page.getByTestId("user-menu-signout").waitFor();
  });
  await matrix(page, "repo-filter", async width => {
    if (width <= 900) await page.getByRole("button", { name: "切换仓库侧边栏" }).click();
    await page.getByLabel("筛选左侧仓库列表").fill("atlas");
  });
  const snapshot = "**/v1/get_context";
  for (const example of ["reply", "quiet", "fresh"]) {
    await page.route(snapshot, async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.conflicts = [];
      if (example === "fresh") {
        data.messages = [];
        data.tasks = [];
        data.contracts = [];
        data.sessions = [];
      } else {
        for (const message of data.messages) message.needsReply = example === "reply";
      }
      await route.fulfill({ json: data });
    });
    await page.reload();
    await page.getByTestId("activity-feed").waitFor();
    assert.equal(await page.getByRole("heading", { name: /需要处理/ }).count(), Number(example === "reply"));
    await matrix(page, "overview-" + example);
    if (example === "reply") {
      await page.getByRole("link").filter({ hasText: "待回复" }).filter({ hasText: "游标" }).click();
      await page.getByText("返回全部讨论", { exact: true }).waitFor();
      await matrix(page, "thread");
      await page.goBack();
    }
    await page.unroute(snapshot);
  }
  await page.reload();
  await page.getByTestId("kpi-tasks").waitFor();
}
