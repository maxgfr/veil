/**
 * Group encryption with sender keys.
 *
 * Each member encrypts its messages (and media frames) once, with its own
 * random 256-bit sender key and pqbox's AEAD; relayed copies are therefore
 * end-to-end encrypted for the room members only, and intermediate peers can
 * neither read nor forge them (frames are also signed with the author's
 * identity key).
 *
 * A sender key is distributed in a pqbox sealed box (ML-KEM-1024 + ECDH
 * P-384) to each member's static KEM key for the session, announced in its
 * signed presence. The sealed plaintext names the author, the recipient and
 * the key id, so a wrap cannot be passed off as someone else's. The key is
 * rotated whenever someone leaves (the departed member never receives the new
 * key) and every 10 minutes or 10 000 messages.
 */
import {
  type Bytes,
  bytes,
  concat,
  equalBytes,
  fromB64u,
  randomBytes,
  readU32,
  toB64u,
  u32,
  utf8,
} from "./bytes";
import { decrypt, encrypt, generateKey, type KeyPair, kemKeygen, openSealed, sealTo } from "./pq";
import type { Identity } from "./session";

export const ROTATE_MS = 10 * 60_000;
export const ROTATE_MESSAGES = 10_000;
/** Keys kept per remote author, so in-flight messages survive a rotation. */
const KEEP_REMOTE_KEYS = 4;
/**
 * Recipients per `skey` frame: a wrap is about 2.4 KB of base64, so a frame
 * (with its signature) stays well under the 64 KiB a DataChannel message can carry.
 */
export const SKEY_BATCH = 8;

interface KeyEntry {
  keyId: number;
  raw: Bytes;
}

interface OwnKey extends KeyEntry {
  createdAt: number;
  count: number;
}

export interface Wrapped {
  keyId: number;
  wraps: Record<string, string>;
}

function wrapPrefix(author: string, recipient: string, keyId: number): Bytes {
  return concat(utf8(`veil/skwrap/v2|${author}|${recipient}|`), u32(keyId));
}

function dataAad(author: string, keyId: number): Bytes {
  return concat(utf8(`veil/sk/v2|${author}|`), u32(keyId));
}

export type DecryptResult = { ok: Bytes } | { unknownKey: number } | { invalid: true };

export class SenderKeys {
  private current!: OwnKey;
  private readonly remote = new Map<string, KeyEntry[]>();

  private constructor(
    readonly identity: Identity,
    /** Our static KEM key for the session: members seal sender keys and routed offers to it. */
    private readonly staticKey: KeyPair,
    private readonly now: () => number,
  ) {}

  static async create(identity: Identity, now: () => number = Date.now): Promise<SenderKeys> {
    const sk = new SenderKeys(identity, kemKeygen(), now);
    await sk.rotate();
    return sk;
  }

  /** Our static KEM public key, as announced in presence. */
  get kemPub(): string {
    return toB64u(this.staticKey.publicKey);
  }

  get keyId(): number {
    return this.current.keyId;
  }

  /** Raw key material of the current own key (used to derive the media key). */
  get currentRaw(): Bytes {
    return this.current.raw;
  }

  needsRotation(): boolean {
    return (
      this.now() - this.current.createdAt >= ROTATE_MS || this.current.count >= ROTATE_MESSAGES
    );
  }

  async rotate(): Promise<void> {
    let keyId = readU32(randomBytes(4));
    if (this.current && keyId === this.current.keyId) keyId = (keyId + 1) >>> 0;
    this.current = { keyId, raw: generateKey(), createdAt: this.now(), count: 0 };
  }

  /**
   * Seals the current key for each recipient (by static KEM public key), in
   * batches of SKEY_BATCH recipients: one `skey` frame per batch.
   */
  async wrap(recipients: readonly { peerId: string; kemPub: Uint8Array }[]): Promise<Wrapped[]> {
    const me = this.identity.peerId;
    const { keyId, raw } = this.current;
    const out: Wrapped[] = [];
    for (const r of recipients) {
      if (r.peerId === me) continue;
      let sealed: Bytes;
      try {
        sealed = sealTo(r.kemPub, concat(wrapPrefix(me, r.peerId, keyId), raw));
      } catch {
        continue; // A malformed key in someone's presence: they just don't get ours.
      }
      let batch = out.at(-1);
      if (!batch || Object.keys(batch.wraps).length >= SKEY_BATCH) {
        batch = { keyId, wraps: {} };
        out.push(batch);
      }
      batch.wraps[r.peerId] = toB64u(sealed);
    }
    return out;
  }

  /** Stores the key `author` wrapped for us. Returns false if there is none for us or it is invalid. */
  async receive(author: string, body: Wrapped): Promise<boolean> {
    const me = this.identity.peerId;
    const wrapped = body.wraps[me];
    if (!wrapped || author === me) return false;
    try {
      const plain = openSealed(this.staticKey.secretKey, fromB64u(wrapped));
      const prefix = wrapPrefix(author, me, body.keyId);
      if (
        plain.length !== prefix.length + 32 ||
        !equalBytes(plain.subarray(0, prefix.length), prefix)
      )
        return false;
      const raw = bytes(plain.slice(prefix.length));
      const list = this.remote.get(author) ?? [];
      if (!list.some((e) => e.keyId === body.keyId)) {
        list.unshift({ keyId: body.keyId, raw });
        list.length = Math.min(list.length, KEEP_REMOTE_KEYS);
      }
      this.remote.set(author, list);
      return true;
    } catch {
      return false;
    }
  }

  /** Opens a sealed box addressed to our static KEM key (mesh-routed signaling). */
  openSealed(sealed: Uint8Array): Bytes {
    return openSealed(this.staticKey.secretKey, sealed);
  }

  hasKey(author: string, keyId: number): boolean {
    return this.remote.get(author)?.some((e) => e.keyId === keyId) ?? false;
  }

  /** Remote keys of an author, newest first (for the media worker). */
  remoteKeys(author: string): readonly { keyId: number; raw: Bytes }[] {
    return this.remote.get(author) ?? [];
  }

  /** data = keyId (4) || pqbox AEAD(payload). */
  async encrypt(payload: Uint8Array): Promise<Bytes> {
    const { keyId, raw } = this.current;
    this.current.count++;
    return concat(u32(keyId), encrypt(raw, payload, dataAad(this.identity.peerId, keyId)));
  }

  async decrypt(author: string, data: Uint8Array): Promise<DecryptResult> {
    if (data.length < 4) return { invalid: true };
    const keyId = readU32(data);
    const e = this.remote.get(author)?.find((x) => x.keyId === keyId);
    if (!e) return { unknownKey: keyId };
    try {
      return { ok: decrypt(e.raw, data.subarray(4), dataAad(author, keyId)) };
    } catch {
      return { invalid: true };
    }
  }

  forget(author: string): void {
    this.remote.delete(author);
  }
}
