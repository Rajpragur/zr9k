'use strict';
/* zr9k E2E v1 (feature-flagged, opt-in per device: localStorage zr9k-e2e=1
   + server E2E_ENABLED=1). Per-device ECDH key (X25519 if available, else
   P-256), AES-256-GCM content key per message wrapped per device via
   ECDH+HKDF. NOT Signal ratchet: no per-message forward secrecy. Private
   key in IndexedDB; server stores public keys + ciphertext only. */
(function () {
  const subtle = globalThis.crypto?.subtle;
  const enc = new TextEncoder(), dec = new TextDecoder();
  const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  let apiBase = p => p, getMe = () => null, isEnabled = () => false;
  let myKey = null; // {deviceId, alg, privateKey, publicJwk}

  function idb() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('zr9k-e2e', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('keys');
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  }
  async function idbGet(k) { const db = await idb();
    return new Promise((res, rej) => { const q = db.transaction('keys').objectStore('keys').get(k);
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
  async function idbPut(k, v) { const db = await idb();
    return new Promise((res, rej) => { const q = db.transaction('keys', 'readwrite').objectStore('keys').put(v, k);
      q.onsuccess = () => res(); q.onerror = () => rej(q.error); }); }

  async function genKey() {
    try {
      const kp = await subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
      return { alg: 'X25519', ...kp };
    } catch {
      const kp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
      return { alg: 'ECDH-P256', ...kp };
    }
  }
  async function ensureKey() {
    if (myKey) return myKey;
    if (!subtle) return null;
    let stored = null;
    try { stored = await idbGet('device'); } catch {}
    if (stored?.privateKey) { myKey = stored; return myKey; }
    const { alg, privateKey, publicKey } = await genKey();
    const publicJwk = await subtle.exportKey('jwk', publicKey);
    delete publicJwk.key_ops; delete publicJwk.ext;
    myKey = { deviceId: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())).replace(/-/g, '').slice(0, 32),
      alg, privateKey, publicJwk };
    try { await idbPut('device', myKey); } catch {}
    return myKey;
  }
  async function register() {
    const k = await ensureKey(); if (!k) return false;
    const r = await fetch(apiBase('/api/e2e/keys'), { method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: k.deviceId, alg: k.alg, publicJwk: k.publicJwk }) });
    return r.ok;
  }
  async function fetchKeys(user) {
    const r = await fetch(apiBase('/api/e2e/keys?peer=' + encodeURIComponent(user)), { credentials: 'include' });
    if (!r.ok) return [];
    return (await r.json()).keys || [];
  }
  async function wrapKeyFor(contentKeyRaw, device) {
    const pub = await subtle.importKey('jwk', device.publicJwk,
      device.alg === 'X25519' ? { name: 'X25519' } : { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const bits = await subtle.deriveBits(
      device.alg === 'X25519' ? { name: 'X25519', public: pub } : { name: 'ECDH', public: pub },
      myKey.privateKey, 256);
    const hkdfKey = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    const wrapKey = await subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('zr9k-e2e-v1'), info: enc.encode(device.deviceId) },
      hkdfKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, wrapKey, contentKeyRaw);
    return { deviceId: device.deviceId, alg: device.alg, iv: b64(iv), ct: b64(ct),
      fromDevice: myKey.deviceId, fromAlg: myKey.alg, fromJwk: myKey.publicJwk };
  }
  async function encryptFor(peer, text) {
    if (!isEnabled() || !subtle) return null;
    await register();
    const [peerKeys, myKeys] = await Promise.all([fetchKeys(peer), fetchKeys(getMe())]);
    const devices = [...peerKeys, ...myKeys];
    if (!peerKeys.length) return null; // peer has no E2E device: caller falls back visibly
    const contentKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    const raw = await subtle.exportKey('raw', contentKey);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, contentKey, enc.encode(text));
    const keys = [];
    for (const d of devices) { try { keys.push(await wrapKeyFor(raw, d)); } catch {} }
    if (!keys.length) return null;
    return JSON.stringify({ v: 1, iv: b64(iv), ct: b64(ct), keys });
  }
  async function decryptOne(m) {
    if (m.kind !== 'e2e' || m._decrypted) return m;
    try {
      await ensureKey();
      const e = JSON.parse(m.text);
      const mine = (e.keys || []).find(k => k.deviceId === myKey.deviceId);
      if (!mine) { m.text = '🔒 Encrypted message (not for this device)'; m.kind = 'text'; return m; }
      const pub = await subtle.importKey('jwk', mine.fromJwk,
        mine.fromAlg === 'X25519' ? { name: 'X25519' } : { name: 'ECDH', namedCurve: 'P-256' }, false, []);
      const bits = await subtle.deriveBits(
        mine.fromAlg === 'X25519' ? { name: 'X25519', public: pub } : { name: 'ECDH', public: pub },
        myKey.privateKey, 256);
      const hkdfKey = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
      const wrapKey = await subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('zr9k-e2e-v1'), info: enc.encode(myKey.deviceId) },
        hkdfKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const raw = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(mine.iv) }, wrapKey, unb64(mine.ct));
      const contentKey = await subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
      m.text = dec.decode(await subtle.decrypt({ name: 'AES-GCM', iv: unb64(e.iv) }, contentKey, unb64(e.ct)));
      m.kind = 'text'; m._decrypted = true; m.e2e = true;
    } catch { m.text = '🔒 Could not decrypt message'; m.kind = 'text'; }
    return m;
  }
  async function decryptAll(messages) { for (const m of messages || []) await decryptOne(m); }
  function init(opts) {
    apiBase = opts.api; getMe = opts.me; isEnabled = opts.enabled;
    if (isEnabled() && localStorage.getItem('zr9k-e2e') === '1') register().catch(() => {});
  }
  const apiObj = { init, register, encryptFor, decryptOne, decryptAll, ensureKey };
  if (typeof window !== 'undefined') window.ZR9K_E2E = apiObj;
  if (typeof module !== 'undefined') module.exports = apiObj;
})();
