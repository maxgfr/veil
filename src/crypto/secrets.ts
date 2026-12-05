/**
 * Everything a room derives from its key, with HKDF-SHA-256 (pqbox),
 * optionally mixed with a passphrase stretched by Argon2id:
 *
 *   master  = key                                         (no passphrase)
 *           = HKDF(key || Argon2id(pass, "veil/v2/passphrase" || key), "master")
 *   topic_d = HKDF(master, "topic/<utc day>")   public rendezvous id, rotates daily
 *   sigKey  = HKDF(master, "sig")               AEAD key for signaling envelopes
 *   sasSalt = HKDF(master, "sas")               HMAC key for the emoji verification
 *   bindKey = HKDF(master, "bind")              binds pairwise sessions to the room
 *
 * The CLI (cli/src/crypto.rs) derives the same bytes.
 */
import { type Bytes, bytes, concat, toHex, utf8 } from "./bytes";
import { stretchPassphrase } from "./kdf";
import { hkdf } from "./pq";
import { ROOM_KEY_BYTES } from "./room";

const SALT = utf8("veil/v2");

export interface RoomSecrets {
  sigKey: Bytes;
  sasSalt: Bytes;
  bindKey: Bytes;
  /** Rendezvous topic for a UTC day (cached). */
  topic(day: number): Promise<Bytes>;
}

async function masterSecret(key: Uint8Array, passphrase?: string): Promise<Bytes> {
  if (key.length !== ROOM_KEY_BYTES) throw new Error("room key must be 32 bytes");
  if (!passphrase) return bytes(key);
  const stretched = await stretchPassphrase(passphrase, concat(utf8("veil/v2/passphrase"), key));
  return hkdf(concat(key, stretched), SALT, "master");
}

export async function deriveRoomSecrets(
  key: Uint8Array,
  passphrase?: string,
): Promise<RoomSecrets> {
  const master = await masterSecret(key, passphrase);
  const topics = new Map<number, Bytes>();
  return {
    sigKey: hkdf(master, SALT, "sig"),
    sasSalt: hkdf(master, SALT, "sas"),
    bindKey: hkdf(master, SALT, "bind"),
    async topic(day) {
      let t = topics.get(day);
      if (!t) {
        t = hkdf(master, SALT, `topic/${day}`);
        topics.set(day, t);
      }
      return t;
    },
  };
}

export interface DerivedRoom {
  topic: Bytes;
  topicHex: string;
  sigKey: Bytes;
  sasSalt: Bytes;
  bindKey: Bytes;
}

export async function deriveRoom(
  key: Uint8Array,
  passphrase: string | undefined,
  day: number,
): Promise<DerivedRoom> {
  const s = await deriveRoomSecrets(key, passphrase);
  const topic = await s.topic(day);
  return {
    topic,
    topicHex: toHex(topic),
    sigKey: s.sigKey,
    sasSalt: s.sasSalt,
    bindKey: s.bindKey,
  };
}
