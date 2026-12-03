import { describe, expect, test } from "bun:test";
import { concat, fromHex, randomBytes, toHex, utf8 } from "./bytes";
import {
  AeadError,
  decapsulate,
  decrypt,
  encapsulate,
  encrypt,
  generateKey,
  hkdf,
  hmac,
  KEM_PUBLIC_KEY_BYTES,
  kemKeygen,
  openSealed,
  SIGN_PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
  sealTo,
  sha256,
  sign,
  signKeygen,
  stretchPassphrase,
  verify,
} from "./pq";

const flip = (b: Uint8Array, i: number): Uint8Array => {
  const out = b.slice();
  out[i] = (out[i] as number) ^ 1;
  return out;
};

describe("pqbox adapter", () => {
  test("SHA-256, HKDF and HMAC match their RFC vectors", () => {
    expect(toHex(sha256(utf8("abc")))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    // RFC 5869, test case 1.
    const okm = hkdf(
      new Uint8Array(22).fill(0x0b),
      fromHex("000102030405060708090a0b0c"),
      fromHex("f0f1f2f3f4f5f6f7f8f9"),
      42,
    );
    expect(toHex(okm)).toBe(
      "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
    );
    // RFC 4231, test case 2.
    expect(toHex(hmac(utf8("Jefe"), utf8("what do ya want for nothing?")))).toBe(
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
  });

  test("AEAD round-trips with AAD, with a fresh nonce each time", () => {
    const key = generateKey();
    const sealed = encrypt(key, utf8("hello"), utf8("aad"));
    expect(decrypt(key, sealed, utf8("aad"))).toEqual(utf8("hello"));
    expect(encrypt(key, utf8("hello"), utf8("aad"))).not.toEqual(sealed);
  });

  test("AEAD rejects tampering, another AAD and another key", () => {
    const key = generateKey();
    const sealed = encrypt(key, utf8("secret"), utf8("topic"));
    for (const i of [0, 6, 30, sealed.length - 1])
      expect(() => decrypt(key, flip(sealed, i), utf8("topic"))).toThrow(AeadError);
    expect(() => decrypt(key, sealed, utf8("other"))).toThrow(AeadError);
    expect(() => decrypt(key, sealed.slice(0, 20), utf8("topic"))).toThrow(AeadError);
    expect(() => decrypt(generateKey(), sealed, utf8("topic"))).toThrow(AeadError);
  });

  test("signatures verify, and fail for another message, key or a flipped bit", () => {
    const a = signKeygen();
    const b = signKeygen();
    expect(a.publicKey.length).toBe(SIGN_PUBLIC_KEY_BYTES);
    const sig = sign(a.secretKey, utf8("msg"));
    expect(sig.length).toBe(SIGNATURE_BYTES);
    expect(verify(a.publicKey, utf8("msg"), sig)).toBe(true);
    expect(verify(a.publicKey, utf8("other"), sig)).toBe(false);
    expect(verify(b.publicKey, utf8("msg"), sig)).toBe(false);
    expect(verify(a.publicKey, utf8("msg"), flip(sig, 100))).toBe(false);
    expect(verify(a.publicKey, utf8("msg"), sig.slice(1))).toBe(false);
    expect(verify(randomBytes(SIGN_PUBLIC_KEY_BYTES), utf8("msg"), sig)).toBe(false);
  });

  test("KEM: both sides agree, another key does not", () => {
    const kp = kemKeygen();
    expect(kp.publicKey.length).toBe(KEM_PUBLIC_KEY_BYTES);
    const { ciphertext, sharedSecret } = encapsulate(kp.publicKey);
    expect(decapsulate(kp.secretKey, ciphertext)).toEqual(sharedSecret);
    expect(decapsulate(kemKeygen().secretKey, ciphertext)).not.toEqual(sharedSecret);
  });

  test("sealed boxes open with the recipient's key only", () => {
    const kp = kemKeygen();
    const box = sealTo(kp.publicKey, utf8("key material"));
    expect(openSealed(kp.secretKey, box)).toEqual(utf8("key material"));
    expect(() => openSealed(kemKeygen().secretKey, box)).toThrow(AeadError);
    expect(() => openSealed(kp.secretKey, flip(box, box.length - 1))).toThrow(AeadError);
  });

  test("Argon2id stretching is deterministic, NFKC-normalized and salt-bound", async () => {
    const salt = utf8("veil/v2/test-salt");
    const a = await stretchPassphrase("correct horse", salt);
    expect(a.length).toBe(32);
    expect(await stretchPassphrase("correct horse", salt)).toEqual(a);
    expect(await stretchPassphrase("correct horsf", salt)).not.toEqual(a);
    expect(await stretchPassphrase("correct horse", utf8("veil/v2/other-salt"))).not.toEqual(a);
    // "ﬁ" (U+FB01) normalizes to "fi" under NFKC.
    expect(await stretchPassphrase("ﬁ", salt)).toEqual(await stretchPassphrase("fi", salt));
  }, 60_000);

  test("Argon2id stretching matches fixed vectors (Argon2id v0x13, m=64 MiB, t=3, p=1)", async () => {
    // The room's salt: "veil/v2/passphrase" || key. The CLI pins the same bytes (cli/src/crypto.rs).
    const salt = concat(
      utf8("veil/v2/passphrase"),
      fromHex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"),
    );
    expect(toHex(await stretchPassphrase("correct horse", salt))).toBe(
      "57c3376efc3f66511228d02adc32bc72ae49874b02c391bdda69a6e1096599b2",
    );
    // NFKC: "ﬁ" (U+FB01) becomes "fi" and "e" + U+0301 becomes "é" (U+00E9).
    const nfkc = "74c1752d356dbafc0f815193b4c4399a8a459998865ffc45e806be995d5cc96f";
    expect(toHex(await stretchPassphrase("\u{FB01}x cafe\u{301}", salt))).toBe(nfkc);
    expect(toHex(await stretchPassphrase("fix caf\u{E9}", salt))).toBe(nfkc);
  }, 60_000);
});
