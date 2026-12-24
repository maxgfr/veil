import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";
import { closeSheets, createRoom, joinRoom, member, waitLinks, waitMembers } from "./helpers";

/** No save picker: files go to private storage. */
function noSavePicker(): void {
  delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
}

async function download(page: Page, testid: string): Promise<Buffer> {
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId(testid).click(),
  ]);
  const path = await file.path();
  return readFile(path);
}

test("a recording gives everyone a REC indicator and saves video and audio", async ({
  browser,
}) => {
  const a = await member(browser);
  const b = await member(browser);
  await a.ctx.addInitScript(noSavePicker);
  await b.ctx.addInitScript(noSavePicker);
  const link = await createRoom(a, "Ada");
  await joinRoom(b, link, "Bob");
  await closeSheets(b.page);
  await waitMembers(a.page, 1);
  await waitLinks(a.page, 1);

  await a.page.getByTestId("toggle-cam").click();
  await a.page.getByTestId("toggle-mic").click();
  await b.page.getByTestId("toggle-cam").click();
  await expect(a.page.getByTestId("video-remote")).toBeVisible({ timeout: 20_000 });

  await a.page.getByTestId("toggle-record").click();
  await expect(b.page.getByTestId("rec-indicator")).toHaveAttribute(
    "aria-label",
    "Ada is recording",
  );
  await expect(b.page.getByText("Ada started recording")).toBeVisible();
  await expect(a.page.getByTestId("rec-indicator")).toBeVisible();

  // Let a few chunks come in.
  await a.page.waitForTimeout(3000);
  await a.page.getByTestId("toggle-record").click();
  await expect(a.page.getByTestId("recording-sheet")).toBeVisible();
  await expect(b.page.getByTestId("rec-indicator")).toHaveCount(0, { timeout: 20_000 });

  const video = await download(a.page, "recording-video");
  expect(video.length).toBeGreaterThan(0);
  expect(video.subarray(0, 4).toString("hex")).toBe("1a45dfa3");
  const audio = await download(a.page, "recording-audio");
  expect(audio.length).toBeGreaterThan(0);

  expect(a.errors).toEqual([]);
  expect(b.errors).toEqual([]);
  await a.ctx.close();
  await b.ctx.close();
});

test("a new recording releases the previous one's files, and the new files still work", async ({
  browser,
}) => {
  const a = await member(browser);
  await a.ctx.addInitScript(noSavePicker);
  await a.ctx.addInitScript(() => {
    const w = window as { revoked?: string[] };
    const revoke = URL.revokeObjectURL.bind(URL);
    w.revoked = [];
    URL.revokeObjectURL = (url) => {
      w.revoked?.push(url);
      revoke(url);
    };
  });
  await createRoom(a, "Ada");
  await closeSheets(a.page);
  await a.page.getByTestId("toggle-cam").click();
  await a.page.getByTestId("toggle-mic").click();
  const revoked = () => a.page.evaluate(() => (window as { revoked?: string[] }).revoked ?? []);

  await a.page.getByTestId("toggle-record").click();
  await a.page.waitForTimeout(1500);
  await a.page.getByTestId("toggle-record").click();
  await expect(a.page.getByTestId("recording-sheet")).toBeVisible();
  const first = await a.page.getByTestId("recording-video").getAttribute("href");
  expect(first).toMatch(/^blob:/);
  expect(await revoked()).not.toContain(first);
  await download(a.page, "recording-video");
  await a.page.getByTestId("recording-kept").click();
  await a.page.keyboard.press("Escape");
  await expect(a.page.getByTestId("recording-sheet")).toBeHidden();

  await a.page.getByTestId("toggle-record").click();
  await a.page.waitForTimeout(1500);
  await a.page.getByTestId("toggle-record").click();
  await expect(a.page.getByTestId("recording-sheet")).toBeVisible();
  const second = await a.page.getByTestId("recording-video").getAttribute("href");
  expect(second).not.toBe(first);
  expect(await revoked()).toContain(first);
  expect(await revoked()).not.toContain(second);
  const video = await download(a.page, "recording-video");
  expect(video.subarray(0, 4).toString("hex")).toBe("1a45dfa3");

  expect(a.errors).toEqual([]);
  await a.ctx.close();
});

