# Security

Veil is designed so that nothing beyond your browser (or the `veil` CLI) and
the static files needs to be trusted with your content. This page lists what
each party can and cannot learn, and the known limits.

Report a vulnerability privately through
[GitHub security advisories](https://github.com/maxgfr/veil/security/advisories/new).

## Cryptography

Every cryptographic operation of Veil's own layer, in the web app and in the
CLI, goes through [pqbox](https://github.com/maxgfr/pqbox) 1.x (a Rust core,
compiled to WebAssembly for the browser) and its default suite `pqbox-max`.
Its hybrids stay secure as long as either half holds:

| Purpose                      | Algorithm                                                      |
| ---------------------------- | -------------------------------------------------------------- |
| Key exchange, sealed boxes   | ML-KEM-1024 (FIPS 203) + ECDH P-384, combined with SHA3-256    |
| Signatures                   | Composite ML-DSA-87 (FIPS 204) + ECDSA P-384: both must verify |
| Encryption                   | XChaCha20-Poly1305 (192-bit random nonces)                     |
| Key derivation, MAC, hashing | HKDF-SHA-256, HMAC-SHA-256, SHA-256                            |
| Room passphrase              | Argon2id (RFC 9106, v0x13), 64 MiB, 3 passes, 1 lane           |

What stays classical, because the protocol underneath imposes it or pqbox
cannot do it:

- **DTLS** (WebRTC) and **DTLS-SRTP** for media, and **TLS** to relays and
  trackers. Veil's own post-quantum layer runs on top of DTLS for everything
  but media frames in browsers without Encoded Transforms.
- **Nostr event signatures** (BIP-340 Schnorr over secp256k1, SHA-256 event
  ids, NIP-01). The Nostr keys are throwaway; the content they sign is an
  envelope already sealed and signed with pqbox.
- **Stored meetings and TURN password**: llm-connect's `sealedStore`, PQBox XChaCha20-Poly1305
  under a random key in IndexedDB (see Browser hardening). It protects an
  isolated ciphertext, not a full browser-profile copy or same-origin script.
- **Whole-file SHA-256** in the browser (`@noble/hashes`, incremental): an
  integrity checksum inside the encrypted channel, comparable with
  `sha256sum`. Per-chunk hashes come from pqbox.

## Keys

- **Room key**: 256 random bits in the link's `#fragment`. Fragments are never
  sent in HTTP requests, so GitHub Pages does not receive it.
- **Passphrase** (optional): normalized to NFKC, stretched with Argon2id
  (salt: `"veil/v2/passphrase"` || room key; in a dedicated worker in the
  browser, so the page stays responsive) and mixed into the room key with
  HKDF. A link without the passphrase is useless.
- From these, HKDF-SHA-256 derives:
  - a **topic** that changes every UTC day (used to find each other),
  - **sigKey**, an XChaCha20-Poly1305 key sealing signaling envelopes,
  - a **bind key** that ties every pairwise session to the room,
  - a **SAS salt** for the verification emojis.
- Every member has an **ephemeral identity** for the session: an ML-DSA-87 +
  ECDSA P-384 signing key. Its peer id is a hash of the public key, so ids
  cannot be claimed by someone else.
- Every member also has a **static KEM key** for the session (ML-KEM-1024 +
  ECDH P-384), announced in its signed presence, to which the others seal
  their sender keys and mesh-routed offers.

## Layers

1. **Signaling envelopes** (offers, answers, hellos) are compressed, then sealed with
   sigKey; the AAD binds the topic and the sender. The recipient is inside the
   ciphertext, and every envelope is signed by its sender's identity. Envelopes
   older than 120 s, from the future, or replayed are rejected. Because the SDP
   (with its DTLS fingerprint) is authenticated, a relay or tracker cannot
   substitute itself in the connection.
2. **DTLS** (WebRTC) encrypts every connection.
3. **Pairwise layer on top of DTLS**: on the first DataChannel, both sides
   send a fresh ML-KEM-1024 + P-384 public key and a commitment to their SAS
   nonce, signed by their identity over a transcript that includes the room's
   bind key and both DTLS fingerprints. Each side then encapsulates a secret to
   the other's signed key; HKDF over both secrets, salted with the bind key and
   bound to both keys, both ciphertexts and both fingerprints, derives
   per-channel, per-direction XChaCha20-Poly1305 keys. Only the holders of both
   KEM secret keys can compute them, so a recorded session stays sealed even
   against a future quantum computer. Each message carries a strictly
   increasing counter, bound as associated data: replays and reordering are
   rejected, and a message that fails to decrypt closes the connection. A
   changed DTLS fingerprint during renegotiation also closes it.
4. **Group messages (sender keys)**: each member encrypts its chat, receipts and
   file announcements once with its own random key, and signs every frame with
   its identity. Frames are flooded through a partial mesh; relaying members can
   neither read nor forge them. Sender keys are distributed in pqbox sealed
   boxes (ML-KEM-1024 + P-384) to each member's static KEM key; the sealed text
   names the author, the recipient and the key id. Keys are **rotated whenever
   a member leaves**, every 10 minutes and every 10,000 messages. A member who
   left never receives the next key.
5. **Media**: when the browser supports Encoded Transforms
   (`RTCRtpScriptTransform`, or `createEncodedStreams` in older Chromium), every
   audio and video frame is encrypted with XChaCha20-Poly1305 under a key
   derived from the sender key (only the first few codec header bytes stay in
   the clear, authenticated, so packetization works). A frame that cannot be
   authenticated is dropped. The **E2EE media** badge only shows when all
   current media peers support it. Without support, media is protected by
   DTLS-SRTP only, as in any WebRTC call: classical cryptography.
6. **Files** travel over a direct link only, chunk by chunk, inside the pairwise
   layer, with a SHA-256 per chunk and for the whole file.

Post-quantum keys and signatures are kilobytes (a signature is 4.7 KB): roster
snapshots and sender-key distributions are split so every DataChannel message
stays under 64 KiB, and a manual code, about 15 KB, is shown as a loop of QR
codes since it does not fit in one.

## Who sees what

| Party                                     | Sees                                                                  | Does not see                                                               |
| ----------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| GitHub Pages                              | That someone loaded the app (IP, user agent)                          | The room key, anything about rooms                                         |
| Nostr relays / WebTorrent trackers        | Your IP, timing and size of sealed envelopes, a daily topic (a hash)  | Content, SDP, who talks to whom (the recipient is encrypted), the room key |
| STUN servers                              | Your public IP address                                                | Anything else                                                              |
| A TURN server (if you add one)            | Your IP, the other side's IP, traffic volume                          | Content (DTLS + Veil layer)                                                |
| Your network / ISP                        | That you use WebRTC with certain IPs                                  | Content                                                                    |
| A member of the room                      | Your nickname, your IP (direct connection), what you send to the room | Messages after they left (keys rotate)                                     |
| Someone holding the link (and passphrase) | They can join, which members see in the roster                        | Past messages (nothing is stored)                                          |

## Verification (SAS)

A link holder could try to sit between two members by answering both of their
offers. The 4 emojis are computed from both identities and both DTLS
fingerprints: if you compare them over another channel (voice, in person) and
they match, there is no one in the middle. "They don't match" disconnects that
member.

24 bits are only enough if nobody can choose what goes into them. Someone in
the middle picks their own keys, and could otherwise do so after seeing both
members' keys, then search for two identities whose emojis collide (about 2¹²
tries per side, a few milliseconds). So each side also draws a random 32-byte
nonce and commits to it in its signed handshake hello
(`SHA-256("veil/sas-commit/v2" || nonce)`), then reveals the nonce over the
encrypted channel only once it holds the other side's commitment. A nonce that
does not open its commitment drops the connection. The emojis are an HMAC,
keyed by the room's SAS salt, over both identities, both fingerprints and both
nonces: whoever sits in the middle has to commit before learning the nonce
that decides the result, so each attempt has a 1 in 2²⁴ chance, and a failed
attempt shows up as emojis that don't match.

