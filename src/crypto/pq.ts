/**
 * Every cryptographic primitive of the room engine, from pqbox
 * (https://github.com/maxgfr/pqbox, a Rust core compiled to WebAssembly).
 * The suite is pqbox's default, `pqbox-max`: ML-KEM-1024 + ECDH P-384 hybrid
 * KEM and sealed boxes, composite ML-DSA-87 + ECDSA P-384 signatures,
 * XChaCha20-Poly1305, HKDF-SHA-256, HMAC-SHA-256 and SHA-256, plus Argon2id
 * key derivation for the room passphrase.
 *
 * pqbox embeds its WebAssembly module, so this file (and everything that
 * imports it) belongs to the lazily loaded room engine, never to the first
 * screen. Link parsing (crypto/room.ts) and byte helpers (crypto/bytes.ts)
 * stay free of it.
 */
import * as pqbox from "pqbox";
import { type Bytes, bytes, utf8 } from "./bytes";

/** Serialized sizes in the `pqbox-max` suite (the `PQB` header included). */
export const SIGN_PUBLIC_KEY_BYTES = 2695;
export const SIGNATURE_BYTES = 4729;
export const KEM_PUBLIC_KEY_BYTES = 1671;
/** AEAD overhead: 6-byte header, 24-byte nonce, 16-byte tag. */
export const AEAD_OVERHEAD = 46;

/** base64url length (no padding) of `n` bytes. */
export const b64uLength = (n: number): number => Math.ceil((n * 4) / 3);

export class AeadError extends Error {
  constructor() {
    super("decryption failed");
    this.name = "AeadError";
  }
}

export function sha256(data: Uint8Array): Bytes {
  return bytes(pqbox.sha256(data));
}

/** HKDF-SHA-256, 32 bytes by default. */
export function hkdf(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: string | Uint8Array,
  length = 32,
): Bytes {
  return bytes(
    pqbox.hkdfSha256(ikm, { salt, info: typeof info === "string" ? utf8(info) : info, length }),
  );
}

export function hmac(key: Uint8Array, message: Uint8Array): Bytes {
  return bytes(pqbox.hmacSha256(key, message));
}

/** A fresh random 256-bit symmetric key. */
export function generateKey(): Bytes {
  return bytes(pqbox.generateKey());
}

/** XChaCha20-Poly1305 with a random 192-bit nonce: header || nonce || ciphertext || tag. */
export function encrypt(key: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array): Bytes {
  if (key.length !== 32) throw new Error("AEAD key must be 32 bytes");
  return bytes(
    pqbox.encrypt(key, plaintext, { algorithm: "xchacha20poly1305", ...(aad ? { aad } : {}) }),
  );
}

/** Throws AeadError for anything that does not authenticate. */
export function decrypt(key: Uint8Array, sealed: Uint8Array, aad?: Uint8Array): Bytes {
  try {
    // PQBox's generic reader supports other AEAD algorithms. The Veil wire
    // protocol accepts only XChaCha20-Poly1305 (algorithm byte 0x01 in PQB).
    if (sealed.length < AEAD_OVERHEAD || sealed[5] !== 0x01) throw new AeadError();
    return bytes(pqbox.decrypt(key, sealed, aad ? { aad } : {}));
  } catch {
    throw new AeadError();
  }
}

export interface KeyPair {
  publicKey: Bytes;
  secretKey: Bytes;
}

const pair = (kp: pqbox.KeyPair): KeyPair => ({
  publicKey: bytes(kp.publicKey),
  secretKey: bytes(kp.secretKey),
});

/** Composite ML-DSA-87 + ECDSA P-384 signing key pair. */
export function signKeygen(): KeyPair {
  return pair(pqbox.signKeygen());
}

export function sign(secretKey: Uint8Array, message: Uint8Array): Bytes {
  return bytes(pqbox.sign(secretKey, message));
}

/** False for anything that is not a valid `pqbox-max` signature by `publicKey` (never throws). */
export function verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (publicKey.length !== SIGN_PUBLIC_KEY_BYTES || signature.length !== SIGNATURE_BYTES)
    return false;
  try {
    return pqbox.verify(publicKey, message, signature);
  } catch {
    return false;
  }
}

/** ML-KEM-1024 + ECDH P-384 hybrid KEM key pair. */
export function kemKeygen(): KeyPair {
  return pair(pqbox.kemKeygen());
}

export function encapsulate(publicKey: Uint8Array): { ciphertext: Bytes; sharedSecret: Bytes } {
  const e = pqbox.kemEncapsulate(publicKey);
  return { ciphertext: bytes(e.ciphertext), sharedSecret: bytes(e.sharedSecret) };
}

export function decapsulate(secretKey: Uint8Array, ciphertext: Uint8Array): Bytes {
  return bytes(pqbox.kemDecapsulate(secretKey, ciphertext));
}

/** Sealed box to a KEM public key (anonymous sender: authenticate it some other way). */
export function sealTo(publicKey: Uint8Array, plaintext: Uint8Array): Bytes {
  return bytes(pqbox.seal(publicKey, plaintext));
}

/** Opens a sealed box; throws AeadError when it does not open. */
export function openSealed(secretKey: Uint8Array, sealed: Uint8Array): Bytes {
  try {
    return bytes(pqbox.open(secretKey, sealed));
  } catch {
    throw new AeadError();
  }
}

/** Argon2id costs for the room passphrase (64 MiB, 3 passes, 1 lane): pqbox's defaults. */
export const ARGON2 = { mCost: 65_536, tCost: 3, pCost: 1 } as const;

/** The passphrase as Argon2id reads it: NFKC-normalized, then UTF-8. */
export const passphraseBytes = (passphrase: string): Bytes => utf8(passphrase.normalize("NFKC"));

/**
 * Argon2id (RFC 9106, v0x13) with the room's costs, 32 bytes: pqbox's key
 * derivation from a password and a salt, so every member derives the same key
 * from the same passphrase and room. Blocking, a second or more on a phone:
 * the page runs it in a worker (crypto/kdf.ts).
 */
export function argon2id(password: Uint8Array, salt: Uint8Array): Bytes {
  return bytes(pqbox.passwordDeriveKey(password, salt, { ...ARGON2, length: 32 }));
}
