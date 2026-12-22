import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// Only invoke at known-safe checkpoints in the synthetic browser suite.
export async function matrix(page, state) {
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
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      const overflow = await page.evaluate(() =>
        [...document.querySelectorAll("html, .tq-main-canvas, .tq-sidebar-list")]
          .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
          .map(el => [el.tagName, el.scrollWidth - el.clientWidth]));
      const name = [state, width, theme].join("--");
      assert.deepEqual(overflow, [], name);
      await page.screenshot({
        path: path.join(dir, name + ".png"), animations: "disabled", caret: "hide",
        mask: [page.locator('input[type="password"]:not(:placeholder-shown), [data-testid="issued-agent-token"], [data-testid="minted-mcp-token"], [data-testid="hook-secret"]')]
      });
    }
  }
  await page.setViewportSize(original);
  await select(preference);
}
