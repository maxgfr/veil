import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { closeSheets, createRoom, joinRoom, member, waitLinks, waitMembers } from "./helpers";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** WebKit reports a native diagnostic of its own when a channel closes during a write, the last one of a goodbye included. */
const unexpected = (errors: string[], browserName: string): string[] =>
  browserName === "webkit"
    ? errors.filter((e) => e !== "Error sending binary data through RTCDataChannel.")
    : errors;

test("a files room has no camera or microphone, and moves files through its Files view", async ({
  browser,
}) => {
  const a = await member(browser);
  const b = await member(browser);
  for (const m of [a, b]) {
    await m.ctx.addInitScript(() => {
      delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    });
  }
  await a.page.goto("http://localhost:4173/?nosw");
  await a.page.getByTestId("send-files").click();
  // The lobby asks for nothing but a name.
  await expect(a.page.getByTestId("lobby-mic")).toHaveCount(0);
  await a.page.getByTestId("nick").fill("Ada");
  await a.page.getByTestId("enter-room").click();
  await expect(a.page.getByTestId("room")).toHaveAttribute("data-mode", "files");
  await closeSheets(a.page);
  const link = a.page.url();
  expect(link).toContain("#files/");
  for (const id of ["toggle-mic", "toggle-cam"])
    await expect(a.page.getByTestId(id)).toHaveCount(0);
  await expect(a.page.getByTestId("dropzone")).toBeVisible();

  await joinRoom(b, link, "Bob");
  await expect(b.page.getByTestId("room")).toHaveAttribute("data-mode", "files");
  await closeSheets(b.page);
  await waitMembers(a.page, 1);
  await waitLinks(a.page, 1);

  const data = Buffer.from(Array.from({ length: 1024 * 1024 + 9 }, (_, i) => (i * 11) & 255));
  await a.page
    .getByTestId("files-input")
    .setInputFiles({ name: "notes.bin", mimeType: "application/octet-stream", buffer: data });
  const panel = b.page.getByTestId("files-panel");
  await expect(panel.getByText("From Ada")).toBeVisible({ timeout: 20_000 });
  await panel.getByTestId("file-accept").click();
  await expect(panel.locator("[data-testid=file-card][data-state=done]")).toBeVisible({
    timeout: 30_000,
  });
  const download = b.page.waitForEvent("download");
  await panel.getByTestId("file-save").click();
  expect(sha(readFileSync(await (await download).path()))).toBe(sha(data));
  await expect(a.page.getByTestId("files-panel").getByTestId("file-card")).toContainText(
    "Delivered to 1",
  );
  await a.ctx.close();
  await b.ctx.close();
});

test("someone who joins after a file was offered still sees it and can take it", async ({
  browser,
}) => {
  const a = await member(browser);
  const b = await member(browser);
  await b.ctx.addInitScript(() => {
    delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });
  await a.page.goto("http://localhost:4173/?nosw");
  await a.page.getByTestId("send-files").click();
  await a.page.getByTestId("nick").fill("Ada");
  await a.page.getByTestId("enter-room").click();
  await closeSheets(a.page);
  const data = Buffer.from(Array.from({ length: 200_003 }, (_, i) => (i * 7) & 255));
  // Offered while Ada is alone in the room.
  await a.page
    .getByTestId("files-input")
    .setInputFiles({ name: "early.bin", mimeType: "application/octet-stream", buffer: data });
  await expect(a.page.getByTestId("files-panel").getByTestId("file-card")).toBeVisible();

  await joinRoom(b, a.page.url(), "Bob");
  await closeSheets(b.page);
  const panel = b.page.getByTestId("files-panel");
  await expect(panel.getByText("From Ada")).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByTestId("file-card")).toHaveCount(1);
  await panel.getByTestId("file-accept").click();
  await expect(panel.locator("[data-testid=file-card][data-state=done]")).toBeVisible({
    timeout: 30_000,
  });
  const download = b.page.waitForEvent("download");
  await panel.getByTestId("file-save").click();
  expect(sha(readFileSync(await (await download).path()))).toBe(sha(data));
  await a.ctx.close();
  await b.ctx.close();
});

test("in a call room, an offered file shows a badge and the Files panel lists it", async ({
  browser,
}) => {
  const a = await member(browser);
  const b = await member(browser);
  const link = await createRoom(a, "Ada");
  await joinRoom(b, link, "Bob");
  await closeSheets(b.page);
  await waitMembers(a.page, 1);
  await waitLinks(a.page, 1);
  await a.page.getByTestId("toggle-files").click();
  await a.page.getByTestId("files-input").setInputFiles({
    name: "slides.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.alloc(2048, 1),
  });
  // Bob is looking at the chat: the Files button gets a badge.
  await expect(b.page.getByTestId("toggle-files").locator(".badge")).toHaveText("1", {
    timeout: 20_000,
  });
  await b.page.getByTestId("toggle-files").click();
  await expect(b.page.getByTestId("files-panel")).toContainText("slides.pdf");
  await expect(b.page.getByTestId("toggle-files").locator(".badge")).toHaveCount(0);
  await a.ctx.close();
  await b.ctx.close();
});

