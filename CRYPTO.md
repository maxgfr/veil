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
