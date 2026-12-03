import { afterAll, describe, expect, test } from "bun:test";
import { serveApp } from "../../test/serve";
import { toHex } from "../crypto/bytes";
import { newRoomKey } from "../crypto/room";
import { deriveRoomSecrets } from "../crypto/secrets";
import { createIdentity } from "../crypto/session";
import { decodeManual, encodeManual, ManualParts, PART_CHARS, splitManual } from "./manual";
import { RoomSignaling, type SignalConfig } from "./mux";
import type { SignalMessage, TransportName } from "./types";

const server = serveApp({ port: 0, dir: "/nonexistent" });
afterAll(() => server.stop());
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CONFIG: SignalConfig = {
  nostr: { enabled: true, relays: [`ws://localhost:${server.port}/relay`] },
  torrent: { enabled: true, trackers: [`ws://localhost:${server.port}/tracker`] },
  manual: { enabled: true },
};

const SDP = "v=0\r\no=- 46117 2 IN IP4 127.0.0.1\r\ns=-\r\na=fingerprint:sha-256 0A:1B:2C\r\n";

async function peer(key: Uint8Array, config = CONFIG, passphrase?: string) {
  const identity = await createIdentity();
  const got: { msg: SignalMessage; via: TransportName }[] = [];
  const codes: string[] = [];
  const s = new RoomSignaling(
    { secrets: await deriveRoomSecrets(key, passphrase), identity, config },
    {
      onMessage: (msg, via) => got.push({ msg, via }),
      onStatus: () => {},
      onManualOutgoing: (code) => codes.push(code),
    },
  );
  await s.start();
  return { s, got, codes };
}

describe("room signaling", () => {
  test("an envelope sent on every transport is delivered exactly once", async () => {
    const key = newRoomKey();
    const a = await peer(key);
    const b = await peer(key);
    await wait(150);
    await a.s.send({ kind: "hello" });
    await wait(200);
    expect(b.got.length).toBe(1);
    expect(b.got[0]?.msg.kind).toBe("hello");
    expect(a.got.length).toBe(0);
    await b.s.send({ kind: "offer", to: a.s.peerId, sdp: SDP });
    await wait(200);
    expect(a.got.map((g) => g.msg.sdp)).toEqual([SDP]);
    a.s.stop();
    b.s.stop();
  });

  test("other rooms, other passphrases and other recipients are ignored", async () => {
    const key = newRoomKey();
    const a = await peer(key);
    const b = await peer(key);
    const intruder = await peer(newRoomKey());
    const wrongPass = await peer(key, CONFIG, "nope");
    await wait(150);
    await a.s.send({ kind: "offer", to: "eeeeeeeeeeeeeeeeeeee", sdp: SDP });
    await intruder.s.send({ kind: "hello" });
    await wrongPass.s.send({ kind: "hello" });
    await wait(200);
    expect(b.got).toEqual([]);
    for (const x of [a, b, intruder, wrongPass]) x.s.stop();
  });

  test("manual mode round-trips an offer and its answer with no network", async () => {
    const offline: SignalConfig = {
      nostr: { enabled: false, relays: [] },
      torrent: { enabled: false, trackers: [] },
      manual: { enabled: true },
    };
    const key = newRoomKey();
    const a = await peer(key, offline);
    const b = await peer(key, offline);
    expect(a.s.mux.transports.size).toBe(1);
    await a.s.send({ kind: "offer", sdp: SDP, session: "s1" }, ["manual"]);
    const code = a.codes[0] ?? "";
    expect(code.startsWith("veil2:")).toBe(true);
    // Codes survive the line breaks that chat apps and QR readers add.
    expect(b.s.ingestManual(code.replace(/(.{40})/g, "$1\n"))).toBe(true);
    await wait(50);
    expect(b.got[0]?.msg.sdp).toBe(SDP);
    expect(b.got[0]?.via).toBe("manual");
    await b.s.send({ kind: "answer", to: a.s.peerId, sdp: SDP, session: "s1" }, ["manual"]);
    expect(a.s.ingestManual(b.codes[0] ?? "")).toBe(true);
    await wait(50);
    expect(a.got[0]?.msg.kind).toBe("answer");
    expect(a.got[0]?.msg.sdp).toBe(SDP);
    expect(b.s.ingestManual("not a code")).toBe(false);
    a.s.stop();
    b.s.stop();
  });

  test("a send after a missed UTC midnight listens on the new day first", async () => {
    const DAY = 86_400_000;
    let now = 20_000 * DAY + DAY / 2;
    const joined: string[] = [];
    const sent: string[] = [];
    const secrets = await deriveRoomSecrets(newRoomKey());
    const s = new RoomSignaling(
      {
        secrets,
        identity: await createIdentity(),
        config: CONFIG,
        now: () => now,
        factory: (name) =>
          name === "nostr"
            ? {
                name,
                join: (t) => joined.push(toHex(t)),
                leave: () => {},
                send: (t) => sent.push(toHex(t)),
                status: () => ({ name, state: "online", endpoints: [] }),
                close: () => {},
              }
            : null,
      },
      { onMessage: () => {}, onStatus: () => {}, onManualOutgoing: () => {} },
    );
    await s.start();
    // The rollover timer is half a day away: the clock jumps past midnight without it.
    now += DAY;
    await s.send({ kind: "hello" });
    const tomorrow = toHex(await secrets.topic(20_001));
    expect(sent).toEqual([tomorrow]);
    expect(joined).toContain(tomorrow);
    s.stop();
  });

  test("manual codes are validated", () => {
    expect(decodeManual(encodeManual("0123456789abcdef0123.abc_-"))).toBe(
      "0123456789abcdef0123.abc_-",
    );
    expect(decodeManual("veil2:<script>")).toBeNull();
    expect(decodeManual("hello")).toBeNull();
    expect(decodeManual("veil1:0123456789abcdef0123.abc")).toBeNull();
  });

  test("a long code splits into QR parts that come back together in any order", () => {
    const code = encodeManual(`0123456789abcdef0123.${"x".repeat(14_000)}tailTAIL`);
    const parts = splitManual(code);
    expect(parts.length).toBe(Math.ceil(code.length / PART_CHARS));
    for (const p of parts) expect(p.length).toBeLessThan(PART_CHARS + 40);
    const c = new ManualParts();
    const shuffled = [...parts].reverse();
    for (const p of shuffled.slice(0, -1)) expect(c.add(p)).toBeNull();
    expect(c.add(parts[3] as string)).toBeNull(); // a repeat changes nothing
    expect(c.progress()).toEqual({ have: parts.length - 1, total: parts.length });
    expect(c.add(shuffled.at(-1) as string)).toBe(code);
    // Parts of another code start over; a whole code passes straight through.
    const other = splitManual(encodeManual(`0123456789abcdef0123.${"y".repeat(3000)}otherEND`));
    expect(c.add(other[0] as string)).toBeNull();
    expect(c.progress()).toEqual({ have: 1, total: other.length });
    expect(c.add(code)).toBe(code);
    expect(c.add("veil2p:x:9/3:junk")).toBeNull();
  });
});
