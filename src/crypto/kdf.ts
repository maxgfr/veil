/**
 * The room passphrase's Argon2id (64 MiB, 3 passes), off the page's thread.
 *
 * pqbox runs Argon2id synchronously, a second or more of solid CPU on a phone,
 * so the page derives the key in a dedicated worker (workers/kdf-worker.ts),
 * one per derivation: its 64 MiB are released as soon as the key is back. A
 * worker that cannot start, fails to load or does not answer in time (killed
 * by the browser, a lost message) is terminated and the key is derived here
 * instead, so joining a room never hangs. Both paths give the same bytes.
 */
import { trustedScriptUrl } from "../security";
import { type Bytes, bytes } from "./bytes";
import { argon2id, passphraseBytes } from "./pq";

/** About 0.3 s on a laptop and seconds on an old phone: past this, the worker is presumed lost. */
export const KDF_TIMEOUT_MS = 60_000;

export type Stretch = (passphrase: string, salt: Uint8Array) => Promise<Bytes>;

/** What the worker sends back. */
export interface KdfReply {
  key?: Uint8Array;
  error?: string;
}

/** What the page sends the worker (the password's buffer is transferred, then zeroed there). */
export interface KdfJob {
  password: Uint8Array;
  salt: Uint8Array;
}

/** Argon2id on this thread, which it blocks: the fallback when no worker answers. */
export const stretchHere: Stretch = async (passphrase, salt) => {
  const pw = passphraseBytes(passphrase);
  try {
    return argon2id(pw, salt);
  } finally {
    pw.fill(0);
  }
};

/** One derivation in a fresh worker; null when the worker could not do it. */
function runInWorker(
  spawn: () => Worker,
  passphrase: string,
  salt: Uint8Array,
  timeoutMs: number,
): Promise<KdfReply | null> {
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = spawn();
    } catch {
      resolve(null);
      return;
    }
    const finish = (reply: KdfReply | null) => {
      clearTimeout(timer);
      worker.terminate();
      resolve(reply);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    worker.onmessage = (e: MessageEvent<KdfReply>) => finish(e.data);
    worker.onmessageerror = () => finish(null);
    worker.onerror = (e) => {
      e.preventDefault();
      finish(null);
    };
    const password = passphraseBytes(passphrase);
    const job: KdfJob = { password, salt: salt.slice() };
    worker.postMessage(job, [password.buffer]);
  });
}

/** Argon2id in workers made by `spawn`, falling back to this thread when one is lost. */
export function workerStretch(spawn: () => Worker, timeoutMs = KDF_TIMEOUT_MS): Stretch {
  return async (passphrase, salt) => {
    const reply = await runInWorker(spawn, passphrase, salt, timeoutMs);
    if (!reply) return stretchHere(passphrase, salt);
    if (!reply.key) throw new Error(reply.error ?? "key derivation failed");
    return bytes(reply.key);
  };
}

function kdfWorkerUrl(): string | undefined {
  return typeof __KDF_WORKER_URL__ === "string" && typeof Worker !== "undefined"
    ? __KDF_WORKER_URL__
    : undefined;
}

/**
 * Argon2id (RFC 9106, v0x13; 64 MiB, 3 passes, 1 lane) of the NFKC-normalized
 * passphrase, 32 bytes: in the build's worker, or on this thread where there
 * is none (unit tests).
 */
export function stretchPassphrase(passphrase: string, salt: Uint8Array): Promise<Bytes> {
  const url = kdfWorkerUrl();
  if (!url) return stretchHere(passphrase, salt);
  const spawn = () =>
    new Worker(trustedScriptUrl(url) as unknown as string, { type: "module", name: "veil-kdf" });
  return workerStretch(spawn)(passphrase, salt);
}
