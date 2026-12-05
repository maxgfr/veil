/**
 * The room passphrase's Argon2id (see crypto/kdf.ts), off the page's thread:
 * one derivation per worker, which the page terminates once the key is back.
 */
import type { KdfJob, KdfReply } from "../crypto/kdf";
import { argon2id } from "../crypto/pq";

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<KdfJob>) => void) | null;
  postMessage(msg: KdfReply): void;
};

scope.onmessage = ({ data }) => {
  try {
    scope.postMessage({ key: argon2id(data.password, data.salt) });
  } catch (err) {
    scope.postMessage({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    data.password.fill(0);
  }
};
