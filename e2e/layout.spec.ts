import { expect, test } from "@playwright/test";
import { closeSheets, member, noHorizontalOverflow } from "./helpers";

test("home, lobby and room fit a phone screen without horizontal scrolling", async ({
  browser,
}, info) => {
  // Contexts created by hand need the project's device emulation re-applied.
  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = info.project.use;
  const a = await member(
    browser,
    {},
    {
      ...(viewport ? { viewport } : {}),
      ...(userAgent ? { userAgent } : {}),
      ...(deviceScaleFactor ? { deviceScaleFactor } : {}),
      ...(isMobile !== undefined ? { isMobile } : {}),
      ...(hasTouch !== undefined ? { hasTouch } : {}),
    },
  );
  const page = a.page;
  await page.goto("http://localhost:4173/?nosw");
  await expect(page.getByTestId("new-room")).toBeVisible();
  await noHorizontalOverflow(page);
  const box = await page.getByTestId("new-room").boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);

  await page.getByTestId("new-room").click();
  await expect(page.getByTestId("enter-room")).toBeVisible();
  await noHorizontalOverflow(page);
  await page.getByTestId("nick").fill("Phone");
  await page.getByTestId("enter-room").click();
  await expect(page.getByTestId("room")).toBeVisible();
  await noHorizontalOverflow(page);
  await expect(page.getByTestId("share-sheet")).toBeVisible();
  await noHorizontalOverflow(page);
  await closeSheets(page);
  await page.getByTestId("toggle-chat").click();
  await expect(page.getByTestId("composer")).toBeVisible();
  await noHorizontalOverflow(page);
  for (const id of ["toggle-mic", "toggle-cam", "toggle-chat", "leave"]) {
    const b = await page.getByTestId(id).boundingBox();
    expect(b?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
  await a.ctx.close();
});

test("at 360 px nothing is cut: offline notice, passphrase, manual codes", async ({
  browser,
}, info) => {
  const { userAgent, deviceScaleFactor, isMobile, hasTouch } = info.project.use;
  const a = await member(
    browser,
    {},
    {
      viewport: { width: 360, height: 740 },
      ...(userAgent ? { userAgent } : {}),
      ...(deviceScaleFactor ? { deviceScaleFactor } : {}),
      ...(isMobile !== undefined ? { isMobile } : {}),
      ...(hasTouch !== undefined ? { hasTouch } : {}),
    },
  );
  const page = a.page;
  // Against 360, not innerWidth: a phone lays an overflowing page out on a wider one.
  const inside = async (testid: string) => {
    const box = await page.getByTestId(testid).boundingBox();
    expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(360);
  };
  const width = () => page.evaluate(() => document.documentElement.scrollWidth);
  await page.goto("http://localhost:4173/?nosw");
  await expect(page.getByTestId("new-room")).toBeVisible();
  await a.ctx.setOffline(true);
  await expect(page.getByTestId("offline")).toBeVisible();
  await inside("offline");
  await a.ctx.setOffline(false);
  await expect(page.getByTestId("offline")).toHaveCount(0);

  await page.getByRole("button", { name: "Add a room passphrase (optional)" }).click();
  const field = page.getByPlaceholder("Shared separately from the link");
  await field.fill("correct horse battery staple");
  await expect(field).toHaveAttribute("type", "password");
  await page.getByRole("button", { name: "Show passphrase" }).click();
  await expect(field).toHaveAttribute("type", "text");
  expect(await width()).toBeLessThanOrEqual(360);

  await page.getByTestId("new-room").click();
  await page.getByTestId("enter-room").click();
  await expect(page.getByTestId("share-sheet")).toBeVisible({ timeout: 60_000 });
  await page.getByTestId("manual-tab").click();
  expect(await width()).toBeLessThanOrEqual(360);
  const size = await page
    .getByTestId("manual-input")
    .evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
  expect(size).toBeGreaterThanOrEqual(16);
  await a.ctx.close();
});
