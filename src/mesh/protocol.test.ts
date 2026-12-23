import { describe, expect, test } from "bun:test";
import { decodeApp, decodeCtrl, decodePresence, type GossipFrame, rosterBatches } from "./protocol";

const presence = (media: Record<string, unknown>) => ({
  nick: "ada",
  kemPub: "A".repeat(2228),
  media: { audio: true, video: false, screen: false, ...media },
  links: [],
  joinedAt: 1,
});

describe("captions from an older version", () => {
  test("a caption message is dropped, and a captions flag ignored", () => {
    expect(decodeApp({ type: "caption", ts: 5, text: "hello" })).toBeNull();
    expect(decodePresence(presence({ captions: true }))?.media).toEqual({
      audio: true,
      video: false,
      screen: false,
    });
  });
});

describe("chat text", () => {
  const chat = (text: string) => ({ type: "chat", id: "msg-00000001", text, ts: 1 }) as const;

  test("a message of 8000 characters is taken, however many units they are", () => {
    // What the CLI up to 1.1.7 sends for a long line of emojis.
    for (const text of ["😀".repeat(4001), "😀".repeat(8000), "a".repeat(8000)])
      expect(decodeApp(chat(text))).toEqual(chat(text));
  });

  test("a longer one is refused", () => {
    for (const text of ["", "a".repeat(8001), "😀".repeat(8001), `${"😀".repeat(7999)}ab`])
      expect(decodeApp(chat(text))).toBeNull();
  });
});

describe("decodePresence recording", () => {
  test("absent stays absent", () => {
    const p = decodePresence(presence({}));
    expect(p).not.toBeNull();
    expect("recording" in (p?.media ?? {})).toBe(false);
  });

  test("a boolean is kept", () => {
    expect(decodePresence(presence({ recording: true }))?.media.recording).toBe(true);
    expect(decodePresence(presence({ recording: false }))?.media.recording).toBe(false);
  });

  test("any other type rejects the presence", () => {
    expect(decodePresence(presence({ recording: "yes" }))).toBeNull();
    expect(decodePresence(presence({ recording: 1 }))).toBeNull();
    expect(decodePresence(presence({ recording: null }))).toBeNull();
  });
});

describe("decodePresence caps", () => {
  const withCaps = (caps: unknown) => ({ ...presence({}), caps });

  test("absent stays absent", () => {
    const p = decodePresence(presence({}));
    expect(p).not.toBeNull();
    expect("caps" in (p ?? {})).toBe(false);
  });

  test("a list of capability names is kept", () => {
    expect(decodePresence(withCaps(["screen-track"]))?.caps).toEqual(["screen-track"]);
    expect(decodePresence(withCaps([]))?.caps).toEqual([]);
  });

  test("any other type rejects the presence", () => {
    expect(decodePresence(withCaps("screen-track"))).toBeNull();
    expect(decodePresence(withCaps([1]))).toBeNull();
    expect(decodePresence(withCaps(null))).toBeNull();
    expect(decodePresence(withCaps(["Screen Track"]))).toBeNull();
  });

  test("more than 8 entries rejects the presence", () => {
    expect(decodePresence(withCaps(Array.from({ length: 8 }, (_, i) => `c${i}`)))).not.toBeNull();
    expect(decodePresence(withCaps(Array.from({ length: 9 }, (_, i) => `c${i}`)))).toBeNull();
  });

  test("an entry longer than 24 characters rejects the presence", () => {
    expect(decodePresence(withCaps(["a".repeat(24)]))).not.toBeNull();
    expect(decodePresence(withCaps(["a".repeat(25)]))).toBeNull();
  });
});

describe("decodePresence screenStream", () => {
  test("absent stays absent", () => {
    expect("screenStream" in (decodePresence(presence({}))?.media ?? {})).toBe(false);
  });

  test("a stream id is kept", () => {
    const id = "abcdef12-3456-7890";
    expect(decodePresence(presence({ screen: true, screenStream: id }))?.media.screenStream).toBe(
      id,
    );
  });

  test("anything that is not an id rejects the presence", () => {
    expect(decodePresence(presence({ screenStream: 5 }))).toBeNull();
    expect(decodePresence(presence({ screenStream: "short" }))).toBeNull();
    expect(decodePresence(presence({ screenStream: "{bad id here}" }))).toBeNull();
  });
});

describe("post-quantum message shapes", () => {
  test("a presence with a short (pre-v2) key is rejected", () => {
    expect(decodePresence({ ...presence({}), kemPub: "AAAA" })).toBeNull();
  });

  test("a handshake hello needs every field at its exact size and the current version", () => {
    const hello = {
      t: "hs" as const,
      v: 2,
      idPub: "A".repeat(3594),
      kemPub: "A".repeat(2228),
      commit: "A".repeat(43),
      sig: "A".repeat(6306),
    };
    expect(decodeCtrl(hello)).toEqual(hello);
    expect(decodeCtrl({ ...hello, v: 1 })).toBeNull();
    expect(decodeCtrl({ ...hello, sig: "A".repeat(86) })).toBeNull();
    const { commit: _c, ...noCommit } = hello;
    expect(decodeCtrl(noCommit)).toBeNull();
    expect(decodeCtrl({ t: "kem", ct: "A".repeat(2228) })).toEqual({
      t: "kem",
      ct: "A".repeat(2228),
    });
    expect(decodeCtrl({ t: "kem", ct: "A".repeat(100) })).toBeNull();
  });

  test("roster snapshots are split so every message stays small", () => {
    const frame = (i: number): GossipFrame => ({
      t: "g",
      v: 2,
      author: i.toString(16).padStart(20, "0"),
      idPub: "A".repeat(3594),
      kind: "presence",
      seq: i,
      ts: 1,
      ttl: 10,
      body: "B".repeat(4000),
      sig: "C".repeat(6306),
    });
    const frames = Array.from({ length: 20 }, (_, i) => frame(i));
    const batches = rosterBatches(frames);
    expect(batches.flat()).toEqual(frames);
    for (const b of batches) {
      expect(b.length).toBeGreaterThan(0);
      expect(JSON.stringify({ t: "roster", frames: b }).length).toBeLessThanOrEqual(48 * 1024);
    }
    expect(rosterBatches([])).toEqual([]);
  });
});
