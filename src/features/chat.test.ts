import { describe, expect, test } from "bun:test";
import type { AppMessage } from "../mesh/protocol";
import { MAX_CHAT_LENGTH } from "../mesh/protocol";
import { Chat, splitText } from "./chat";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function pair() {
  const sentA: AppMessage[] = [];
  const sentB: AppMessage[] = [];
  let b!: Chat;
  let a!: Chat;
  a = new Chat({
    peerId: "aaaaaaaaaaaaaaaaaaaa",
    send: async (m) => {
      sentA.push(m);
      b.onApp("aaaaaaaaaaaaaaaaaaaa", m);
    },
    onChange() {},
  });
  b = new Chat({
    peerId: "bbbbbbbbbbbbbbbbbbbb",
    send: async (m) => {
      sentB.push(m);
      a.onApp("bbbbbbbbbbbbbbbbbbbb", m);
    },
    onChange() {},
  });
  return { a, b, sentA, sentB };
}

describe("chat", () => {
  test("messages are delivered once and acknowledged with batched receipts", async () => {
    const { a, b, sentB } = pair();
    const m1 = await a.sendText("hello");
    await a.sendText("  second  ");
    expect(b.messages.map((m) => m.text)).toEqual(["hello", "  second"]);
    b.onApp("aaaaaaaaaaaaaaaaaaaa", {
      type: "chat",
      id: m1?.id ?? "",
      text: "hello",
      ts: Date.now(),
    });
    expect(b.messages.length).toBe(2);
    await wait(900);
    expect(sentB.filter((m) => m.type === "receipt").length).toBe(1);
    expect([...(a.messages[0]?.delivered ?? [])]).toEqual(["bbbbbbbbbbbbbbbbbbbb"]);
  });

  test("blank messages are not sent; markup stays plain text", async () => {
    const { a, b } = pair();
    expect(await a.sendText("   \n ")).toBeNull();
    await a.sendText("<img src=x onerror=alert(1)>");
    expect(b.messages[0]?.text).toBe("<img src=x onerror=alert(1)>");
  });

  test("typing indicators are throttled and expire", async () => {
    let t = 1_000;
    const sent: AppMessage[] = [];
    const a = new Chat({
      peerId: "aaaaaaaaaaaaaaaaaaaa",
      send: async (m) => void sent.push(m),
      onChange() {},
      now: () => t,
    });
    a.setTyping(true);
    a.setTyping(true);
    expect(sent.length).toBe(1);
    a.setTyping(false);
    expect(sent.length).toBe(2);
    const b = new Chat({
      peerId: "bbbbbbbbbbbbbbbbbbbb",
      send: async () => {},
      onChange() {},
      now: () => t,
    });
    b.onApp("aaaaaaaaaaaaaaaaaaaa", { type: "typing", on: true });
    expect(b.typingNow()).toEqual(["aaaaaaaaaaaaaaaaaaaa"]);
    t += 6000;
    expect(b.typingNow()).toEqual([]);
  });

  test("a text over the protocol limit is sent whole, in several messages", async () => {
    const { a, b } = pair();
    const line = `${"word ".repeat(30)}\n`;
    const text = `${line.repeat(150)}end`;
    expect(text.length).toBeGreaterThan(2 * MAX_CHAT_LENGTH);
    await a.sendText(text);
    expect(b.messages.length).toBeGreaterThan(2);
    expect(b.messages.every((m) => m.text.length <= MAX_CHAT_LENGTH)).toBe(true);
    expect(b.messages.map((m) => m.text).join("")).toBe(text);
  });

  test("a text is never cut inside an emoji", () => {
    const parts = splitText(`a${"😀".repeat(20)}`, 8);
    expect(parts.join("")).toBe(`a${"😀".repeat(20)}`);
    // Throws on half an emoji.
    for (const p of parts) expect(() => encodeURIComponent(p)).not.toThrow();
  });

  test("what was written alone in the room reaches whoever comes first", async () => {
    const got: string[] = [];
    const here: string[] = [];
    const a = new Chat({
      peerId: "aaaaaaaaaaaaaaaaaaaa",
      send: async (m) => {
        if (here.length && m.type === "chat") got.push(m.text);
      },
      onChange() {},
      audience: () => here,
    });
    const m = await a.sendText("I am here, come in");
    here.push("bbbbbbbbbbbbbbbbbbbb");
    await a.resendTo("bbbbbbbbbbbbbbbbbbbb");
    expect(got).toEqual(["I am here, come in"]);
    a.onApp("bbbbbbbbbbbbbbbbbbbb", { type: "receipt", ids: [m?.id ?? ""] });
    // Someone who comes later is not told what was said before.
    await a.resendTo("cccccccccccccccccccc");
    expect(got.length).toBe(1);
  });

  test("a message lost while the link was down is sent again to those it was for", async () => {
    const here = ["bbbbbbbbbbbbbbbbbbbb"];
    const sent: AppMessage[] = [];
    const a = new Chat({
      peerId: "aaaaaaaaaaaaaaaaaaaa",
      send: async (m) => void sent.push(m),
      onChange() {},
      audience: () => here,
    });
    await a.sendText("lost");
    await a.resendTo("cccccccccccccccccccc");
    expect(sent.length).toBe(1);
    for (let i = 0; i < 10; i++) await a.resendTo("bbbbbbbbbbbbbbbbbbbb");
    expect(sent[1]).toEqual(sent[0] as AppMessage);
    // Not for ever: an old client drops the copy without confirming it.
    expect(sent.length).toBeLessThan(8);
  });

  test("a message sent again never reaches someone who came after it", async () => {
    const [BOB, CAROL] = ["bbbbbbbbbbbbbbbbbbbb", "cccccccccccccccccccc"];
    let here = [BOB];
    const room: AppMessage[] = [];
    const alone: [string, AppMessage][] = [];
    let linked = false;
    const a = new Chat({
      peerId: "aaaaaaaaaaaaaaaaaaaa",
      send: async (m) => void room.push(m),
      sendTo: async (id, m) => {
        if (linked) alone.push([id, m]);
        return linked;
      },
      onChange() {},
      audience: () => here,
    });
    // Bob's link is down when it is said, and Carol comes in before he is back.
    await a.sendText("between us");
    expect(room.length).toBe(1);
    here = [BOB, CAROL];
    await a.resendTo(CAROL);
    // Reached through the mesh only: it cannot go to him alone, so it waits for a link.
    expect(await a.resendTo(BOB)).toBe(false);
    expect(room.length).toBe(1);
    linked = true;
    expect(await a.resendTo(BOB)).toBe(true);
    expect(room.length).toBe(1);
    expect(alone).toEqual([[BOB, room[0] as AppMessage]]);
  });

  test("what was written alone is for the first to come, not for those after them", async () => {
    const [BOB, CAROL] = ["bbbbbbbbbbbbbbbbbbbb", "cccccccccccccccccccc"];
    let here: string[] = [];
    const sent: string[] = [];
    const a = new Chat({
      peerId: "aaaaaaaaaaaaaaaaaaaa",
      send: async () => void sent.push(...here),
      sendTo: async (id) => {
        sent.push(id);
        return true;
      },
      onChange() {},
      audience: () => here,
    });
    await a.sendText("Start without me");
    here = [BOB];
    await a.resendTo(BOB);
    // Bob has not confirmed it yet when Carol comes in.
    here = [BOB, CAROL];
    await a.resendTo(CAROL);
    expect(sent).toEqual([BOB]);
  });

  test("everything written alone goes out, not only the last hundred messages", async () => {
    const here: string[] = [];
    const got: string[] = [];
    const a = new Chat({
      peerId: "aaaaaaaaaaaaaaaaaaaa",
      send: async (m) => {
        if (here.length && m.type === "chat") got.push(m.text);
      },
      onChange() {},
      audience: () => here,
    });
    const texts = Array.from({ length: 101 }, (_, i) => `message ${i + 1}`);
    for (const t of texts) await a.sendText(t);
    here.push("bbbbbbbbbbbbbbbbbbbb");
    await a.resendTo("bbbbbbbbbbbbbbbbbbbb");
    expect(got).toEqual(texts);
  });

  test("a copy is confirmed again: the first receipt was lost", async () => {
    const sent: AppMessage[] = [];
    const b = new Chat({
      peerId: "bbbbbbbbbbbbbbbbbbbb",
      send: async (m) => void sent.push(m),
      onChange() {},
    });
    const msg = { type: "chat", id: "id-00000001", text: "hi", ts: Date.now() } as const;
    b.onApp("aaaaaaaaaaaaaaaaaaaa", msg);
    await wait(900);
    b.onApp("aaaaaaaaaaaaaaaaaaaa", msg);
    await wait(900);
    expect(b.messages.length).toBe(1);
    expect(sent).toEqual([
      { type: "receipt", ids: [msg.id] },
      { type: "receipt", ids: [msg.id] },
    ]);
  });

  test("late messages are inserted in chronological order", () => {
    const c = new Chat({ peerId: "cccccccccccccccccccc", send: async () => {}, onChange() {} });
    const now = Date.now();
    c.onApp("aaaaaaaaaaaaaaaaaaaa", { type: "chat", id: "id-00000002", text: "second", ts: now });
    c.onApp("aaaaaaaaaaaaaaaaaaaa", {
      type: "chat",
      id: "id-00000001",
      text: "first",
      ts: now - 1000,
    });
    expect(c.messages.map((m) => m.text)).toEqual(["first", "second"]);
  });

  test("a long conversation drops old messages, never a file", () => {
    const c = new Chat({ peerId: "cccccccccccccccccccc", send: async () => {}, onChange() {} });
    const ts = Date.now();
    c.addFileEntry("aaaaaaaaaaaaaaaaaaaa", "file-00000001", false, ts - 1);
    for (let i = 0; i < 5001; i++)
      c.onApp("aaaaaaaaaaaaaaaaaaaa", { type: "chat", id: `id-${10_000 + i}`, text: `${i}`, ts });
    expect(c.messages.length).toBe(5000);
    expect(c.messages[0]?.fileId).toBe("file-00000001");
    expect(c.messages[1]?.text).toBe("2");
    c.dispose();
  });
});
