/**
 * Pairwise end-to-end layer on top of DTLS, built on pqbox (suite pqbox-max).
 *
 * Every member has an ephemeral identity: a composite ML-DSA-87 + ECDSA P-384
 * signing key. Its peerId is a hash of the public key, so ids are
 * self-certifying. When two peers connect, each sends a Handshake hello over
 * the (already DTLS-encrypted) control channel: a fresh ML-KEM-1024 + ECDH
 * P-384 public key and a commitment to its SAS nonce, signed by its identity
 * together with both DTLS fingerprints. Each side then encapsulates a secret
 * to the other's signed KEM key. The session secret is HKDF over both shared
 * secrets, salted with the room's bindKey and bound to both KEM keys, both
 * ciphertexts and both fingerprints: only the two endpoints of that exact DTLS
 * association, inside that exact room, can compute it (each one holds the
 * secret key for the other's ciphertext), and someone replaying a ciphertext
 * only ends up with keys that fail on the first message.
 *
 * SecureChannel then encrypts every DataChannel message with pqbox's AEAD
 * (XChaCha20-Poly1305) and a strictly increasing 64-bit counter bound as
 * associated data: replays and reordering are rejected.
 */
import {
  type Bytes,
  bytes,
  concat,
  equalBytes,
  randomBytes,
  readU64,
  toHex,
  u64,
  utf8,
} from "./bytes";
import {
  AeadError,
  decapsulate,
  decrypt,
  encapsulate,
  encrypt,
  hkdf,
  KEM_PUBLIC_KEY_BYTES,
  kemKeygen,
  SIGN_PUBLIC_KEY_BYTES,
  sha256,
  sign,
  signKeygen,
  verify,
} from "./pq";

export interface Identity {
  peerId: string;
  /** The serialized pqbox signing public key. */
  idPub: Bytes;
  sign(data: Uint8Array): Promise<Bytes>;
}

export const PEER_ID_LENGTH = 20;

export async function peerIdOf(idPub: Uint8Array): Promise<string> {
  return toHex(sha256(concat(utf8("veil/id/v2"), idPub))).slice(0, PEER_ID_LENGTH);
}

export function isPeerId(s: unknown): s is string {
  return typeof s === "string" && /^[0-9a-f]{20}$/.test(s);
}

export async function createIdentity(): Promise<Identity> {
  const { publicKey, secretKey } = signKeygen();
  return {
    peerId: await peerIdOf(publicKey),
    idPub: publicKey,
    async sign(data) {
      return sign(secretKey, data);
    },
  };
}

/** True only for a valid composite signature by `idPub` (never throws). */
export async function verifyIdentity(
  idPub: Uint8Array,
  sig: Uint8Array,
  data: Uint8Array,
): Promise<boolean> {
  return verify(idPub, data, sig);
}

/** "sha-256 ab:cd:…" → "sha-256 AB:CD:…" (fingerprints are compared byte for byte). */
export function normalizeFingerprint(fp: string): string {
  const [alg = "", value = ""] = fp.trim().split(/\s+/);
  return `${alg.toLowerCase()} ${value.toUpperCase()}`;
}

export interface HandshakeHello {
  idPub: Bytes;
  kemPub: Bytes;
  /** SHA-256 commitment to the sender's SAS nonce. */
  commit: Bytes;
  /** Signature over the transcript: the room, the KEM key, the commitment and both fingerprints. */
  sig: Bytes;
}

/** Commitment to a SAS nonce, sent in the hello before either side reveals its nonce. */
export function sasCommit(nonce: Uint8Array): Promise<Bytes> {
  return Promise.resolve(sha256(concat(utf8("veil/sas-commit/v2"), nonce)));
}

export interface HandshakeParams {
  identity: Identity;
  remotePeerId: string;
  localFp: string;
  remoteFp: string;
  bindKey: Uint8Array;
}

export class HandshakeError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "HandshakeError";
  }
}

function transcript(
  bindKey: Uint8Array,
  kemPub: Uint8Array,
  commit: Uint8Array,
  ownFp: string,
  otherFp: string,
): Bytes {
  return concat(
    utf8("veil/hs/v2"),
    sha256(bindKey),
    kemPub,
    commit,
    utf8(`${normalizeFingerprint(ownFp)}|${normalizeFingerprint(otherFp)}`),
  );
}

/** One side of the key exchange, as `lo`/`hi` (smaller / larger peer id). */
export interface SessionSide {
  kemPub: Uint8Array;
  /** The ciphertext this side encapsulated (to the other side's KEM key). */
  ct: Uint8Array;
  /** Its shared secret. */
  ss: Uint8Array;
  fingerprint: string;
}

/** The session secret both ends derive; the CLI computes the same bytes. */
export function sessionSecret(bindKey: Uint8Array, lo: SessionSide, hi: SessionSide): Bytes {
  return hkdf(
    concat(lo.ss, hi.ss),
    bindKey,
    concat(
      utf8("veil/session/v2"),
      sha256(concat(lo.kemPub, hi.kemPub, lo.ct, hi.ct)),
      utf8(`${normalizeFingerprint(lo.fingerprint)}|${normalizeFingerprint(hi.fingerprint)}`),
    ),
  );
}

/** A per-channel, per-direction key: `from` sends, `to` receives. */
export function channelKey(secret: Uint8Array, label: string, from: string, to: string): Bytes {
  return hkdf(secret, utf8("veil/v2"), `chan/${label}/${from}>${to}`);
}

/**
 * The key exchange, in three steps: `start` makes our hello; `accept` checks
 * the peer's hello and returns the ciphertext to send back; `finish` takes the
 * peer's ciphertext and returns the session.
 */
