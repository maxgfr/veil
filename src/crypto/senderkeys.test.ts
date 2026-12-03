import { describe, expect, test } from "bun:test";
import { fromB64u, toB64u, utf8 } from "./bytes";
import { kemKeygen, sealTo } from "./pq";
import { ROTATE_MESSAGES, ROTATE_MS, SenderKeys, SKEY_BATCH, type Wrapped } from "./senderkeys";
import { createIdentity } from "./session";

async function members(n: number, now?: () => number) {
  return Promise.all(
    Array.from({ length: n }, async () => SenderKeys.create(await createIdentity(), now)),
  );
}

const recipient = (s: SenderKeys) => ({ peerId: s.identity.peerId, kemPub: fromB64u(s.kemPub) });
const decode = (r: Awaited<ReturnType<SenderKeys["decrypt"]>>) =>
  "ok" in r ? new TextDecoder().decode(r.ok) : r;
const one = async (p: Promise<Wrapped[]>): Promise<Wrapped> => {
  const list = await p;
  expect(list.length).toBe(1);
  return list[0] as Wrapped;
};

describe("sender keys", () => {
  test("a key wrapped for every member lets each of them decrypt", async () => {
    const [a, b, c] = (await members(3)) as [SenderKeys, SenderKeys, SenderKeys];
    const body = await one(a.wrap([b, c].map(recipient)));
    expect(await b.receive(a.identity.peerId, body)).toBe(true);
    expect(await c.receive(a.identity.peerId, body)).toBe(true);
    const ct = await a.encrypt(utf8("hello room"));
    expect(decode(await b.decrypt(a.identity.peerId, ct))).toBe("hello room");
    expect(decode(await c.decrypt(a.identity.peerId, ct))).toBe("hello room");
  });

  test("many recipients are split into batches", async () => {
    const [a] = (await members(1)) as [SenderKeys];
    const others = Array.from({ length: SKEY_BATCH * 2 + 1 }, (_, i) => ({
      peerId: i.toString(16).padStart(20, "0"),
      kemPub: kemKeygen().publicKey,
    }));
    const batches = await a.wrap(others);
    expect(batches.map((b) => Object.keys(b.wraps).length)).toEqual([SKEY_BATCH, SKEY_BATCH, 1]);
    expect(new Set(batches.map((b) => b.keyId)).size).toBe(1);
  });

  test("after rotation on departure, the departed member cannot decrypt", async () => {
    const [a, b, gone] = (await members(3)) as [SenderKeys, SenderKeys, SenderKeys];
    const first = await one(a.wrap([b, gone].map(recipient)));
    await b.receive(a.identity.peerId, first);
    await gone.receive(a.identity.peerId, first);
    await a.rotate();
    const second = await one(a.wrap([b].map(recipient)));
    expect(await gone.receive(a.identity.peerId, second)).toBe(false);
    await b.receive(a.identity.peerId, second);
    const ct = await a.encrypt(utf8("after"));
    expect(decode(await b.decrypt(a.identity.peerId, ct))).toBe("after");
    expect(await gone.decrypt(a.identity.peerId, ct)).toEqual({ unknownKey: second.keyId });
  });

  test("another member's key cannot unwrap, and a wrap passed off as someone else's is refused", async () => {
    const [a, b, outsider] = (await members(3)) as [SenderKeys, SenderKeys, SenderKeys];
    const body = await one(a.wrap([recipient(b)]));
    const stolen = {
      ...body,
      wraps: { [outsider.identity.peerId]: body.wraps[b.identity.peerId] as string },
    };
    expect(await outsider.receive(a.identity.peerId, stolen)).toBe(false);
    // Claiming the wrap came from someone else, or for another key id, breaks the sealed prefix.
    expect(await b.receive(outsider.identity.peerId, body)).toBe(false);
    expect(await b.receive(a.identity.peerId, { ...body, keyId: (body.keyId + 1) >>> 0 })).toBe(
      false,
    );
    // A box sealed to b with the wrong framing is refused too.
    const raw = sealTo(fromB64u(b.kemPub), new Uint8Array(32));
    const bogus = { keyId: body.keyId, wraps: { [b.identity.peerId]: toB64u(raw) } };
    expect(await b.receive(a.identity.peerId, bogus)).toBe(false);
    expect(await b.receive(a.identity.peerId, body)).toBe(true);
  });

  test("tampered ciphertexts and wraps are invalid", async () => {
    const [a, b] = (await members(2)) as [SenderKeys, SenderKeys];
    const body = await one(a.wrap([recipient(b)]));
    const wrap = fromB64u(body.wraps[b.identity.peerId] as string);
    wrap[wrap.length - 1] = (wrap[wrap.length - 1] as number) ^ 1;
    const tampered = { ...body, wraps: { [b.identity.peerId]: toB64u(wrap) } };
    expect(await b.receive(a.identity.peerId, tampered)).toBe(false);
    await b.receive(a.identity.peerId, body);
    const ct = await a.encrypt(utf8("x"));
    ct[ct.length - 1] = (ct[ct.length - 1] as number) ^ 1;
    expect(await b.decrypt(a.identity.peerId, ct)).toEqual({ invalid: true });
  });

  test("rotation is due after 10 minutes or 10 000 messages", async () => {
    let t = 1_000_000;
    const [a] = (await members(1, () => t)) as [SenderKeys];
    expect(a.needsRotation()).toBe(false);
    t += ROTATE_MS;
    expect(a.needsRotation()).toBe(true);
    await a.rotate();
    expect(a.needsRotation()).toBe(false);
    for (let i = 0; i < ROTATE_MESSAGES; i++) await a.encrypt(utf8(""));
    expect(a.needsRotation()).toBe(true);
  });

  test("old keys stay usable for in-flight messages after a rotation", async () => {
    const [a, b] = (await members(2)) as [SenderKeys, SenderKeys];
    await b.receive(a.identity.peerId, await one(a.wrap([recipient(b)])));
    const inflight = await a.encrypt(utf8("old"));
    await a.rotate();
    await b.receive(a.identity.peerId, await one(a.wrap([recipient(b)])));
    expect(decode(await b.decrypt(a.identity.peerId, inflight))).toBe("old");
  });
});