## Browser hardening

- Strict CSP in a `<meta>` tag: `default-src 'none'`, scripts and styles from
  `'self'` only, `connect-src 'self' wss:`, `require-trusted-types-for 'script'`.
  Its one relaxation is `'wasm-unsafe-eval'`, for strong noise reduction
  (RNNoise, compiled from WebAssembly served by Veil itself). It allows
  compiling WebAssembly, never evaluating JavaScript. The option is off by
  default, its files are fetched only when it is turned on, and the audio is
  processed on the device before it is encrypted and sent.
- Chat translation uses only the browser's built-in APIs, Chrome's Translator
  and LanguageDetector. The browser runs them on the device; Veil downloads no
  model, and no message is sent anywhere.
- No inline script or style, no third-party script, font, CDN or analytics.
  The build fails if the page has an inline script or an external URL.
- `no-referrer`, and the app refuses to run inside a frame (clickjacking),
  since `frame-ancestors` cannot be set from a meta tag.
- Remote text is only ever rendered as text, never as HTML. Every message
  received is validated against a typed schema; unknown messages are ignored.
- Nothing of a conversation is persisted: `localStorage` only holds preferences
  (nickname, transports, relays, STUN/TURN) and the meetings you schedule. A
  scheduled meeting is stored with its link, so this device keeps its room key:
  the same trust as the browser holding the open room, and it never leaves the
  device (the `.ics` file is built in the page). The app has had its own origin,
  `veil.maxgfr.fr`, since it left `maxgfr.github.io`, whose sites all share one
  storage; there as here, the meetings and the TURN password are
  stored sealed by llm-connect's `sealedStore` (PQBox under a
  random key kept in IndexedDB, `veil-sealed`), never in clear.
  Messages live in memory;
  received files go to the location you choose, or to the origin's private
  storage until you save them (cleared when you next join a room, except the
  files of another tab that is still open).
