/**
 * Secrets this device keeps between visits: scheduled meetings (their links
 * hold room keys) and a TURN password. The old address, on maxgfr.github.io,
 * shared its storage with other sites, so none of them is ever stored in clear:
 * each is sealed by llm-connect's PQBox store with a random key in IndexedDB.
 * The named record is authenticated; a copy of the full browser profile or
 * same-origin script can still access the key (see SECURITY.md).
 */
import { type SealedStore, sealedStore } from "llm-connect/sealed-store";
import { fromB64u, toB64u } from "../crypto/bytes";

export interface Sealer {
  /** Rejects when it cannot seal (no IndexedDB or WebAssembly). */
  seal(plain: string): Promise<string>;
  /** Rejects when the text cannot be opened (another key, tampered, no storage). */
  open(sealed: string): Promise<string>;
  /** True only for the historical unprefixed format. */
  needsMigration?(sealed: string): boolean;
}

export const secrets: SealedStore = sealedStore({ dbName: "veil-sealed" });

const IV = 12;
const TAG = 16;

/** Seals as text under `name`, so one secret cannot be passed off as another. */
export function sealerFor(
  name: string,
  store: Pick<SealedStore, "seal" | "unseal"> = secrets,
): Sealer {
  return {
    needsMigration: (sealed) => !sealed.includes(":"),
    async seal(plain) {
      return `pq3:${toB64u(await store.seal(name, plain))}`;
    },
    async open(sealed) {
      let record: unknown;
      if (sealed.startsWith("pq3:")) {
        record = fromB64u(sealed.slice(4));
      } else {
        if (sealed.includes(":")) throw new Error("unsupported sealed text format");
        // Historical unprefixed AES-GCM text: read-only, never write it again.
        const b = fromB64u(sealed);
        if (b.length < IV + TAG) throw new Error("sealed text too short");
        record = { v: 2, iv: b.slice(0, IV), ciphertext: b.slice(IV).buffer };
      }
      const plain = await store.unseal(name, record);
      if (plain === null) throw new Error("sealed text does not open");
      return plain;
    },
  };
}
