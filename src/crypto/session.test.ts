import { describe, expect, test } from "bun:test";
import { type Bytes, randomBytes, utf8 } from "./bytes";
import { AeadError, encapsulate, kemKeygen } from "./pq";
import {
  createIdentity,
  Handshake,
  HandshakeError,
  normalizeFingerprint,
  type PeerSession,
  peerIdOf,
} from "./session";

const FP_A = "sha-256 AA:BB:CC";
const FP_B = "sha-256 11:22:33";

async function pair(opts: { bindB?: Uint8Array; fpSeenByB?: string } = {}) {
  const bindKey = randomBytes(32);
  const a = await createIdentity();
  const b = await createIdentity();
  const ha = await Handshake.start({
    identity: a,
    remotePeerId: b.peerId,
    localFp: FP_A,
    remoteFp: FP_B,
    bindKey,
  });
  const hb = await Handshake.start({
    identity: b,
    remotePeerId: a.peerId,
    localFp: FP_B,
    remoteFp: opts.fpSeenByB ?? FP_A,
    bindKey: opts.bindB ?? bindKey,
  });
  return { a, b, ha, hb };
}

/** The whole exchange: hellos both ways, then ciphertexts both ways. */
async function exchange(ha: Handshake, hb: Handshake): Promise<[PeerSession, PeerSession]> {
  const [ctA, ctB] = await Promise.all([ha.accept(hb.hello), hb.accept(ha.hello)]);
  return Promise.all([ha.finish(ctB), hb.finish(ctA)]);
}

async function sessions(): Promise<[PeerSession, PeerSession]> {
  const { ha, hb } = await pair();
  return exchange(ha, hb);
}

const flip = (b: Uint8Array, i = 0): Bytes => {
  const out = new Uint8Array(b);
  out[i] = (out[i] as number) ^ 1;
  return out;
};

describe("session", () => {
  test("peer ids are a hash of the identity key", async () => {
    const id = await createIdentity();
    expect(id.peerId).toMatch(/^[0-9a-f]{20}$/);
    expect(await peerIdOf(id.idPub)).toBe(id.peerId);
  });

  test("both sides derive matching channel keys", async () => {
    const [sa, sb] = await sessions();
    const ca = await sa.channel("chat");
    const cb = await sb.channel("chat");
    expect(new TextDecoder().decode(await cb.decrypt(await ca.encrypt(utf8("hi b"))))).toBe("hi b");
    expect(new TextDecoder().decode(await ca.decrypt(await cb.encrypt(utf8("hi a"))))).toBe("hi a");
  });

  test("channels with different labels do not share keys", async () => {
    const [sa, sb] = await sessions();
    const msg = await (await sa.channel("chat")).encrypt(utf8("x"));
    await expect((await sb.channel("file")).decrypt(msg)).rejects.toBeInstanceOf(AeadError);
  });

  test("replayed and reordered messages are rejected", async () => {
    const [sa, sb] = await sessions();
    const ca = await sa.channel("ctrl");
    const cb = await sb.channel("ctrl");
    const m0 = await ca.encrypt(utf8("0"));
    const m1 = await ca.encrypt(utf8("1"));
    const m2 = await ca.encrypt(utf8("2"));
    await cb.decrypt(m0);
    await cb.decrypt(m2);
    await expect(cb.decrypt(m1)).rejects.toBeInstanceOf(AeadError);
    await expect(cb.decrypt(m2)).rejects.toBeInstanceOf(AeadError);
  });

  test("a tampered message or counter is rejected and does not advance the counter", async () => {
    const [sa, sb] = await sessions();
    const ca = await sa.channel("ctrl");
    const cb = await sb.channel("ctrl");
    const m = await ca.encrypt(utf8("payload"));
    await expect(cb.decrypt(flip(m, m.length - 1))).rejects.toBeInstanceOf(AeadError);
    await expect(cb.decrypt(flip(m, 7))).rejects.toBeInstanceOf(AeadError);
    expect(new TextDecoder().decode(await cb.decrypt(m))).toBe("payload");
  });

  test("a hello claiming another identity is rejected", async () => {
    const { ha, hb } = await pair();
    const mallory = await createIdentity();
    await expect(ha.accept({ ...hb.hello, idPub: mallory.idPub })).rejects.toBeInstanceOf(
      HandshakeError,
    );
  });

  test("a forged signature is rejected", async () => {
    const { ha, hb } = await pair();
    await expect(ha.accept({ ...hb.hello, sig: flip(hb.hello.sig, 50) })).rejects.toBeInstanceOf(
      HandshakeError,
    );
  });

  test("a swapped KEM key or a tampered SAS commitment is rejected", async () => {
    const { ha, hb } = await pair();
    await expect(ha.accept({ ...hb.hello, kemPub: kemKeygen().publicKey })).rejects.toBeInstanceOf(
      HandshakeError,
    );
    await expect(ha.accept({ ...hb.hello, commit: flip(hb.hello.commit) })).rejects.toBeInstanceOf(
      HandshakeError,
    );
  });

  test("a ciphertext before the hello, or a garbled one, is rejected", async () => {
    const { ha, hb } = await pair();
    const ctB = await hb.accept(ha.hello);
    await expect(ha.finish(ctB)).rejects.toBeInstanceOf(HandshakeError);
    await ha.accept(hb.hello);
    await expect(ha.finish(ctB.slice(0, 100))).rejects.toBeInstanceOf(HandshakeError);
  });

  test("a ciphertext from someone else gives keys that do not work", async () => {
    const { ha, hb } = await pair();
    const ctA = await ha.accept(hb.hello);
    await hb.accept(ha.hello);
    // Mallory encapsulates to A's (public) KEM key herself, in place of B's ciphertext.
    const forged = encapsulate(ha.hello.kemPub).ciphertext;
    const sa = await ha.finish(forged);
    const sb = await hb.finish(ctA);
    const msg = await (await sa.channel("ctrl")).encrypt(utf8("x"));
    await expect((await sb.channel("ctrl")).decrypt(msg)).rejects.toBeInstanceOf(AeadError);
  });

  test("the revealed SAS nonce must open the commitment", async () => {
    const { ha, hb } = await pair();
    const [sa, sb] = await exchange(ha, hb);
    expect(await sa.reveal(randomBytes(32))).toBe(false);
    expect(await sa.reveal(sb.sas.nonce)).toBe(true);
    expect(await sa.remoteSasNonce).toEqual(sb.sas.nonce);
  });

  test("mismatched DTLS fingerprints (MITM) are rejected", async () => {
    const { ha, hb } = await pair({ fpSeenByB: "sha-256 EE:EE:EE" });
    await expect(ha.accept(hb.hello)).rejects.toBeInstanceOf(HandshakeError);
  });

  test("peers in different rooms cannot talk", async () => {
    const { ha, hb } = await pair({ bindB: randomBytes(32) });
    await expect(ha.accept(hb.hello)).rejects.toBeInstanceOf(HandshakeError);
  });

  test("fingerprints are normalized", () => {
    expect(normalizeFingerprint("  SHA-256 ab:cd ")).toBe("sha-256 AB:CD");
  });
});
