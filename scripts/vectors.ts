/**
 * Cross-implementation test vectors: the Rust CLI's tests (cli/src/crypto.rs)
 * check that it derives the same room secrets, opens the same envelopes,
 * sealed sender keys and channel messages, verifies the same signed gossip
 * frames and computes the same session keys and SAS as the web app.
 * Regenerate with `bun scripts/vectors.ts` (the pqbox objects are random, so
 * every run writes different bytes for them).
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { concat, fromHex, toHex, u32, u64, utf8 } from "../src/crypto/bytes";
import { encapsulate, encrypt, generateKey, kemKeygen, sealTo } from "../src/crypto/pq";
import { computeSas } from "../src/crypto/sas";
import { deriveRoom } from "../src/crypto/secrets";
import { channelKey, createIdentity, sasCommit, sessionSecret } from "../src/crypto/session";
import { Gossip } from "../src/mesh/gossip";
import { sealEnvelope } from "../src/signal/envelope";

const key = fromHex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
const day = 20_000;
const plain = await deriveRoom(key, undefined, day);
const pass = await deriveRoom(key, "correct horse", day);
const secrets = (d: typeof plain) => ({
  topic: d.topic,
  sasSalt: d.sasSalt,
  bindKey: d.bindKey,
  sigKey: d.sigKey,
});
const ts = day * 86_400_000 + 1234;
const signer = await createIdentity();
const from = signer.peerId;
const sdp = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:BB:CC\r\n";
const env = await sealEnvelope(
  plain.sigKey,
  plain.topic,
  signer,
  { kind: "offer", to: "fedcba9876543210fedc", sdp, session: "sess" },
  ts,
);

// SAS between two real identities.
const [ida, idb] = await Promise.all([createIdentity(), createIdentity()]);
const sasSalt = fromHex("aa".repeat(32));
const a = {
  peerId: ida.peerId,
  idPub: ida.idPub,
  fingerprint: "sha-256 AB:CD",
  nonce: fromHex("03".repeat(32)),
};
const b = {
  peerId: idb.peerId,
  idPub: idb.idPub,
  fingerprint: "sha-256 EF:01",
  nonce: fromHex("04".repeat(32)),
};
const sas = await computeSas(sasSalt, a, b);
const commit = await sasCommit(a.nonce);

// Session secret: lo encapsulates to hi's KEM key and hi to lo's.
const bindKey = fromHex("bb".repeat(32));
const [kemLo, kemHi] = [kemKeygen(), kemKeygen()];
const encLo = encapsulate(kemHi.publicKey);
const encHi = encapsulate(kemLo.publicKey);
const lo = {
  peerId: "aaaaaaaaaaaaaaaaaaaa",
  kemPub: kemLo.publicKey,
  ct: encLo.ciphertext,
  ss: encLo.sharedSecret,
  fingerprint: "sha-256 aa:01",
};
const hi = {
  peerId: "bbbbbbbbbbbbbbbbbbbb",
  kemPub: kemHi.publicKey,
  ct: encHi.ciphertext,
  ss: encHi.sharedSecret,
  fingerprint: "SHA-256 bb:02",
};
const secret = sessionSecret(bindKey, lo, hi);

// A sender key sealed by `author` for `recipient`.
const recipientKem = kemKeygen();
const author = "1111111111111111111a";
const recipient = "2222222222222222222b";
const keyId = 0x01020304;
const raw = generateKey();
const sealed = sealTo(
  recipientKem.publicKey,
  concat(utf8(`veil/skwrap/v2|${author}|${recipient}|`), u32(keyId), raw),
);

// A signed gossip frame.
const gossip = new Gossip({
  identity: signer,
  send() {},
  neighbors: () => [],
  deliver() {},
  now: () => ts,
});
const frame = await gossip.publish("data", utf8("frame body"), { only: [] });

// A secure-channel message.
const chanKey = generateKey();
const counter = 5;
const message = concat(u64(counter), encrypt(chanKey, utf8("hello cli"), u64(counter)));

const vectors = {
  key: toHex(key),
  day,
  passphrase: "correct horse",
  plain: secrets(plain),
  withPassphrase: secrets(pass),
  envelope: { wire: env.wire, ts, from, sdp, to: "fedcba9876543210fedc", session: "sess" },
  sas: { salt: sasSalt, a, b, names: sas.names, commitA: commit },
  session: {
    bindKey,
    lo,
    hi,
    secret,
    chan: { label: "ctrl", key: channelKey(secret, "ctrl", lo.peerId, hi.peerId) },
  },
  skwrap: { author, recipient, keyId, kemSecretKey: recipientKem.secretKey, sealed, raw },
  gossip: { frame },
  channel: { key: chanKey, counter, message, plaintext: utf8("hello cli") },
};
const out = resolve(import.meta.dir, "../cli/tests/vectors.json");
writeFileSync(
  out,
  `${JSON.stringify(vectors, (_k, v) => (v instanceof Uint8Array ? toHex(v) : v), 2)}\n`,
);
console.log(`wrote ${out}`);
