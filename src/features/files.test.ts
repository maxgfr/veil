import { describe, expect, test } from "bun:test";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { type Bytes, concat, randomBytes, toHex } from "../crypto/bytes";
import type { AppMessage, Frame } from "../mesh/protocol";
import {
  CHUNK_SIZE,
  chunkCount,
  cleanName,
  clearTemporaryFiles,
  type FilePeer,
  Files,
  isLeftover,
  NO_SPACE,
  type Sink,
  UnreadableFile,
  WINDOW,
} from "./files";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout");
    await wait(5);
  }
}

function testSink() {
  const parts: Bytes[] = [];
  let aborted = false;
  const sink: Sink = {
    kind: "memory",
    write: async (d) => void parts.push(d.slice()),
    close: async () => "blob:test",
    abort: async () => {
      aborted = true;
    },
  };
  return { sink, bytes: () => concat(...parts), aborted: () => aborted };
}

/** Two Files instances wired by fake links; `corrupt` flips a byte in one chunk. */
function setup(opts: { corruptIndex?: number } = {}) {
  const A = "aaaaaaaaaaaaaaaaaaaa";
  const B = "bbbbbbbbbbbbbbbbbbbb";
  const link = { up: true, inflightMax: 0, sentChunks: 0, ackedChunks: 0 };
  let a!: Files;
  let b!: Files;
  const mkPeer = (remoteId: string, deliver: () => Files): FilePeer => ({
    remoteId,
    get ready() {
      return link.up;
    },
    async drain() {},
    async send(_label, frame: Frame) {
      if (!link.up) return;
      let f = frame;
      if ("binary" in frame) {
        link.sentChunks++;
        link.inflightMax = Math.max(link.inflightMax, link.sentChunks - link.ackedChunks);
        const idx = new DataView(frame.binary.buffer, frame.binary.byteOffset).getUint32(
          1 + (frame.binary[0] as number),
        );
        if (idx === opts.corruptIndex) {
          const copy = frame.binary.slice();
          copy[copy.length - 1] = (copy[copy.length - 1] as number) ^ 0xff;
          f = { binary: copy };
        }
      } else if ((frame.json as { t?: string }).t === "ack") {
        link.ackedChunks = (frame.json as { upto: number }).upto;
      }
      setTimeout(() => {
        if (link.up) deliver().onFrame(remoteId === B ? peerToA : peerToB, f);
      }, 0);
    },
  });
  // peerToB: A's handle on B; frames it sends are delivered to b, arriving from A.
  const peerToB = mkPeer(B, () => b);
  const peerToA = mkPeer(A, () => a);
  const required: string[] = [];
  a = new Files({
    peerId: A,
    send: async (m: AppMessage) => b.onApp(A, m),
    peer: (id) => (id === B ? peerToB : undefined),
    require: () => {},
    onChange() {},
  });
  b = new Files({
    peerId: B,
    send: async (m: AppMessage) => a.onApp(B, m),
    peer: (id) => (id === A ? peerToA : undefined),
    require: (id, on) => void (on && required.push(id)),
    onChange() {},
  });
  return { a, b, link, A, B, required };
}

async function transfer(size: number) {
  const { a, b, link } = setup();
  const data = randomBytes(size);
  const out = await a.offer(new Blob([data]), "data.bin");
  const inc = b.incoming.get(out.id)?.pub;
  expect(inc?.state).toBe("offered");
  expect(inc?.size).toBe(size);
  const s = testSink();
  b.accept(out.id, s.sink);
  await until(() => b.incoming.get(out.id)?.pub.state === "done");
  expect(s.bytes()).toEqual(data);
  return { a, b, out, link, data };
}

