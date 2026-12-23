import { expect, test } from "@playwright/test";
import {
  closeSheets,
  createRoom,
  joinRoom,
  member,
  openChat,
  say,
  waitLinks,
  waitMembers,
} from "./helpers";

test("two members chat end to end and see the same verification emojis", async ({ browser }) => {
  const a = await member(browser);
  const b = await member(browser);
  const link = await createRoom(a, "Ada");
  expect(link).toMatch(/#[A-Za-z0-9_-]{43}$/);
  await joinRoom(b, link, "Bob");
  await closeSheets(b.page);
  await waitMembers(a.page, 1);
  await waitMembers(b.page, 1);
  await waitLinks(a.page, 1);

  await say(b.page, "hello from Bob <b>not bold</b>");
  await openChat(a.page);
  await expect(a.page.getByTestId("messages")).toContainText("hello from Bob <b>not bold</b>");
  // Rendered as text, never as markup.
  await expect(a.page.locator("[data-testid=messages] b")).toHaveCount(0);
  await say(a.page, "hi Bob");
  await expect(b.page.getByTestId("messages")).toContainText("hi Bob");
  // Delivery receipt on Ada's message.
  await expect(a.page.locator(".msg.mine .receipt .tabular")).toHaveText("1");

  const sas = async (page: typeof a.page) => {
    await page.getByRole("button", { name: "People", exact: true }).click();
    await page.getByTestId("verify").first().click();
    const text = await page.getByTestId("sas").innerText();
    await page.keyboard.press("Escape");
    return text;
  };
  const [sa, sb] = [await sas(a.page), await sas(b.page)];
  expect(sa.split("\n").filter(Boolean).length).toBeGreaterThanOrEqual(4);
  expect(sa).toBe(sb);

  expect(a.errors).toEqual([]);
  expect(b.errors).toEqual([]);
  await a.ctx.close();
  await b.ctx.close();
});

test("the same passphrase meets in the room, stretched in a worker", async ({ browser }) => {
  const a = await member(browser);
  const b = await member(browser);
  const kdfWorkers = (page: typeof a.page) => {
    const urls: string[] = [];
    page.on("worker", (w) => {
      if (/kdf-worker-\w+\.js$/.test(w.url())) urls.push(w.url());
    });
    return urls;
  };
  const aWorkers = kdfWorkers(a.page);
  const bWorkers = kdfWorkers(b.page);
  await a.page.goto("http://localhost:4173/?nosw");
  await a.page.getByTestId("new-room").click();
  await a.page.getByTestId("nick").fill("Ada");
  await a.page.getByPlaceholder("Leave empty if there is none").fill("ﬁx correct horse");
  await a.page.getByTestId("enter-room").click();
  await expect(a.page.getByTestId("room")).toBeVisible();
  const link = a.page.url();
  await b.page.goto(link);
  await b.page.getByTestId("nick").fill("Bob");
  // NFKC: the ligature and the two letters are the same passphrase.
  await b.page.getByPlaceholder("Leave empty if there is none").fill("fix correct horse");
  await b.page.getByTestId("enter-room").click();
  await closeSheets(b.page);
  await waitMembers(a.page, 1);
  await waitMembers(b.page, 1);
  expect(aWorkers.length).toBeGreaterThan(0);
  expect(bWorkers.length).toBeGreaterThan(0);
  expect(a.errors).toEqual([]);
  expect(b.errors).toEqual([]);
  await a.ctx.close();
  await b.ctx.close();
});

test("a wrong passphrase never reaches the room", async ({ browser }) => {
  const a = await member(browser);
  const b = await member(browser);
  await a.page.goto("http://localhost:4173/?nosw");
  await a.page.getByTestId("new-room").click();
  await a.page.getByTestId("nick").fill("Ada");
  await a.page.getByPlaceholder("Leave empty if there is none").fill("correct horse battery");
  await a.page.getByTestId("enter-room").click();
  await expect(a.page.getByTestId("room")).toBeVisible();
  const link = a.page.url();
  await b.page.goto(link);
  await b.page.getByTestId("nick").fill("Eve");
  await b.page.getByPlaceholder("Leave empty if there is none").fill("wrong guess");
  await b.page.getByTestId("enter-room").click();
  await expect(b.page.getByTestId("room")).toBeVisible();
  await b.page.waitForTimeout(6000);
  await expect(a.page.getByTestId("room")).toHaveAttribute("data-members", "0");
  await expect(b.page.getByTestId("room")).toHaveAttribute("data-members", "0");
  await a.ctx.close();
  await b.ctx.close();
});

test("what is written before anyone comes is delivered, however long", async ({ browser }) => {
  const a = await member(browser);
  const b = await member(browser);
  const link = await createRoom(a, "Ada");
  await say(a.page, "Start without me, back in five");
  await expect(a.page.getByTestId("message")).toContainText("Goes out when someone joins");
  // Longer than one message of the protocol: nothing may be cut without a word.
  const long = `${"All of this has to arrive.\n".repeat(700)}The end.`;
  await say(a.page, long);

  await joinRoom(b, link, "Bob");
  await closeSheets(b.page);
  await waitMembers(b.page, 1);
  await openChat(b.page);
  const messages = b.page.getByTestId("messages");
  await expect(messages).toContainText("Start without me, back in five", { timeout: 30_000 });
  await expect(messages).toContainText("The end.");
  const words = (await messages.innerText()).match(/All of this has to arrive\./g);
  expect(words).toHaveLength(700);
  await expect(a.page.locator(".msg.mine .receipt .tabular").first()).toHaveText("1");
  await a.ctx.close();
  await b.ctx.close();
});

test("a message being written survives the chat panel, and Back keeps the room's link", async ({
  browser,
}) => {
  const a = await member(browser);
  const link = await createRoom(a, "Ada");
  await openChat(a.page);
  await a.page.getByTestId("composer").fill("half a thought");
  await a.page.getByTestId("toggle-chat").click();
  await expect(a.page.getByTestId("composer")).toHaveCount(0);
  await openChat(a.page);
  await expect(a.page.getByTestId("composer")).toHaveValue("half a thought");

  await a.page.evaluate(() => history.back());
  await a.page.waitForTimeout(300);
  await expect(a.page.getByTestId("room")).toBeVisible();
  expect(a.page.url()).toBe(link);
  await a.ctx.close();
});
