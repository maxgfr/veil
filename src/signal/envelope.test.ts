import { describe, expect, test } from "bun:test";
import { randomBytes } from "../crypto/bytes";
import { createIdentity } from "../crypto/session";
import { EnvelopeOpener, expandSdp, MAX_AGE_MS, minimizeSdp, sealEnvelope } from "./envelope";

const FROM = await createIdentity();
const TO = "fedcba9876543210fedc";
const SDP = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:BB\r\n";

async function setup() {
  const key = randomBytes(32);
  const topic = randomBytes(32);
  return { key, topic, opener: new EnvelopeOpener(key) };
}

describe("envelope", () => {
  test("round-trips a message, SDP included, byte for byte", async () => {
    const { key, topic, opener } = await setup();
    const { wire, message } = await sealEnvelope(key, topic, FROM, {
      kind: "offer",
      to: TO,
      sdp: SDP,
    });
    expect(wire.startsWith(`${FROM.peerId}.`)).toBe(true);
    expect(wire).not.toContain("fingerprint");
    expect(wire).not.toContain(TO);
    const got = await opener.open(wire, topic);
    expect(got).toEqual(message);
    expect(got?.sdp).toBe(SDP);
  });

  test("an envelope forged with another key is rejected", async () => {
    const { topic, opener } = await setup();
    const other = randomBytes(32);
    const { wire } = await sealEnvelope(other, topic, FROM, { kind: "hello" });
    expect(await opener.open(wire, topic)).toBeNull();
  });

  test("tampering, a wrong topic or a spoofed sender is rejected", async () => {
    const { key, topic, opener } = await setup();
    const { wire } = await sealEnvelope(key, topic, FROM, { kind: "hello" });
    const last = wire.at(-2) === "A" ? "B" : "A";
    expect(await opener.open(`${wire.slice(0, -2)}${last}${wire.at(-1)}`, topic)).toBeNull();
    expect(await opener.open(wire, randomBytes(32))).toBeNull();
    expect(await opener.open(TO + wire.slice(20), topic)).toBeNull();
    expect(await opener.open("garbage", topic)).toBeNull();
  });

  test("stale and future timestamps are rejected", async () => {
    const { key, topic, opener } = await setup();
    const old = await sealEnvelope(
      key,
      topic,
      FROM,
      { kind: "hello" },
      Date.now() - MAX_AGE_MS - 1000,
    );
    const future = await sealEnvelope(
      key,
      topic,
      FROM,
      { kind: "hello" },
      Date.now() + MAX_AGE_MS + 1000,
    );
    expect(await opener.open(old.wire, topic)).toBeNull();
    expect(await opener.open(future.wire, topic)).toBeNull();
  });

  test("an authentic envelope outside the age window reports the clock skew", async () => {
    const { key, topic } = await setup();
    const now = 1_000_000_000;
    const skews: number[] = [];
    const opener = new EnvelopeOpener(key, { now: () => now, onSkew: (o) => skews.push(o) });
    const late = await sealEnvelope(key, topic, FROM, { kind: "hello" }, now - 300_000);
    expect(await opener.open(late.wire, topic)).toBeNull();
    expect(skews).toEqual([300_000]);
    // A forgery with a stale timestamp says nothing about anyone's clock.
    const other = randomBytes(32);
    const forged = await sealEnvelope(other, topic, FROM, { kind: "hello" }, now - 300_000);
    expect(await opener.open(forged.wire, topic)).toBeNull();
    const mallory = await createIdentity();
    const spoofed = await sealEnvelope(
      key,
      topic,
      { peerId: FROM.peerId, idPub: FROM.idPub, sign: mallory.sign },
      { kind: "hello" },
      now + 300_000,
    );
    expect(await opener.open(spoofed.wire, topic)).toBeNull();
    // A fresh one is fine.
    const fresh = await sealEnvelope(key, topic, FROM, { kind: "hello" }, now - 1000);
    expect(await opener.open(fresh.wire, topic)).not.toBeNull();
    expect(skews).toEqual([300_000]);
  });

  test("a replayed envelope is rejected", async () => {
    const { key, topic, opener } = await setup();
    const { wire } = await sealEnvelope(key, topic, FROM, { kind: "hello" });
    expect(await opener.open(wire, topic)).not.toBeNull();
    expect(await opener.open(wire, topic)).toBeNull();
  });

  test("a member cannot speak for another member", async () => {
    const { key, topic, opener } = await setup();
    const victim = await createIdentity();
    const mallory = await createIdentity();
    // Claims the victim's id with its own key: the key does not hash to that id.
    const borrowedId = { peerId: victim.peerId, idPub: mallory.idPub, sign: mallory.sign };
    const a = await sealEnvelope(key, topic, borrowedId, { kind: "bye" });
    expect(await opener.open(a.wire, topic)).toBeNull();
    // Presents the victim's public key but cannot produce its signature.
    const borrowedKey = { peerId: victim.peerId, idPub: victim.idPub, sign: mallory.sign };
    const b = await sealEnvelope(key, topic, borrowedKey, { kind: "bye" });
    expect(await opener.open(b.wire, topic)).toBeNull();
    // The genuine sender still gets through.
    const c = await sealEnvelope(key, topic, victim, { kind: "bye" });
    expect((await opener.open(c.wire, topic))?.from).toBe(victim.peerId);
  });

  test("SDP minimization is lossless", () => {
    expect(expandSdp(minimizeSdp(SDP))).toBe(SDP);
  });
});

describe("envelope size", () => {
  test("a post-quantum signed offer stays far below the transport limits", async () => {
    const key = randomBytes(32);
    const sdp = `${SDP}${"a=candidate:1 1 udp 2122260223 192.168.1.20 54321 typ host\r\n".repeat(20)}`;
    const { wire } = await sealEnvelope(key, randomBytes(32), FROM, { kind: "offer", to: TO, sdp });
    expect(wire.length).toBeLessThan(20_000);
  });
});
