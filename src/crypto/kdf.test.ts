import { describe, expect, test } from "bun:test";
import { concat, fromHex, toHex, utf8 } from "./bytes";
import { type Stretch, stretchHere, stretchPassphrase, workerStretch } from "./kdf";
import { argon2id, passphraseBytes } from "./pq";

// The room's salt: "veil/v2/passphrase" || key. The CLI pins the same bytes (cli/src/crypto.rs).
const SALT = concat(
  utf8("veil/v2/passphrase"),
  fromHex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"),
);
const CORRECT_HORSE = "57c3376efc3f66511228d02adc32bc72ae49874b02c391bdda69a6e1096599b2";
const NFKC = "74c1752d356dbafc0f815193b4c4399a8a459998865ffc45e806be995d5cc96f";

/** Fixed vectors (Argon2id v0x13, m = 64 MiB, t = 3, p = 1, 32 bytes) through `stretch`. */
async function expectVectors(stretch: Stretch): Promise<void> {
  expect(toHex(await stretch("correct horse", SALT))).toBe(CORRECT_HORSE);
  // NFKC: "ﬁ" (U+FB01) becomes "fi" and "e" + U+0301 becomes "é" (U+00E9).
  expect(toHex(await stretch("\u{FB01}x cafe\u{301}", SALT))).toBe(NFKC);
  expect(toHex(await stretch("fix caf\u{E9}", SALT))).toBe(NFKC);
}

const kdfWorker = () =>
  new Worker(new URL("../workers/kdf-worker.ts", import.meta.url).href, { type: "module" });
const blobWorker = (source: string) =>
  new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));

describe("passphrase Argon2id", () => {
  test("pqbox's Argon2id matches the fixed vectors", () => {
    expect(toHex(argon2id(passphraseBytes("correct horse"), SALT))).toBe(CORRECT_HORSE);
    expect(toHex(argon2id(passphraseBytes("\u{FB01}x cafe\u{301}"), SALT))).toBe(NFKC);
  }, 60_000);

  test("on this thread: the fixed vectors", () => expectVectors(stretchHere), 60_000);

  test(
    "without a build's worker, stretchPassphrase derives here",
    () => expectVectors(stretchPassphrase),
    60_000,
  );

  test(
    "in the worker: the same fixed vectors",
    () => expectVectors(workerStretch(kdfWorker)),
    60_000,
  );

  test(
    "a worker that never answers times out, and the key is derived here",
    () => expectVectors(workerStretch(() => blobWorker("self.onmessage = () => {};"), 50)),
    60_000,
  );

  test("a worker that cannot start or fails to load falls back to this thread", async () => {
    await expectVectors(
      workerStretch(() => {
        throw new Error("no worker");
      }),
    );
    expect(
      toHex(
        await workerStretch(() => blobWorker("throw new Error('broken');"))("correct horse", SALT),
      ),
    ).toBe(CORRECT_HORSE);
  }, 60_000);

  test("a worker error is reported, never turned into a key", async () => {
    const failing = workerStretch(() =>
      blobWorker("self.onmessage = () => self.postMessage({ error: 'InvalidParams' });"),
    );
    await expect(failing("correct horse", SALT)).rejects.toThrow("InvalidParams");
  });

  test("deterministic, NFKC-normalized and salt-bound", async () => {
    const stretch = workerStretch(kdfWorker);
    const salt = utf8("veil/v2/test-salt");
    const a = await stretch("correct horse", salt);
    expect(a.length).toBe(32);
    expect(await stretch("correct horse", salt)).toEqual(a);
    expect(await stretch("correct horsf", salt)).not.toEqual(a);
    expect(await stretch("correct horse", utf8("veil/v2/other-salt"))).not.toEqual(a);
    expect(await stretch("ﬁ", salt)).toEqual(await stretch("fi", salt));
  }, 60_000);
});
