# zr9k E2E encryption — v1 slice implemented, feature-flagged

Status: 17 Dec 2026 — opt-in slice in public/e2e.js (per-device ECDH
X25519/P-256, AES-256-GCM envelope, HKDF wrap), server device-key store +
ciphertext relay gated by E2E_ENABLED=1 and per-device localStorage
zr9k-e2e=1. NOT deployed/enabled in prod. Media E2E, ratchet, recovery
backup, key-change UI still pending. Plaintext flow unchanged when off. Current state: TLS in transit, server
disk can read messages/media. Calls are WebRTC DTLS-SRTP encrypted.
Do not claim E2E anywhere until this ships and is verified.

## Threat model
Protect message/media content from: server compromise, disk/backup leak,
hosting provider, curious operator. NOT protected: metadata (who/when/size),
endpoint compromise, screenshots, push preview text (must become generic
"New message"), link previews (server fetch leaks URL — disable or move
client-side under E2E).

## Design v1 (pragmatic, 3 users, multi-device)
- Per-device keypair: X25519 identity + signed prekey, generated in browser
  via WebCrypto, private key in IndexedDB (non-extractable where supported).
- Server stores only: public keys per (user, device), ciphertext blobs.
- Send: fresh AES-256-GCM content key per message; encrypt content key
  separately for each recipient device AND sender's other devices
  (ECDH X25519 + HKDF). Media: encrypt file client-side, upload ciphertext,
  key+nonce inside the E2E message envelope.
- This is NOT Signal double-ratchet: no forward secrecy per message,
  no post-compromise security. Say so plainly. Ratchet is v2 if circles grow.
- Key change: new device = new key; peers see "security code changed"
  warning with fingerprint (hash of identity keys) to verify out-of-band.
- Recovery: lose device + no other device = lose history. Optional
  passphrase-encrypted key backup (Argon2id/scrypt + AES-GCM blob on server)
  as explicit opt-in with weak-passphrase warning.
- History/search/pin/reply quotes operate on decrypted client cache;
  server history endpoint returns ciphertext envelopes only.
- Push payload: generic text only, no preview.
- Migration: flag day per conversation; old plaintext history stays
  readable, marked pre-E2E, or is deleted by choice. No silent mixing.

## Interview-defensible points
Envelope encryption, per-device keys, why metadata still leaks, why
no-ratchet v1 trade-off, key-change UX, recovery trade-off.