test("a recording closed by mistake is still there, even after another one", async ({
  browser,
}) => {
  const a = await member(browser);
  await a.ctx.addInitScript(noSavePicker);
  await createRoom(a, "Ada");
  await closeSheets(a.page);
  await a.page.getByTestId("toggle-mic").click();
  const record = async () => {
    await a.page.getByTestId("toggle-record").click();
    await a.page.waitForTimeout(1500);
    await a.page.getByTestId("toggle-record").click();
    await expect(a.page.getByTestId("recording-sheet")).toBeVisible();
    const url = await a.page.getByTestId("recording-video").getAttribute("href");
    await a.page.keyboard.press("Escape");
    await expect(a.page.getByTestId("recording-sheet")).toBeHidden();
    return url;
  };
  const first = await record();
  await expect(a.page.getByTestId("recording-unsaved")).toBeVisible();
  await record();

  await a.page.getByTestId("recording-unsaved").getByRole("button").click();
  await expect(a.page.getByTestId("recording-video")).toHaveAttribute("href", first ?? "");
  expect((await download(a.page, "recording-video")).length).toBeGreaterThan(0);
  await a.page.getByTestId("recording-kept").click();
  await a.page.keyboard.press("Escape");
  // The second one is not saved either: leaving offers it instead of dropping it.
  await a.page.getByTestId("leave").click();
  await expect(a.page.getByTestId("recording-sheet")).toBeVisible();
  await a.page.getByTestId("recording-leave").click();
  await expect(a.page.getByTestId("new-room")).toBeVisible();
  expect(a.errors).toEqual([]);
  await a.ctx.close();
});

test("leaving offers every recording not saved, and one whose download may have been cancelled", async ({
  browser,
}) => {
  const a = await member(browser);
  await a.ctx.addInitScript(noSavePicker);
  await createRoom(a, "Ada");
  await closeSheets(a.page);
  await a.page.getByTestId("toggle-mic").click();
  const video = a.page.getByTestId("recording-video");
  const urls: (string | null)[] = [];
  for (let i = 0; i < 2; i++) {
    await a.page.getByTestId("toggle-record").click();
    await a.page.waitForTimeout(1500);
    await a.page.getByTestId("toggle-record").click();
    await expect(a.page.getByTestId("recording-sheet")).toBeVisible();
    urls.push(await video.getAttribute("href"));
    await a.page.keyboard.press("Escape");
    await expect(a.page.getByTestId("recording-sheet")).toBeHidden();
  }

  await a.page.getByTestId("leave").click();
  await expect(video).toHaveAttribute("href", urls[0] ?? "");
  const cancelled = a.page.waitForEvent("download");
  await video.click();
  await (await cancelled).cancel();
  // The page cannot know: it asks, and the recording is still there after all.
  await expect(a.page.getByTestId("recording-kept")).toBeVisible();
  await a.page.keyboard.press("Escape");
  await expect(a.page.getByTestId("recording-unsaved")).toBeVisible();

  await a.page.getByTestId("leave").click();
  await expect(video).toHaveAttribute("href", urls[0] ?? "");
  await a.page.getByTestId("recording-leave").click();
  await expect(video).toHaveAttribute("href", urls[1] ?? "");
  await a.page.getByTestId("recording-leave").click();
  await expect(a.page.getByTestId("new-room")).toBeVisible();
  expect(a.errors).toEqual([]);
  await a.ctx.close();
});

test("leaving while the recording is stopping still offers its files", async ({ browser }) => {
  const a = await member(browser);
  await a.ctx.addInitScript(noSavePicker);
  await createRoom(a, "Ada");
  await closeSheets(a.page);
  await a.page.getByTestId("toggle-cam").click();
  await a.page.getByTestId("toggle-mic").click();

  await a.page.getByTestId("toggle-record").click();
  await a.page.waitForTimeout(1500);
  // Stop, then Leave before the files are written.
  await a.page.evaluate(() => {
    for (const id of ["toggle-record", "leave"])
      document.querySelector<HTMLElement>(`[data-testid="${id}"]`)?.click();
  });
  await expect(a.page.getByTestId("recording-sheet")).toBeVisible();
  await expect(a.page.getByTestId("recording-leave")).toBeVisible();
  await expect(a.page.getByTestId("recording-video")).toHaveAttribute("href", /^blob:/);
  await expect(a.page.getByTestId("recording-audio")).toHaveAttribute("href", /^blob:/);
  const video = await download(a.page, "recording-video");
  expect(video.length).toBeGreaterThan(0);

  expect(a.errors).toEqual([]);
  await a.ctx.close();
});

test("a video downloaded after the audio was kept is asked about too", async ({ browser }) => {
  const a = await member(browser);
  await a.ctx.addInitScript(noSavePicker);
  await createRoom(a, "Ada");
  await closeSheets(a.page);
  await a.page.getByTestId("toggle-mic").click();
  await a.page.getByTestId("toggle-record").click();
  await a.page.waitForTimeout(1500);
  await a.page.getByTestId("toggle-record").click();
  await expect(a.page.getByTestId("recording-sheet")).toBeVisible();
  expect((await download(a.page, "recording-audio")).length).toBeGreaterThan(0);
  const kept = a.page.getByTestId("recording-kept");
  await kept.click();
  await expect(kept).toHaveCount(0);

  const cancelled = a.page.waitForEvent("download");
  await a.page.getByTestId("recording-video").click();
  await (await cancelled).cancel();
  await expect(kept).toBeVisible();
  await a.page.keyboard.press("Escape");
  await expect(a.page.getByTestId("recording-unsaved")).toBeVisible();
  expect(a.errors).toEqual([]);
  await a.ctx.close();
});
