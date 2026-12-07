# Cryptography

The room engine uses PQBox-max; the existing session handshake consumes the
hybrid KEM encapsulation API because its protocol derives named session keys
and authenticates the transcript separately. Do not widen the accepted suite
policy. WebRTC transport and Nostr signatures are standard protocol exceptions.

New saved meetings and TURN credentials use llm-connect's PQBox sealed store.
External sealed text has an explicit pq3: prefix; historical unprefixed AES-GCM
records remain readable via the migration library and are rewritten on their
first successful read (or explicit save). Browser keys are not non-extractable and do not protect a full
profile copy. See SECURITY.md.

The room wire accepts only PQBox-max public-key objects and
XChaCha20-Poly1305 AEAD ciphertexts. This is separate from historical saved
settings migration. File acknowledgements are sent after the entire SHA-256
has been verified and the receiving sink has closed successfully; per-chunk
acknowledgements only advance flow control. An interrupted data channel is
replaced with a new authenticated session before resuming the file.