test("a file link survives missing relay messages and retains its secret fragment", async ({
  browser,
}) => {
  const a = await member(browser);
  const b = await member(browser);
  await b.ctx.addInitScript(() => {
    delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });
  await a.page.goto("http://localhost:4173/?nosw");
  await a.page.getByTestId("send-files").click();
  await a.page.getByTestId("nick").fill("Ada");
  await a.page.getByTestId("enter-room").click();
  await closeSheets(a.page);
  const link = a.page.url();
  expect(new URL(link).hash).toMatch(/^#files\/[A-Za-z0-9_-]{43}$/);
  const data = Buffer.from("relay retry — verified file");
  await a.page.getByTestId("files-input").setInputFiles({
    name: "retry.txt",
    mimeType: "text/plain",
    buffer: data,
  });
  // For this browser only, drop the first two outbound relay events (ordinary lost packets).
  let dropped = 0;
  await b.page.routeWebSocket("**/relay", (ws) => {
    const remote = ws.connectToServer();
    ws.onMessage((message) => {
      if (typeof message === "string" && JSON.parse(message)[0] === "EVENT" && dropped < 2) {
        dropped++;
        return;
      }
      remote.send(message);
    });
  });
  await joinRoom(b, link, "Bob");
  await b.page.waitForTimeout(1500);
  await expect(b.page.getByTestId("share-sheet")).not.toBeVisible();
  const panel = b.page.getByTestId("files-panel");
  await panel.getByTestId("file-accept").click({ timeout: 45_000 });
  await expect(panel.locator("[data-testid=file-card][data-state=done]")).toBeVisible();
  const download = b.page.waitForEvent("download");
  await panel.getByTestId("file-save").click();
  expect(readFileSync(await (await download).path())).toEqual(data);
  expect(dropped).toBe(2);
  await expect(a.page.getByTestId("files-panel").getByTestId("file-card")).toContainText(
    "Delivered to 1",
  );
  expect(a.errors).toEqual([]);
  expect(b.errors).toEqual([]);
  await a.ctx.close();
  await b.ctx.close();
});

test("a closed file data channel reconnects and resumes a verified transfer", async ({
  browser,
  browserName,
}) => {
  const a = await member(browser);
  const b = await member(browser);
  await b.ctx.addInitScript(() => {
    delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    let interrupted = false;
    const create = RTCPeerConnection.prototype.createDataChannel;
    RTCPeerConnection.prototype.createDataChannel = function (label, options) {
      const dc = create.call(this, label, options);
      if (label === "file") {
        dc.addEventListener("message", () => {
          if (!interrupted) {
            interrupted = true;
            dc.close();
          }
        });
      }
      return dc;
    };
  });
  await a.page.goto("http://localhost:4173/?nosw");
  await a.page.getByTestId("send-files").click();
  await a.page.getByTestId("nick").fill("Ada");
  await a.page.getByTestId("enter-room").click();
  await closeSheets(a.page);
  await joinRoom(b, a.page.url(), "Bob");
  await closeSheets(b.page);
  await waitMembers(a.page, 1);
  const data = Buffer.alloc(4 * 1024 * 1024 + 19, 123);
  await a.page.getByTestId("files-input").setInputFiles({
    name: "resume.bin",
    mimeType: "application/octet-stream",
    buffer: data,
  });
  const panel = b.page.getByTestId("files-panel");
  await panel.getByTestId("file-accept").click();
  await expect(panel.locator("[data-testid=file-card][data-state=done]")).toBeVisible({
    timeout: 75_000,
  });
  const download = b.page.waitForEvent("download");
  await panel.getByTestId("file-save").click();
  expect(sha(readFileSync(await (await download).path()))).toBe(sha(data));
  await expect(a.page.getByTestId("files-panel").getByTestId("file-card")).toContainText(
    "Delivered to 1",
  );
  expect(unexpected(a.errors, browserName)).toEqual([]);
  expect(unexpected(b.errors, browserName)).toEqual([]);
  await a.ctx.close();
  await b.ctx.close();
});

test("two recipients can download the same file concurrently and verify identical bytes", async ({
  browser,
}) => {
  const a = await member(browser);
  const b = await member(browser);
  const c = await member(browser);
  for (const person of [b, c]) {
    await person.ctx.addInitScript(() => {
      delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    });
  }
  await a.page.goto("http://localhost:4173/?nosw");
  await a.page.getByTestId("send-files").click();
  await a.page.getByTestId("nick").fill("Ada");
  await a.page.getByTestId("enter-room").click();
  await closeSheets(a.page);
  const link = a.page.url();
  await Promise.all([joinRoom(b, link, "Bob"), joinRoom(c, link, "Charlie")]);
  await Promise.all([closeSheets(b.page), closeSheets(c.page)]);
  await waitMembers(a.page, 2);
  const data = Buffer.alloc(2 * 1024 * 1024 + 31, 15);
  await a.page.getByTestId("files-input").setInputFiles({
    name: "shared.bin",
    mimeType: "application/octet-stream",
    buffer: data,
  });
  await Promise.all(
    [b, c].map(async (person) => {
      const panel = person.page.getByTestId("files-panel");
      await panel.getByTestId("file-accept").click();
      await expect(panel.locator("[data-testid=file-card][data-state=done]")).toBeVisible({
        timeout: 45_000,
      });
      const download = person.page.waitForEvent("download");
      await panel.getByTestId("file-save").click();
      expect(sha(readFileSync(await (await download).path()))).toBe(sha(data));
    }),
  );
  await expect(a.page.getByTestId("files-panel").getByTestId("file-card")).toContainText(
    "Delivered to 2",
  );
  for (const person of [a, b, c]) {
    expect(person.errors).toEqual([]);
    await person.ctx.close();
  }
});

test("a declined file can still be taken, and leaving before saving it asks first", async ({
  browser,
  browserName,
}) => {
  const a = await member(browser);
  const b = await member(browser);
  await b.ctx.addInitScript(() => {
    delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });
  await a.page.goto("http://localhost:4173/?nosw");
  await a.page.getByTestId("send-files").click();
  await a.page.getByTestId("nick").fill("Ada");
  await a.page.getByTestId("enter-room").click();
  await closeSheets(a.page);
  await joinRoom(b, a.page.url(), "Bob");
  await closeSheets(b.page);
  await waitMembers(a.page, 1);
  await waitLinks(a.page, 1);
  const data = Buffer.from("taken after all");
  await a.page
    .getByTestId("files-input")
    .setInputFiles({ name: "contract.txt", mimeType: "text/plain", buffer: data });
  const panel = b.page.getByTestId("files-panel");
  await panel.getByRole("button", { name: "Decline" }).click();
  await panel.getByTestId("file-again").click();
  await expect(panel.locator("[data-testid=file-card][data-state=done]")).toBeVisible();

  await b.page.getByTestId("leave").click();
  await expect(b.page.getByTestId("leave-sheet")).toContainText("contract.txt");
  await b.page.getByTestId("leave-stay").click();
  await expect(b.page.getByTestId("room")).toBeVisible();

  const download = b.page.waitForEvent("download");
  await panel.getByTestId("file-save").click();
  expect(readFileSync(await (await download).path())).toEqual(data);
  // The page cannot tell a finished download from a cancelled one: it asks until told.
  await b.page.getByTestId("leave").click();
  await expect(b.page.getByTestId("leave-sheet")).toContainText("contract.txt");
  await b.page.getByTestId("leave-stay").click();
  await panel.getByTestId("file-kept").click();
  await b.page.getByTestId("leave").click();
  await expect(b.page.getByTestId("new-room")).toBeVisible();
  expect(unexpected(b.errors, browserName)).toEqual([]);
  await a.ctx.close();
  await b.ctx.close();
});

test("a room opened in a second tab leaves the first one's received file alone", async ({
  browser,
  browserName,
}) => {
  test.skip(browserName === "webkit", "Two pages of one context: covered on Chromium");
  const a = await member(browser);
  const b = await member(browser);
  await b.ctx.addInitScript(() => {
    delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });
  await a.page.goto("http://localhost:4173/?nosw");
  await a.page.getByTestId("send-files").click();
  await a.page.getByTestId("nick").fill("Ada");
  await a.page.getByTestId("enter-room").click();
  await closeSheets(a.page);
  await joinRoom(b, a.page.url(), "Bob");
  await closeSheets(b.page);
  await waitMembers(a.page, 1);
  const data = Buffer.alloc(300_000, 9);
  await a.page
    .getByTestId("files-input")
    .setInputFiles({ name: "keep.bin", mimeType: "application/octet-stream", buffer: data });
  const panel = b.page.getByTestId("files-panel");
  await panel.getByTestId("file-accept").click();
  await expect(panel.locator("[data-testid=file-card][data-state=done]")).toBeVisible();

  const second = await b.ctx.newPage();
  await second.goto("http://localhost:4173/?nosw");
  await second.getByTestId("new-room").click();
  await second.getByTestId("nick").fill("Bob");
  await second.getByTestId("enter-room").click();
  await expect(second.getByTestId("room")).toBeVisible();
  // The clean-up of temporary files runs as a room opens.
  await second.waitForTimeout(1000);

  const kept = await b.page.evaluate(async () => {
    const link = document.querySelector<HTMLAnchorElement>("[data-testid=file-save]");
    const dir = await navigator.storage.getDirectory();
    const names: string[] = [];
    for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys())
      names.push(name);
    return { href: link?.href ?? "", files: names.filter((n) => n.startsWith("veil-")).length };
  });
  expect(kept.href).toMatch(/^blob:/);
  expect(kept.files).toBe(1);
  const download = b.page.waitForEvent("download");
  await panel.getByTestId("file-save").click();
  expect(sha(readFileSync(await (await download).path()))).toBe(sha(data));
  await a.ctx.close();
  await b.ctx.close();
});
