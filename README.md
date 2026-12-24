# Veil

Private rooms between browsers: chat, files of any size and audio/video calls,
peer-to-peer and end-to-end encrypted. No account, no backend, nothing stored.

[![Demo: a friend joins from a link, shares his screen, chats and sends a file](docs/demo.webp)](https://veil.maxgfr.fr/)

**→ [veil.maxgfr.fr](https://veil.maxgfr.fr/)** · installable as an app on phone and desktop.
Terminal users get the same protocol with the [`veil` CLI](#cli).

## How it works

1. **New room** creates a random 256-bit key. The link is `veil.maxgfr.fr/#<key>`: the
   part after `#` is never sent with a request, so neither GitHub Pages nor any
   relay ever sees it (your browser history does keep it, see
   [SECURITY.md](SECURITY.md#known-limits)).
2. Share the link (copy, QR code, or the system share sheet). An optional
   passphrase is mixed into the key, so the link and the passphrase can travel
   on two different channels.
3. People who open the link find each other through public **Nostr relays** and
   **WebTorrent trackers** in parallel, or with **manual codes** (QR or
   copy-paste, no network at all). Those services only see sealed envelopes under
   a topic that changes every day.
4. As soon as one direct connection exists, everything else (new members,
   renegotiation for video) goes through the encrypted peer-to-peer mesh.

|        |                                                                                                                                                                                                                                                                                                                       |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat   | Plain text, delivery receipts, typing indicator. Messages live in memory only.                                                                                                                                                                                                                                        |
| Files  | No size limit. Streamed from disk to disk in 63 KiB chunks, SHA-256 per chunk and per file, resumes after a disconnection. **Send files** opens a files room (`…/#files/<key>`): no camera or microphone, just a drop zone and every transfer with its progress. Call rooms have the same Files view in a side panel. |
| Calls  | Camera, microphone, screen sharing; pick the devices and test the microphone in Settings. Media frames are end-to-end encrypted (Encoded Transforms) when the browser supports it, shown by the **E2EE media** badge.                                                                                                 |
| Rooms  | No participant cap: a partial mesh (about 6 links each) relays data; video goes to the most recent speakers when a device's uplink runs out.                                                                                                                                                                          |
| Verify | Compare 4 emojis with someone to rule out any interception, even by someone holding the link.                                                                                                                                                                                                                         |

### Cryptography

Veil's own encryption layer, in the browser and in the CLI, comes from
[pqbox](https://github.com/maxgfr/pqbox) and its default `pqbox-max` suite, a
hybrid of post-quantum and classical algorithms (both must be broken to break it):

- key exchange and sealed keys: ML-KEM-1024 combined with ECDH P-384;
- signatures (member identities, signaling, group messages): ML-DSA-87 combined with ECDSA P-384;
- encryption: XChaCha20-Poly1305; key derivation: HKDF-SHA-256; verification emojis: HMAC-SHA-256;
- room passphrase: Argon2id (64 MiB, 3 passes).

Underneath, WebRTC's DTLS and the relays' TLS are classical, and Nostr requires its own
secp256k1 signatures on the (already sealed) signaling messages. The cryptography, what
stays classical and the limits are described in [SECURITY.md](SECURITY.md).

### Connectivity

Direct connections need [STUN](https://en.wikipedia.org/wiki/STUN) (public
servers are used by default, editable in Settings). Some networks, like strict
corporate NATs and some mobile carriers, block direct connections: Veil tells you so and
you can add your own TURN server in Settings. Veil runs no TURN server.

## CLI

`veil` sends and receives files, or chats, in the same rooms as the web app.

```sh
brew install maxgfr/tap/veil

veil send report.pdf photos.zip       # opens a files room, prints its link and a QR code
veil receive 'https://veil.maxgfr.fr/#…' --out ~/Downloads
veil chat 'https://veil.maxgfr.fr/#…'
veil new [--files]                    # just print a fresh room link
```

`veil send` shares a files-room link, so people opening it in a browser land on the
Files view, without any camera or microphone prompt. Files go straight to whoever accepts them, verified by SHA-256, with the same
post-quantum encryption as the browser. Useful options: `--passphrase` (or
`VEIL_PASSPHRASE`), `--yes` to accept without asking, `--once` to exit after one
transfer, `--relay`/`--tracker`/`--stun`/`--turn` to choose the network. Prebuilt
binaries for macOS and Linux are on the
[releases page](https://github.com/maxgfr/veil/releases). Links made at the web app's
old address, `maxgfr.github.io/veil/`, open the same rooms.

## Development

Requirements: [Bun](https://bun.sh) 1.4+, and Rust (stable) for the CLI.

```sh
bun install
bun run dev          # http://localhost:5173, with a local relay and tracker
bun run test         # unit tests
bun run test:e2e     # Playwright: Chromium, WebKit, phones, CLI interop
bun run typecheck && bun run lint && bun run build && bun run check-size

cargo test --manifest-path cli/Cargo.toml
cargo build --release --manifest-path cli/Cargo.toml
```

The dev server and the end-to-end tests use a local Nostr relay and WebTorrent
tracker (`test/`), so they never touch the public network.

```
src/crypto     room keys, pqbox adapter, pairwise sessions, sender keys, SAS
src/signal     sealed envelopes, Nostr, WebTorrent, manual codes
src/mesh       peer connections, gossip, roster, key rotation
src/features   chat, files, media (+ src/workers/e2ee-worker.ts)
src/ui         Preact screens and components
cli/           the Rust CLI (same protocol)
```

The initial JavaScript is about 26 KB gzip; the room engine and the media worker
(each about 300 KB gzip, most of it pqbox's WebAssembly) and the QR scanner load
on demand. The page ships a strict Content Security
Policy with Trusted Types, and has no third-party scripts, fonts or analytics.

## License

[MIT](LICENSE)
