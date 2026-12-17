'use strict';
/* Web Push, zero dependencies.
   VAPID (RFC 8292): ES256 JWT signed with node:crypto (JOSE raw r||s).
   Payload encryption (RFC 8291 + RFC 8188 aes128gcm): ECDH P-256,
   HKDF-SHA256, AES-128-GCM — all node:crypto.
   Keys are base64url: public = 65-byte uncompressed point, private = 32-byte scalar.
   Generate a pair: node scripts/gen-vapid.js

   Apple (web.push.apple.com) quirks handled here:
   - Topic: Apple returns 400 BadWebPushTopic for short / non-canonical
     base64url topics (e.g. "msg-manya", length 9 == 1 mod 4, is not a
     valid base64url length; other short topics are also refused in the
     wild). Always send a 32-char base64url SHA-256 hash of the topic:
     canonical for Apple. Callers pass a UNIQUE topic per message/call
     (msg-<sender>-<id>) so queued pushes never collapse into one; only
     a network-retry of the same push reuses its topic and collapses.
   - JWT refresh: Apple says don't refresh the VAPID JWT more than once
     per hour. Cache one JWT per (aud, sub, key) and reuse it; exp is
     12h out, cache refreshes after 50 minutes.
   - aud must be exactly the push-service origin, e.g.
     https://web.push.apple.com (URL.origin, no path/port noise). */
const crypto = require('crypto');