- Dependencies are pinned with a lockfile; GitHub Actions are pinned by commit.

## Known limits

- **Metadata**: relays and trackers see your IP and when you are online. Use a
  VPN or Tor-friendly relays if that matters. Members you connect to directly
  see your IP (that is how peer-to-peer works); a TURN server hides it from
  them, not from the TURN operator.
- **Membership is the link**: anyone holding the link (and passphrase) can join.
  Treat it like a key.
- **Ephemeral identities**: there are no long-term identities, so verification
  holds for the session only.
- **Unaudited post-quantum code**: pqbox and the RustCrypto ML-KEM and ML-DSA
  crates it builds on have not been independently audited. The hybrids keep a
  classical P-384 half for that reason.
- **Secrets in the JavaScript heap**: identity, KEM and session keys live in
  WebAssembly and JavaScript memory for the session, where they cannot be wiped
  reliably.
- **Scheduled meetings keep the key**: a scheduled meeting's link, and so its
  room key, stays on this device until you delete the meeting or 12 hours
  after it ends. It is sealed, so a copy of the storage alone yields nothing,
  but anything that can run code in this origin (malware, a shared account)
  can have the browser unseal it and join that room. The same holds for a TURN
  password. What you kept at the old address, `maxgfr.github.io/veil/`, stays
  there until you clear it, and any other `maxgfr.github.io` site you visit can
  do the same with it.
- **No forward secrecy while you stay in the room**: every sender key is sealed
  to a member's KEM key, which lasts as long as their session, and frames pass
  through other members. Someone who recorded those frames and later takes the
  memory of a device still in the room can open everything sent to it since it
  joined. Rotation cuts off departed members; it does not protect the past.
  Leaving the room drops those keys.
- **The link stays in the address bar**: while a room is open, and in the browser
  history afterwards. The part after `#` is not sent to any website, but a
  browser that syncs its history copies it to the sync service, and an extension
  allowed to read tabs sees it. A passphrase is never in the link; use one, or a
  private window, when that matters.
- **Large calls**: without an SFU, video is limited by each device's uplink;
  Veil degrades to audio for the least recent speakers rather than refusing.
- **Browser trust**: the app is only as safe as the files GitHub Pages serves.
  The service worker pins the version you installed until you accept an update,
  and the code is public for review.