describe("files", () => {
  test("transfers files of awkward sizes intact", async () => {
    for (const size of [0, 1, CHUNK_SIZE - 1, CHUNK_SIZE, CHUNK_SIZE + 1, 3 * CHUNK_SIZE + 123])
      await transfer(size);
  });

  test("a multi-megabyte file streams with bounded in-flight chunks and is acknowledged", async () => {
    const { a, out, link } = await transfer(12 * 1024 * 1024 + 7);
    expect(chunkCount(out.size)).toBe(196);
    expect(link.inflightMax).toBeLessThanOrEqual(WINDOW);
    await until(() => a.outgoing.get(out.id)?.pub.done.size === 1);
  });

  test("delivery is confirmed only after verification and the file is saved", async () => {
    const { a, b, B } = setup();
    const data = randomBytes(CHUNK_SIZE + 7);
    const out = await a.offer(new Blob([data]), "confirmed.bin");
    const s = testSink();
    let finish!: () => void;
    const saving = new Promise<void>((resolve) => {
      finish = resolve;
    });
    b.accept(out.id, {
      ...s.sink,
      close: async () => {
        await saving;
        return s.sink.close();
      },
    });
    await until(() => b.incoming.get(out.id)?.pub.state === "verifying");
    expect(out.done.has(B)).toBe(false);
    finish();
    await until(() => out.done.has(B));
    expect(s.bytes()).toEqual(data);
    expect(b.incoming.get(out.id)?.pub.state).toBe("done");
  });

  test("a disk write failure never confirms delivery", async () => {
    const { a, b, B } = setup();
    const out = await a.offer(new Blob([randomBytes(CHUNK_SIZE)]), "failed.bin");
    const s = testSink();
    b.accept(out.id, {
      ...s.sink,
      close: async () => {
        throw new Error("disk full");
      },
    });
    await until(() => b.incoming.get(out.id)?.pub.state === "failed");
    expect(out.done.has(B)).toBe(false);
    expect(s.aborted()).toBe(true);
  });

  test("a corrupted chunk fails the transfer and aborts the sink", async () => {
    const { a, b } = setup({ corruptIndex: 2 });
    const out = await a.offer(new Blob([randomBytes(5 * CHUNK_SIZE)]), "x");
    const s = testSink();
    b.accept(out.id, s.sink);
    await until(() => b.incoming.get(out.id)?.pub.state === "failed");
    expect(b.incoming.get(out.id)?.pub.error).toContain("corrupted");
    expect(s.aborted()).toBe(true);
  });

  test("resumes from the last written chunk after the link drops", async () => {
    const { a, b, link, A } = setup();
    // Big enough that the link drops mid-transfer even with fast, synchronous hashing.
    const data = randomBytes(300 * CHUNK_SIZE + 10);
    const out = await a.offer(new Blob([data]), "big.bin");
    const s = testSink();
    b.accept(out.id, s.sink);
    await until(() => (b.incoming.get(out.id)?.pub.next ?? 0) >= 10);
    link.up = false;
    b.onLinkDown(A);
    a.onLinkDown("bbbbbbbbbbbbbbbbbbbb");
    expect(b.incoming.get(out.id)?.pub.state).toBe("paused");
    await wait(20);
    link.up = true;
    link.ackedChunks = link.sentChunks;
    b.onLinkUp(A);
    await until(() => b.incoming.get(out.id)?.pub.state === "done");
    expect(s.bytes()).toEqual(data);
    expect(toHex(nobleSha256(s.bytes()))).toBe(toHex(nobleSha256(data)));
  });

  test("declining keeps the file away, and a sender cancel stops the receiver", async () => {
    const { a, b } = setup();
    const one = await a.offer(new Blob([randomBytes(10)]), "one");
    b.decline(one.id);
    expect(b.incoming.get(one.id)?.pub.state).toBe("declined");
    const two = await a.offer(new Blob([randomBytes(30 * CHUNK_SIZE)]), "two");
    // The sender cancels while the first chunk is written: a cancel sent after a pause could come
    // once the whole file has arrived.
    const { sink, bytes } = testSink();
    let cancel: Promise<void> | undefined;
    b.accept(two.id, {
      ...sink,
      write: async (d) => {
        await sink.write(d);
        cancel ??= a.cancelOutgoing(two.id);
      },
    });
    await until(() => b.incoming.get(two.id)?.pub.state === "cancelled");
    await cancel;
    expect(bytes().length).toBeLessThan(30 * CHUNK_SIZE);
  });

  test("a latecomer hears the files still on offer, once each", async () => {
    const { a, b } = setup();
    const kept = await a.offer(new Blob([randomBytes(10)]), "kept");
    const gone = await a.offer(new Blob([randomBytes(10)]), "gone");
    await a.cancelOutgoing(gone.id);
    // b joins only now: it missed both offers.
    b.incoming.clear();
    await a.reannounce();
    expect([...b.incoming.keys()]).toEqual([kept.id]);
    b.decline(kept.id);
    await a.reannounce();
    expect(b.incoming.get(kept.id)?.pub.state).toBe("declined");
  });

  test("a folder, or a file that cannot be opened, is refused before anyone is told", async () => {
    const { a, b } = setup();
    const folder = new Blob(["x"]);
    folder.slice = () => {
      const part = new Blob([]);
      part.arrayBuffer = () => Promise.reject(new DOMException("", "NotFoundError"));
      return part;
    };
    await expect(a.offer(folder, "holiday photos")).rejects.toBeInstanceOf(UnreadableFile);
    expect(a.outgoing.size).toBe(0);
    expect(b.incoming.size).toBe(0);
  });

  test("a file changed on disk while it is sent stops the receiver instead of leaving it waiting", async () => {
    const { a, b } = setup();
    const file = new Blob([randomBytes(20 * CHUNK_SIZE)]);
    const slice = file.slice.bind(file);
    file.slice = (start = 0, end = file.size) => {
      const part = slice(start, end);
      if (start >= 5 * CHUNK_SIZE)
        part.arrayBuffer = () => Promise.reject(new DOMException("", "NotReadableError"));
      return part;
    };
    const out = await a.offer(file, "moved.bin");
    const s = testSink();
    b.accept(out.id, s.sink);
    await until(() => b.incoming.get(out.id)?.pub.state === "cancelled");
    expect(s.aborted()).toBe(true);
    expect(out.cancelled).toBe(true);
    expect(out.error).toContain("no longer be read");
  });

  test("a file declined, cancelled or failed can be taken again, whole", async () => {
    const { a, b } = setup();
    const data = randomBytes(40 * CHUNK_SIZE + 5);
    const out = await a.offer(new Blob([data]), "again.bin");
    b.decline(out.id);
    b.accept(out.id, testSink().sink);
    await until(() => (b.incoming.get(out.id)?.pub.next ?? 0) > 2);
    await b.cancelIncoming(out.id);
    expect(b.incoming.get(out.id)?.pub.again).toBe(true);
    b.accept(out.id, {
      ...testSink().sink,
      write: () => Promise.reject(new DOMException("full", "QuotaExceededError")),
    });
    await until(() => b.incoming.get(out.id)?.pub.state === "failed");
    expect(b.incoming.get(out.id)?.pub.error).toBe(NO_SPACE);
    const s = testSink();
    b.accept(out.id, s.sink);
    await until(() => b.incoming.get(out.id)?.pub.state === "done");
    expect(s.bytes()).toEqual(data);
  });

  test("a file cancelled by its sender cannot be taken again", async () => {
    const { a, b } = setup();
    const out = await a.offer(new Blob([randomBytes(10)]), "gone");
    b.decline(out.id);
    await a.cancelOutgoing(out.id);
    expect(b.incoming.get(out.id)?.pub.again).toBe(false);
  });

  test("a sender silent long enough to leave the roster comes back: the transfer goes on", async () => {
    const { a, b, link, A, B, required } = setup();
    const data = randomBytes(300 * CHUNK_SIZE + 10);
    const out = await a.offer(new Blob([data]), "tunnel.bin");
    const waiting = await a.offer(new Blob([randomBytes(10)]), "still on offer");
    const s = testSink();
    b.accept(out.id, s.sink);
    await until(() => (b.incoming.get(out.id)?.pub.next ?? 0) >= 10);
    link.up = false;
    b.onLinkDown(A);
    a.onLinkDown(B);
    b.onMemberLeft(A, false);
    expect(b.incoming.get(out.id)?.pub.state).toBe("paused");
    expect(b.incoming.get(waiting.id)?.pub.state).toBe("cancelled");
    expect(s.aborted()).toBe(false);
    await wait(20);
    link.up = true;
    link.ackedChunks = link.sentChunks;
    b.onMemberJoined(A);
    // The room drops its requirement with the member: it is asked for again.
    expect(required).toEqual([A, A]);
    await until(() => b.incoming.get(out.id)?.pub.state === "done");
    expect(s.bytes()).toEqual(data);
    expect(b.incoming.get(waiting.id)?.pub.state).toBe("offered");
  });

  test("a sender who said goodbye ends the transfer", async () => {
    const { a, b, A } = setup();
    const out = await a.offer(new Blob([randomBytes(200 * CHUNK_SIZE)]), "x");
    const s = testSink();
    b.accept(out.id, s.sink);
    await until(() => (b.incoming.get(out.id)?.pub.next ?? 0) > 0);
    b.onMemberLeft(A);
    expect(b.incoming.get(out.id)?.pub.state).toBe("failed");
    expect(b.incoming.get(out.id)?.pub.again).toBe(false);
  });

  test("says what closing the room would lose", async () => {
    const { a, b } = setup();
    const out = await a.offer(new Blob([randomBytes(300 * CHUNK_SIZE)]), "report.pdf");
    expect(b.unfinished()).toEqual({ receiving: [], sending: [], unsaved: [] });
    b.accept(out.id, testSink().sink);
    await until(() => (b.incoming.get(out.id)?.pub.next ?? 0) > 0);
    expect(b.unfinished().receiving).toEqual(["report.pdf"]);
    expect(a.unfinished().sending).toEqual(["report.pdf"]);
    await until(() => b.incoming.get(out.id)?.pub.state === "done");
    await until(() => a.unfinished().sending.length === 0);
    expect(b.unfinished()).toEqual({ receiving: [], sending: [], unsaved: ["report.pdf"] });
    // The browser never says how a download ended: cancelled, the file is still only here.
    b.markDownloaded(out.id);
    expect(b.unfinished().unsaved).toEqual(["report.pdf"]);
    b.markSaved(out.id);
    expect(b.unfinished().unsaved).toEqual([]);
  });

  test("names lose the characters that disguise them, and keep the rest", () => {
    expect(cleanName("invoice\u202Efdp.exe")).toBe("invoicefdp.exe");
    expect(cleanName("a\nb\u0000.txt")).toBe("ab.txt");
    expect(cleanName("تقرير 📎.pdf")).toBe("تقرير 📎.pdf");
    expect(cleanName(" \u2066 ")).toBe("file");
  });

  test("temporary files of another open tab are left alone, the others go", () => {
    const mine = "0123456789abcdef";
    const other = "fedcba9876543210";
    const open = new Set([mine, other]);
    expect(isLeftover(`veil-${other}-AAAAAAAAAAAA`, open, mine)).toBe(false);
    expect(isLeftover(`veil-${other}-AAAAAAAAAAAA`, new Set([mine]), mine)).toBe(true);
    // From a room this tab has left, or from an earlier version.
    expect(isLeftover(`veil-${mine}-AAAAAAAAAAAA`, open, mine)).toBe(true);
    expect(isLeftover("veil-AbC-_9xYz012", open, mine)).toBe(true);
    // Another site of the same origin.
    expect(isLeftover("sealbin-1", open, mine)).toBe(false);
  });

  test("temporary files stay when nobody can say whether their tab is open", () => {
    const mine = "0123456789abcdef";
    const other = "veil-fedcba9876543210-AAAAAAAAAAAA";
    const older = "veil-AbC-_9xYz012";
    const hour = 3_600_000;
    const week = 7 * 24 * hour;
    // No Web Locks: the other tab cannot be asked.
    expect(isLeftover(other, null, mine, hour)).toBe(false);
    // The name of an earlier version, whose tab may still be open.
    expect(isLeftover(older, new Set([mine]), mine, hour)).toBe(false);
    // Not for ever: private storage would fill up.
    expect(isLeftover(other, null, mine, week + hour)).toBe(true);
    expect(isLeftover(older, null, mine, week + hour)).toBe(true);
  });

  test("clearing temporary files without Web Locks leaves the recent ones", async () => {
    const day = 24 * 3_600_000;
    const files = new Map([
      ["veil-fedcba9876543210-AAAAAAAAAAAA", Date.now() - 3_600_000],
      ["veil-fedcba9876543210-BBBBBBBBBBBB", Date.now() - 8 * day],
      ["veil-AbC-_9xYz012", Date.now() - day],
      ["sealbin-1", 0],
    ]);
    const dir = {
      async *keys() {
        yield* [...files.keys()];
      },
      getFileHandle: async (n: string) => ({
        getFile: async () => ({ lastModified: files.get(n) }),
      }),
      removeEntry: async (n: string) => void files.delete(n),
    };
    const fakes = { storage: { getDirectory: async () => dir }, locks: undefined };
    const saved = Object.keys(fakes).map(
      (k) => [k, Object.getOwnPropertyDescriptor(navigator, k)] as const,
    );
    for (const [k, value] of Object.entries(fakes))
      Object.defineProperty(navigator, k, { value, configurable: true });
    try {
      await clearTemporaryFiles();
    } finally {
      for (const [k, own] of saved) {
        if (own) Object.defineProperty(navigator, k, own);
        else Reflect.deleteProperty(navigator, k);
      }
    }
    expect([...files.keys()]).toEqual([
      "veil-fedcba9876543210-AAAAAAAAAAAA",
      "veil-AbC-_9xYz012",
      "sealbin-1",
    ]);
  });

  test("accepting asks for a direct link to the sender", async () => {
    const { a, b, A, required } = setup();
    const out = await a.offer(new Blob([randomBytes(3)]), "x");
    b.accept(out.id, testSink().sink);
    expect(required).toEqual([A]);
  });
});