const b64url = buf => Buffer.from(buf).toString('base64url');
const fromB64url = s => Buffer.from(String(s || '').trim(), 'base64url');
// Normalise a base64url key from env/config: strip whitespace, quotes and
// padding so the Authorization k= value is canonical unpadded base64url.
const normB64url = s => b64url(fromB64url(String(s || '').trim().replace(/^["']|["']$/g, '')));

function generateVapidKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  // getPrivateKey() can be <32 bytes when the scalar has leading zero
  // bytes; JWK "d" must be the full 32-byte scalar.
  const priv = ecdh.getPrivateKey();
  const priv32 = priv.length === 32 ? priv
    : Buffer.concat([Buffer.alloc(32 - priv.length), priv]);
  return {
    publicKey: b64url(ecdh.getPublicKey(null, 'uncompressed')),
    privateKey: b64url(priv32),
  };
}

function vapidPrivateKeyObject(publicKeyB64, privateKeyB64) {
  const pub = fromB64url(publicKeyB64);
  if (pub.length !== 65 || pub[0] !== 0x04) throw new Error('VAPID public key must be 65-byte uncompressed point');
  let priv = fromB64url(privateKeyB64);
  if (priv.length > 32) throw new Error('VAPID private key must be 32-byte scalar');
  if (priv.length < 32) priv = Buffer.concat([Buffer.alloc(32 - priv.length), priv]);
  return crypto.createPrivateKey({
    key: {
      kty: 'EC', crv: 'P-256',
      x: b64url(pub.subarray(1, 33)),
      y: b64url(pub.subarray(33, 65)),
      d: b64url(priv),
    },
    format: 'jwk',
  });
}

function endpointOrigin(endpoint) {
  const u = new URL(endpoint); // throws on garbage; caller logs, no keys leaked
  if (u.protocol !== 'https:') throw new Error('push endpoint must be https');
  return u.origin; // https://web.push.apple.com for Apple subscriptions
}

const jwtCache = new Map(); // aud|sub|pub -> { jwt, mintedAt }
const JWT_REUSE_MS = 50 * 60 * 1000; // Apple: refresh at most hourly

function vapidJwt(endpoint, subject, publicKeyB64, privateKeyB64, nowMs = Date.now()) {
  const aud = endpointOrigin(endpoint);
  const sub = String(subject || 'mailto:rajpragur@gmail.com').trim();
  if (!/^(mailto:|https:\/\/)/.test(sub)) throw new Error('VAPID subject must be mailto: or https: URL');
  const pub = normB64url(publicKeyB64);
  const cacheKey = `${aud}|${sub}|${pub}`;
  const hit = jwtCache.get(cacheKey);
  if (hit && nowMs - hit.mintedAt < JWT_REUSE_MS) return hit.jwt;
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64url(JSON.stringify({
    aud,
    exp: Math.floor(nowMs / 1000) + 12 * 3600, // < 24h cap (RFC 8292 / Apple)
    sub,
  }));
  const signingInput = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput), {
    key: vapidPrivateKeyObject(pub, privateKeyB64),
    dsaEncoding: 'ieee-p1363', // JOSE raw r||s, not DER
  });
  const jwt = `${signingInput}.${b64url(sig)}`;
  jwtCache.set(cacheKey, { jwt, mintedAt: nowMs });
  return jwt;
}

// RFC 8030 Topic: <=32 chars, URL-safe base64 alphabet. Apple additionally
// refuses short/non-canonical values with 400 BadWebPushTopic, so hash any
// topic to a fixed 32-char base64url string. Uniqueness comes from the
// caller's topic (per message/call), hashing only canonicalises it.
function pushTopic(topic) {
  if (!topic) return null;
  return crypto.createHash('sha256').update(String(topic)).digest('base64url').slice(0, 32);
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
   opts.salt / opts.ephemeral for deterministic tests (RFC test vector).
   Verified byte-exact against RFC 8291 section 5 / Appendix A. */
function encryptPayload(subscription, payload, opts = {}) {
  const uaPublic = fromB64url(subscription.keys?.p256dh);
  const authSecret = fromB64url(subscription.keys?.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error('bad p256dh');
  if (authSecret.length < 16) throw new Error('bad auth secret');
  const plain = Buffer.from(payload);
  // 4096 body cap - 86 header - 1 delimiter - 16 GCM tag = 3993 plaintext.
  if (plain.length > 3993) throw new Error('push payload too large');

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
  const plaintext = Buffer.concat([plain, Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096, 0);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ciphertext]);
}

const URGENCIES = ['very-low', 'low', 'normal', 'high'];

/* Send one push. Resolves { status, body, reason, apnsId, host } — body is
   the push service's response text (Apple: JSON {"reason": "..."}), safe to
   log: it contains no keys, endpoint token, or payload. 404/410 means the
   subscription is gone (caller prunes). Throws only on local/config
   errors. One retry on a network-level failure (fetch failed / timeout):
   a duplicate banner is better than a lost one; the retry reuses the
   same per-message Topic, so Apple collapses the duplicate if queued. */
async function sendPush(subscription, payload, vapid, opts = {}) {
  const host = new URL(subscription.endpoint).hostname;
  const body = encryptPayload(subscription, payload);
  const jwt = vapidJwt(subscription.endpoint, vapid.subject, vapid.publicKey, vapid.privateKey);
  const ttl = Math.min(2419200, Math.max(0, Math.floor(Number(opts.ttl ?? 86400)) || 0));
  const urgency = URGENCIES.includes(opts.urgency) ? opts.urgency : 'high';
  const topic = pushTopic(opts.topic);
  const headers = {
    Authorization: `vapid t=${jwt}, k=${normB64url(vapid.publicKey)}`,
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(body.length),
    TTL: String(ttl),
    Urgency: urgency,
    ...(topic ? { Topic: topic } : {}),
  };
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(subscription.endpoint, {
        method: 'POST',
        headers,
        body,
        redirect: 'error', // never follow push endpoint redirects (SSRF)
        signal: AbortSignal.timeout(opts.timeoutMs || 10000),
      });
      let text = '';
      try { text = (await res.text()).slice(0, 500); } catch {}
      let reason = null;
      try { reason = JSON.parse(text).reason || null; } catch {}
      const apnsId = res.headers?.get?.('apns-id') || null;
      return { status: res.status, body: text, reason, apnsId, host };
    } catch (e) {
      lastErr = e; // network-level: retry once after a short pause
      if (attempt === 0) await new Promise(r => setTimeout(r, opts.retryDelayMs ?? 400));
    }
  }
  const cause = lastErr?.cause?.code || lastErr?.cause?.message || lastErr?.name || 'fetch failed';
  const err = new Error(`push fetch to ${host} failed: ${cause}`);
  err.host = host;
  throw err;
}

module.exports = { generateVapidKeys, vapidJwt, encryptPayload, sendPush, pushTopic, b64url, fromB64url };
