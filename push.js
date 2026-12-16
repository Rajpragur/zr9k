'use strict';
/* Web Push, zero dependencies.
   VAPID (RFC 8292): ES256 JWT signed with node:crypto (JOSE raw r||s).
   Payload encryption (RFC 8291 + RFC 8188 aes128gcm): ECDH P-256,
   HKDF-SHA256, AES-128-GCM — all node:crypto.
   Keys are base64url: public = 65-byte uncompressed point, private = 32-byte scalar.
   Generate a pair: node scripts/gen-vapid.js */
const crypto = require('crypto');

const b64url = buf => Buffer.from(buf).toString('base64url');
const fromB64url = s => Buffer.from(String(s || ''), 'base64url');

function generateVapidKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: b64url(ecdh.getPublicKey(null, 'uncompressed')),
    privateKey: b64url(ecdh.getPrivateKey()),
  };
}

function vapidPrivateKeyObject(publicKeyB64, privateKeyB64) {
  const pub = fromB64url(publicKeyB64);
  if (pub.length !== 65 || pub[0] !== 0x04) throw new Error('VAPID public key must be 65-byte uncompressed point');
  return crypto.createPrivateKey({
    key: {
      kty: 'EC', crv: 'P-256',
      x: b64url(pub.subarray(1, 33)),
      y: b64url(pub.subarray(33, 65)),
      d: privateKeyB64,
    },
    format: 'jwk',
  });
}

function vapidJwt(endpoint, subject, publicKeyB64, privateKeyB64) {
  const aud = new URL(endpoint).origin;
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64url(JSON.stringify({
    aud,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject || 'mailto:rajpragur@gmail.com',
  }));
  const signingInput = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput), {
    key: vapidPrivateKeyObject(publicKeyB64, privateKeyB64),
    dsaEncoding: 'ieee-p1363', // JOSE raw r||s, not DER
  });
  return `${signingInput}.${b64url(sig)}`;
}

function hkdfExtract(salt, ikm) {
  return crypto.createHmac('sha256', salt).update(ikm).digest();
}
function hkdfExpand(prk, info, length) {
  const out = [];
  let t = Buffer.alloc(0), counter = 1, total = 0;
  while (total < length) {
    t = crypto.createHmac('sha256', prk)
      .update(Buffer.concat([t, info, Buffer.from([counter++])])).digest();
    out.push(t); total += t.length;
  }
  return Buffer.concat(out).subarray(0, length);
}

/* RFC 8291 encryption. subscription.keys: { p256dh, auth } base64url.
   opts.salt / opts.ephemeral for deterministic tests (RFC test vector). */
function encryptPayload(subscription, payload, opts = {}) {
  const uaPublic = fromB64url(subscription.keys?.p256dh);
  const authSecret = fromB64url(subscription.keys?.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error('bad p256dh');
  if (authSecret.length < 16) throw new Error('bad auth secret');

  const ecdh = crypto.createECDH('prime256v1');
  if (opts.ephemeralPrivateKey) ecdh.setPrivateKey(opts.ephemeralPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(null, 'uncompressed');
  const ecdhSecret = ecdh.computeSecret(uaPublic);

  const prkKey = hkdfExtract(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic,
  ]);
  const ikm = hkdfExpand(prkKey, keyInfo, 32);

  const salt = opts.salt || crypto.randomBytes(16);
  const prk = hkdfExtract(salt, ikm);
  const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);

  // Single record: payload + 0x02 last-record delimiter (no extra padding).
  const plaintext = Buffer.concat([Buffer.from(payload), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096, 0);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ciphertext]);
}

/* Send one push. Resolves { status } — 404/410 means subscription is gone
   (caller prunes). Throws only on local/config errors, not HTTP status. */
async function sendPush(subscription, payload, vapid, opts = {}) {
  const body = encryptPayload(subscription, payload);
  const jwt = vapidJwt(subscription.endpoint, vapid.subject, vapid.publicKey, vapid.privateKey);
  const res = await fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(opts.ttl ?? 86400),
      Urgency: opts.urgency || 'high',
      ...(opts.topic ? { Topic: opts.topic } : {}),
    },
    body,
    signal: AbortSignal.timeout(opts.timeoutMs || 10000),
  });
  try { await res.text(); } catch {}
  return { status: res.status };
}

module.exports = { generateVapidKeys, vapidJwt, encryptPayload, sendPush, b64url, fromB64url };
