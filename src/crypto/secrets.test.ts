import { describe, expect, test } from "bun:test";
import { utf8 } from "./bytes";
import { decrypt, encrypt } from "./pq";
import { newRoomKey, utcDay } from "./room";
import { deriveRoom } from "./secrets";

describe("room secrets", () => {
  test("derivation is deterministic, the topic rotates daily, keys do not", async () => {
    const key = newRoomKey();
    const d = utcDay(Date.UTC(2026, 9, 12, 12));
    const a = await deriveRoom(key, undefined, d);
    const b = await deriveRoom(key, undefined, d);
    const next = await deriveRoom(key, undefined, d + 1);
    expect(a.topic).toEqual(b.topic);
    expect(a.topic).not.toEqual(next.topic);
    expect(a.sasSalt).toEqual(next.sasSalt);
    expect(decrypt(next.sigKey, encrypt(a.sigKey, utf8("x")))).toEqual(utf8("x"));
    expect(a.topicHex).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a passphrase changes every derived secret", async () => {
    const key = newRoomKey();
    const plain = await deriveRoom(key, undefined, 1);
    const withPass = await deriveRoom(key, "correct horse", 1);
    const again = await deriveRoom(key, "correct horse", 1);
    const otherPass = await deriveRoom(key, "wrong horse", 1);
    expect(again.topic).toEqual(withPass.topic);
    expect(withPass.topic).not.toEqual(plain.topic);
    expect(withPass.topic).not.toEqual(otherPass.topic);
    expect(withPass.bindKey).not.toEqual(plain.bindKey);
    expect(withPass.sasSalt).not.toEqual(otherPass.sasSalt);
    expect(() => decrypt(otherPass.sigKey, encrypt(withPass.sigKey, utf8("x")))).toThrow();
  }, 60_000);

  test("another room key derives unrelated secrets", async () => {
    const a = await deriveRoom(newRoomKey(), undefined, 1);
    const b = await deriveRoom(newRoomKey(), undefined, 1);
    expect(a.topic).not.toEqual(b.topic);
    expect(a.sigKey).not.toEqual(b.sigKey);
    expect(a.bindKey).not.toEqual(b.bindKey);
  });
});