export class Handshake {
  private remote: { hello: HandshakeHello; ct: Bytes; ss: Bytes } | null = null;

  private constructor(
    private readonly p: HandshakeParams,
    private readonly kemSecret: Bytes,
    private readonly sasNonce: Bytes,
    readonly hello: HandshakeHello,
  ) {}

  static async start(p: HandshakeParams): Promise<Handshake> {
    const kem = kemKeygen();
    const sasNonce = randomBytes(32);
    const commit = await sasCommit(sasNonce);
    const sig = await p.identity.sign(
      transcript(p.bindKey, kem.publicKey, commit, p.localFp, p.remoteFp),
    );
    return new Handshake(p, kem.secretKey, sasNonce, {
      idPub: p.identity.idPub,
      kemPub: kem.publicKey,
      commit,
      sig,
    });
  }

  /** Verifies the peer's hello; returns the KEM ciphertext to send it. */
  async accept(remote: HandshakeHello): Promise<Bytes> {
    if (this.remote) throw new HandshakeError("hello repeated");
    const { remotePeerId, localFp, remoteFp, bindKey } = this.p;
    if (remote.idPub.length !== SIGN_PUBLIC_KEY_BYTES) throw new HandshakeError("bad identity");
    if (remote.kemPub.length !== KEM_PUBLIC_KEY_BYTES) throw new HandshakeError("bad key");
    if (remote.commit.length !== 32) throw new HandshakeError("bad commit");
    if ((await peerIdOf(remote.idPub)) !== remotePeerId)
      throw new HandshakeError("identity mismatch");
    const t = transcript(bindKey, remote.kemPub, remote.commit, remoteFp, localFp);
    if (!(await verifyIdentity(remote.idPub, remote.sig, t)))
      throw new HandshakeError("bad signature");
    let enc: { ciphertext: Bytes; sharedSecret: Bytes };
    try {
      enc = encapsulate(remote.kemPub);
    } catch {
      throw new HandshakeError("bad key");
    }
    this.remote = { hello: remote, ct: enc.ciphertext, ss: enc.sharedSecret };
    return enc.ciphertext;
  }

  /** Takes the peer's KEM ciphertext (sent after its hello) and opens the session. */
  async finish(remoteCt: Uint8Array): Promise<PeerSession> {
    const r = this.remote;
    if (!r) throw new HandshakeError("ciphertext before hello");
    const { identity, remotePeerId, localFp, remoteFp, bindKey } = this.p;
    let ssIn: Bytes;
    try {
      ssIn = decapsulate(this.kemSecret, remoteCt);
    } catch {
      throw new HandshakeError("bad ciphertext");
    }
    // Ours is the ciphertext we sent (to their key); theirs is the one they sent (to ours).
    const mine: SessionSide = {
      kemPub: this.hello.kemPub,
      ct: r.ct,
      ss: r.ss,
      fingerprint: localFp,
    };
    const theirs: SessionSide = {
      kemPub: r.hello.kemPub,
      ct: bytes(remoteCt),
      ss: ssIn,
      fingerprint: remoteFp,
    };
    const meLow = identity.peerId < remotePeerId;
    const secret = meLow
      ? sessionSecret(bindKey, mine, theirs)
      : sessionSecret(bindKey, theirs, mine);
    return new PeerSession(secret, identity, remotePeerId, r.hello.idPub, localFp, remoteFp, {
      nonce: this.sasNonce,
      remoteCommit: r.hello.commit,
    });
  }
}

export class PeerSession {
  private resolveNonce!: (nonce: Bytes) => void;
  /** The peer's SAS nonce, once revealed and checked against its commitment. */
  readonly remoteSasNonce = new Promise<Bytes>((resolve) => {
    this.resolveNonce = resolve;
  });

  constructor(
    private readonly secret: Bytes,
    readonly identity: Identity,
    readonly remotePeerId: string,
    readonly remoteIdPub: Bytes,
    readonly localFp: string,
    readonly remoteFp: string,
    /** Our SAS nonce, revealed once the session is up (so after the peer committed to theirs), and the peer's commitment. */
    readonly sas: { nonce: Bytes; remoteCommit: Bytes },
  ) {}

  /** Checks a revealed nonce against the peer's commitment; false means it does not match. */
  async reveal(nonce: Uint8Array): Promise<boolean> {
    if (nonce.length !== 32 || !equalBytes(await sasCommit(nonce), this.sas.remoteCommit))
      return false;
    this.resolveNonce(bytes(nonce));
    return true;
  }

  /** One SecureChannel per DataChannel label, with its own keys and counters. */
  async channel(label: string): Promise<SecureChannel> {
    const me = this.identity.peerId;
    const them = this.remotePeerId;
    return new SecureChannel(
      channelKey(this.secret, label, me, them),
      channelKey(this.secret, label, them, me),
    );
  }
}

/** Counter AEAD channel: msg = counter(8) || pqbox AEAD(plaintext, aad = counter). */
export class SecureChannel {
  private sendCounter = 0;
  private recvCounter = -1;

  constructor(
    private readonly sendKey: Bytes,
    private readonly recvKey: Bytes,
  ) {}

  async encrypt(plaintext: Uint8Array): Promise<Bytes> {
    const ctr = u64(this.sendCounter++);
    return concat(ctr, encrypt(this.sendKey, plaintext, ctr));
  }

  async decrypt(msg: Uint8Array): Promise<Bytes> {
    if (msg.length < 8) throw new AeadError();
    const ctr = msg.subarray(0, 8);
    const n = readU64(ctr);
    if (n <= this.recvCounter) throw new AeadError();
    const pt = decrypt(this.recvKey, msg.subarray(8), ctr);
    this.recvCounter = n;
    return pt;
  }
}
