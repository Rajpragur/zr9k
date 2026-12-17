'use strict';
/* Raj Chat — ultra-low-latency private texting/calling for exactly 3 users.
   Zero dependencies: Node >=22 (node:sqlite). WebSocket per RFC6455. */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const { DatabaseSync } = require('node:sqlite');
const pushLib = require('./push');
(function loadEnv() {
  const p = path.join(__dirname, '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'chat.db');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(path.dirname(DB_PATH), 'uploads');
const SESSION_SECRET = process.env.SESSION_SECRET;
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
// Split deploy (Vercel frontend + AWS backend): comma-separated exact origins
// allowed for credentialed CORS, e.g. FRONTEND_ORIGIN=https://qx7m.chat
const FRONTEND_ORIGINS = (process.env.FRONTEND_ORIGIN || '').split(',').map(x => x.trim()).filter(Boolean);
// Cookie scope: COOKIE_DOMAIN=.qx7m.chat lets the session cookie set via
// api.qx7m.chat also be sent from qx7m.chat (same-site subdomains, Lax OK).
// COOKIE_SAMESITE=None (+ COOKIE_SECURE=1) only for true cross-site frontends
// such as a *.vercel.app preview URL.
const COOKIE_DOMAIN = process.env.COOKIE_DOMAIN || '';
const COOKIE_SAMESITE = ['Lax','Strict','None'].includes(process.env.COOKIE_SAMESITE) ? process.env.COOKIE_SAMESITE : 'Lax';
function cookieAttrs(maxAge) {
  const secure = COOKIE_SECURE || COOKIE_SAMESITE === 'None';
  return `HttpOnly; Path=/; SameSite=${COOKIE_SAMESITE}; Max-Age=${maxAge}` +
    (COOKIE_DOMAIN ? `; Domain=${COOKIE_DOMAIN}` : '') + (secure ? '; Secure' : '');
}
function applyCors(req, res) {
  const origin = req.headers.origin;
  if (!origin || !FRONTEND_ORIGINS.includes(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Vary', 'Origin');
  return true;
}
const MAX_IMAGE = Number(process.env.MAX_IMAGE_MB || 15) * 1024 * 1024;
const MAX_VIDEO = Number(process.env.MAX_VIDEO_MB || 100) * 1024 * 1024;
if (!SESSION_SECRET || SESSION_SECRET.length < 16) { console.error('FATAL: set SESSION_SECRET (>=16 chars) in .env'); process.exit(1); }
const USERS = {
  raj: { name: 'Raj', peers: ['prakhar', 'manya'] },
  prakhar: { name: 'Prakhar', peers: ['raj'] },
  manya: { name: 'Manya', peers: ['raj'] },
};
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return `scrypt:${salt.toString('hex')}:${crypto.scryptSync(password, salt, 32).toString('hex')}`;
}
function verifyAgainstHash(stored, password) {
  if (typeof password !== 'string' || password.length > 512) return false;
  const parts = String(stored || '').split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  if (!/^[0-9a-f]+$/i.test(parts[1]) || !/^[0-9a-f]+$/i.test(parts[2])) return false;
  const expected = Buffer.from(parts[2], 'hex');
  if (!expected.length || expected.length > 64) return false;
  const actual = crypto.scryptSync(password, Buffer.from(parts[1], 'hex'), expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
function verifyPassword(user, password) {
  // DB credential (set by in-app password change / first-boot migration)
  // is authoritative. .env hash is only the bootstrap seed + fallback if
  // no DB row exists yet, so a changed password survives restarts and a
  // stale .env can never resurrect the old temporary password.
  const row = credGetStmt.get(user);
  if (row) return verifyAgainstHash(row.password_hash, password);
  const hash = process.env[user.toUpperCase() + '_PASSWORD_HASH'];
  if (hash) return verifyAgainstHash(hash, password);
  const plain = process.env[user.toUpperCase() + '_PASSWORD'];
  if (plain) {
    console.warn(`WARN: ${user.toUpperCase()}_PASSWORD is plaintext — use *_PASSWORD_HASH in production`);
    const a = Buffer.from(password), b = Buffer.from(plain);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  return false;
}
function signSession(user) {
  const payload = Buffer.from(JSON.stringify({ u: user, v: sessionVersion(user),
    jti: crypto.randomBytes(12).toString('base64url'), exp: Date.now() + 30 * 864e5 })).toString('base64url');
  return payload + '.' + crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
}
function parseSessionData(req) {
  const cookie = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('session='));
  if (!cookie) return null;
  const [payload, sig] = cookie.slice(8).split('.');
  if (!payload || !sig) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!USERS[data.u] || !(data.exp > Date.now())) return null;
    // Version gate: password change bumps the user's version, revoking
    // every other session. Legacy pre-v18 tokens have no v => version 0,
    // so existing logins keep working until that user changes password.
    if ((data.v || 0) !== sessionVersion(data.u)) return null;
    return { user: data.u, jti: data.jti || null };
  } catch { return null; }
}
function parseSession(req) { return parseSessionData(req)?.user || null; }
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, recipient TEXT NOT NULL,
  client_id TEXT, text TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'text',
  media_id TEXT, mime TEXT, filename TEXT, size INTEGER,
  created_at INTEGER NOT NULL, seen_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_pair ON messages(sender, recipient, id);
CREATE TABLE IF NOT EXISTS push_subscriptions(
  endpoint TEXT PRIMARY KEY, user TEXT NOT NULL, p256dh TEXT NOT NULL,
  auth TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user);
CREATE TABLE IF NOT EXISTS credentials(
  user TEXT PRIMARY KEY, password_hash TEXT NOT NULL,
  session_version INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);`);
// First-boot migration: seed each user's credential row from the .env
// scrypt hash (or hash a plaintext *_PASSWORD). INSERT OR IGNORE means
// existing DB rows always win on later boots — deploy is a no-op for
// passwords, nobody is logged out, and .env hashes become inert seeds.
for (const user of Object.keys(USERS)) {
  const envHash = process.env[user.toUpperCase() + '_PASSWORD_HASH'];
  const envPlain = process.env[user.toUpperCase() + '_PASSWORD'];
  let seed = null;
  if (envHash && /^scrypt:[0-9a-f]+:[0-9a-f]+$/i.test(envHash)) seed = envHash;
  else if (envPlain) seed = hashPassword(envPlain);
  if (seed) db.prepare('INSERT OR IGNORE INTO credentials(user,password_hash,session_version,updated_at) VALUES(?,?,0,?)')
    .run(user, seed, Date.now());
  else if (!db.prepare('SELECT user FROM credentials WHERE user=?').get(user))
    console.warn(`WARN: no password configured for ${user} (set ${user.toUpperCase()}_PASSWORD_HASH)`);
}
const credGetStmt = db.prepare('SELECT password_hash, session_version FROM credentials WHERE user=?');
const credSetStmt = db.prepare(`INSERT INTO credentials(user,password_hash,session_version,updated_at) VALUES(?,?,1,?)
  ON CONFLICT(user) DO UPDATE SET password_hash=excluded.password_hash,
  session_version=credentials.session_version+1, updated_at=excluded.updated_at`);
function sessionVersion(user) { return credGetStmt.get(user)?.session_version || 0; }
const cols = db.prepare('PRAGMA table_info(messages)').all().map(r => r.name);
for (const [c, def] of [['kind', "TEXT NOT NULL DEFAULT 'text'"], ['media_id', 'TEXT'], ['mime', 'TEXT'], ['filename', 'TEXT'], ['size', 'INTEGER'], ['reply_to', 'INTEGER'], ['pinned_at', 'INTEGER'], ['pinned_by', 'TEXT'], ['deleted_at', 'INTEGER']])
  if (!cols.includes(c)) db.exec(`ALTER TABLE messages ADD COLUMN ${c} ${def}`);
// Idempotent send: (sender, client_id) is the dedupe key for client
// outbox retries. Unique partial index enforces it in SQLite; if legacy
// duplicate rows already exist the index cannot be built — boot must
// not fail, so warn and rely on the check-then-insert in deliverMessage
// (safe: single Node process, synchronous SQLite).
try {
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_client
    ON messages(sender, client_id) WHERE client_id IS NOT NULL AND client_id <> ''`);
} catch (e) { console.warn('WARN: unique client_id index not built (legacy duplicates?):', e.message); }
const insertMsg = db.prepare('INSERT INTO messages(sender,recipient,client_id,text,kind,media_id,mime,filename,size,created_at,reply_to) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
const msgByClientStmt = db.prepare(`SELECT id,sender,recipient,client_id,text,kind,media_id,mime,filename,size,created_at,seen_at,reply_to,pinned_at,pinned_by,deleted_at
  FROM messages WHERE sender=? AND client_id=? ORDER BY id ASC LIMIT 1`);
const historyStmt = db.prepare(`SELECT id,sender,recipient,client_id,text,kind,media_id,mime,filename,size,created_at,seen_at,reply_to,pinned_at,pinned_by FROM messages WHERE deleted_at IS NULL AND ((sender=? AND recipient=?) OR (sender=? AND recipient=?)) AND id < ? ORDER BY id DESC LIMIT ?`);
db.exec(`CREATE TABLE IF NOT EXISTS device_keys(
  user TEXT NOT NULL, device_id TEXT NOT NULL, alg TEXT NOT NULL,
  public_jwk TEXT NOT NULL, fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(user, device_id))`);
const deviceKeyUpsert = db.prepare(`INSERT INTO device_keys(user,device_id,alg,public_jwk,fingerprint,created_at,updated_at)
  VALUES(?,?,?,?,?,?,?) ON CONFLICT(user,device_id) DO UPDATE SET alg=excluded.alg,
  public_jwk=excluded.public_jwk, fingerprint=excluded.fingerprint, updated_at=excluded.updated_at`);
const deviceKeysStmt = db.prepare('SELECT device_id,alg,public_jwk,fingerprint,updated_at FROM device_keys WHERE user=? ORDER BY updated_at DESC LIMIT 10');
const pinnedStmt = db.prepare(`SELECT id,sender,recipient,client_id,text,kind,media_id,mime,filename,size,created_at,seen_at,reply_to,pinned_at,pinned_by FROM messages WHERE deleted_at IS NULL AND pinned_at IS NOT NULL AND ((sender=? AND recipient=?) OR (sender=? AND recipient=?)) ORDER BY pinned_at ASC`);
const msgByIdStmt = db.prepare('SELECT id,sender,recipient,text,kind,media_id,mime,filename,size,created_at,seen_at,reply_to,pinned_at,pinned_by,deleted_at FROM messages WHERE id=?');
const pinStmt = db.prepare('UPDATE messages SET pinned_at=?, pinned_by=? WHERE id=? AND deleted_at IS NULL');
// Reactions: one per user per message (WhatsApp-style). Same emoji again
// toggles off, a different emoji replaces. Only the two participants of a
// conversation can react; third user is dropped like pin/delete.
db.exec(`CREATE TABLE IF NOT EXISTS reactions(
  message_id INTEGER NOT NULL, user TEXT NOT NULL, emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL, PRIMARY KEY(message_id, user))`);
const REACTION_EMOJIS = ['\u2764\uFE0F','\u{1F602}','\u{1F62E}','\u{1F622}','\u{1F64F}','\u{1F44D}'];
const reactionGetStmt = db.prepare('SELECT emoji FROM reactions WHERE message_id=? AND user=?');
const reactionSetStmt = db.prepare(`INSERT INTO reactions(message_id,user,emoji,created_at) VALUES(?,?,?,?)
  ON CONFLICT(message_id,user) DO UPDATE SET emoji=excluded.emoji, created_at=excluded.created_at`);
const reactionDelStmt = db.prepare('DELETE FROM reactions WHERE message_id=? AND user=?');
const reactionsForStmt = db.prepare('SELECT message_id,user,emoji FROM reactions WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY created_at ASC');
function reactionsFor(ids) {
  const map = new Map(ids.map(id => [id, []]));
  if (!ids.length) return map;
  try {
    for (const row of reactionsForStmt.all(JSON.stringify(ids)))
      if (map.has(row.message_id)) map.get(row.message_id).push({ user: row.user, emoji: row.emoji });
  } catch { // json_each unavailable fallback: per-id (page <=200, still fine)
    const one = db.prepare('SELECT user,emoji FROM reactions WHERE message_id=? ORDER BY created_at ASC');
    for (const id of ids) map.set(id, one.all(id));
  }
  return map;
}
function attachReactions(messages) {
  const map = reactionsFor(messages.map(m => m.id).filter(Boolean));
  for (const m of messages) m.reactions = map.get(m.id) || [];
  return messages;
}
const deleteStmt = db.prepare("UPDATE messages SET deleted_at=?, text='', pinned_at=NULL, pinned_by=NULL WHERE id=? AND sender=? AND deleted_at IS NULL");
// Instagram-style reply quote: small dimmed snippet of the original.
// Only ever built from a message in the SAME conversation, so a quote
// can never leak text/media from the other tab.
function quoteOf(row) {
  if (!row) return null;
  let snippet = row.deleted_at ? 'Deleted message' : String(row.text || '').trim();
  if (row.kind === 'image') snippet = snippet || 'Photo';
  else if (row.kind === 'video') snippet = snippet || 'Video';
  else if (row.kind === 'gif') snippet = 'GIF';
  else if (/^https?:\/\/\S+$/.test(snippet)) {
    try { snippet = new URL(snippet).hostname.replace(/^www\./, ''); } catch {}
  }
  return { id: row.id, sender: row.sender, kind: row.kind || 'text',
    text: snippet.slice(0, 140), media_id: row.media_id || null,
    mime: row.mime || null, filename: row.filename || null };
}
function validReplyQuote(sender, to, replyTo) {
  const id = Number(replyTo || 0);
  if (!id) return null;
  const row = msgByIdStmt.get(id);
  if (!row) return null;
  const sameConversation =
    (row.sender === sender && row.recipient === to) ||
    (row.sender === to && row.recipient === sender);
  return sameConversation ? quoteOf(row) : null;
}
const markSeenStmt = db.prepare('UPDATE messages SET seen_at=? WHERE sender=? AND recipient=? AND id<=? AND seen_at IS NULL');
const mediaStmt = db.prepare('SELECT * FROM messages WHERE media_id=? LIMIT 1');
const pushUpsertStmt = db.prepare(`INSERT INTO push_subscriptions(endpoint,user,p256dh,auth,created_at,updated_at)
  VALUES(?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user=excluded.user,
  p256dh=excluded.p256dh, auth=excluded.auth, updated_at=excluded.updated_at`);
const pushListStmt = db.prepare('SELECT endpoint,p256dh,auth FROM push_subscriptions WHERE user=?');
const pushDeleteStmt = db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?');
const pushDeleteUserStmt = db.prepare('DELETE FROM push_subscriptions WHERE endpoint=? AND user=?');

// ---------- WebSocket ----------
const clients = new Map();
function wsAcceptKey(key) { return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64'); }
function wsSend(socket, obj) {
  if (socket.destroyed) return;
  const data = Buffer.from(JSON.stringify(obj));
  let header;
  if (data.length < 126) header = Buffer.from([0x81, data.length]);
  else if (data.length < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(data.length, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(data.length), 2); }
  socket.write(Buffer.concat([header, data]));
}
function sendTo(user, obj) { for (const s of clients.get(user) || []) wsSend(s, obj); }
// v20 stuck-typing: server owns expiry. typingState: "from>to" -> timer.
// A true auto-expires to false in 4s unless refreshed; disconnect and
// message delivery clear it immediately. Client also expires locally.
const typingState = new Map();
function setTyping(from, to, typing) {
  const key = from + '>' + to;
  clearTimeout(typingState.get(key)); typingState.delete(key);
  sendTo(to, { type: 'typing', from, typing: !!typing });
  if (typing) typingState.set(key, setTimeout(() => {
    typingState.delete(key);
    sendTo(to, { type: 'typing', from, typing: false });
  }, 4000));
}
function clearTypingFrom(from) {
  for (const to of USERS[from]?.peers || [])
    if (typingState.has(from + '>' + to)) setTyping(from, to, false);
}
function broadcastPresence() {
  for (const user of Object.keys(USERS)) {
    const online = {};
    for (const p of USERS[user].peers) online[p] = (clients.get(p)?.size || 0) > 0;
    sendTo(user, { type: 'presence', online });
  }
}
// ---------- Web Push (iPhone PWA notifications) ----------
const VAPID = {
  publicKey: (process.env.VAPID_PUBLIC_KEY || '').trim(),
  privateKey: (process.env.VAPID_PRIVATE_KEY || '').trim(),
  subject: (process.env.VAPID_SUBJECT || 'mailto:rajpragur@gmail.com').trim(),
};
const pushEnabled = !!(VAPID.publicKey && VAPID.privateKey);
if (!pushEnabled) console.warn('WARN: VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY not set — push notifications off (node scripts/gen-vapid.js)');
// A socket counts as reachable only if it spoke recently. The client pings
// every 2s while visible, pauses when hidden, and now reports visibility
// explicitly: a hidden socket is unreachable immediately (push fires at
// once instead of waiting out a stale window — that wait was ~2s of banner
// latency). Stale >3.5s (one missed ping + grace) also counts offline for
// zombie sockets iOS leaves behind when it suspends the background PWA
// (the SW still suppresses the banner if a window is actually visible).
const ONLINE_STALE_MS = 3500;
function userReachable(user) {
  const now = Date.now();
  for (const sock of clients.get(user) || [])
    if (!sock.destroyed && !sock._hidden && now - (sock._lastActivity || 0) < ONLINE_STALE_MS) return true;
  return false;
}
function sendPushTo(user, payload, opts = {}) {
  if (!pushEnabled) return;
  let subs;
  try { subs = pushListStmt.all(user); } catch { return; }
  for (const row of subs) {
    const subscription = { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } };
    pushLib.sendPush(subscription, JSON.stringify(payload), VAPID, opts)
      .then(({ status, body, reason, apnsId, host }) => {
        if (status === 404 || status === 410) pushDeleteStmt.run(row.endpoint); // gone: prune
        // Log the push service's own reason (Apple: {"reason":"BadWebPushTopic"}
        // etc.) + apns-id + host. Never log endpoint token, keys, or payload.
        else if (status >= 400)
          console.warn(`push to ${user} via ${host} failed: HTTP ${status}` +
            (reason ? ` reason=${reason}` : '') +
            (apnsId ? ` apns-id=${apnsId}` : '') +
            (body && !reason ? ` body=${body.slice(0, 200)}` : ''));
      })
      .catch(e => console.warn(`push to ${user} error: ${e.message}`));
  }
}
function pushPreview(kind, text) {
  if (kind === 'e2e') return 'New message';
  if (kind === 'image') return text || 'Photo';
  if (kind === 'video') return text || 'Video';
  if (kind === 'gif') return 'GIF';
  return String(text || '').slice(0, 160);
}
function deliverMessage(sender, to, clientId, text, kind, media, replyTo) {
  const now = Date.now();
  const cid = String(clientId || '').slice(0, 128);
  // Idempotent retry: same (sender, client_id) already committed (ack was
  // lost, client resent from its outbox). Ack the sender with the original
  // row only — never re-deliver, re-push, or resurrect a deleted message.
  if (cid) {
    const existing = msgByClientStmt.get(sender, cid);
    if (existing) {
      const out = { type: 'ack', id: existing.id, from: sender, sender,
        to: existing.recipient, recipient: existing.recipient,
        clientId: cid, client_id: cid, text: existing.deleted_at ? '' : existing.text,
        kind: existing.kind, media_id: existing.media_id, mime: existing.mime,
        filename: existing.filename, size: existing.size,
        created_at: existing.created_at, seen_at: existing.seen_at,
        pinned_at: existing.pinned_at, pinned_by: existing.pinned_by,
        reply_to: existing.reply_to,
        reply_quote: validReplyQuote(sender, existing.recipient, existing.reply_to),
        deduped: true, deleted: !!existing.deleted_at,
        conflict: existing.recipient !== to };
      sendTo(sender, out);
      return out;
    }
  }
  const quote = validReplyQuote(sender, to, replyTo);
  let info;
  try {
    info = insertMsg.run(sender, to, cid, text, kind,
      media?.id || null, media?.mime || null, media?.filename || null, media?.size || null, now,
      quote ? quote.id : null);
  } catch (e) {
    // Unique-index race backstop: treat as the dedupe path above.
    if (cid && /UNIQUE/i.test(e.message)) return deliverMessage(sender, to, cid, text, kind, media, replyTo);
    throw e;
  }
  clientId = cid;
  const out = { type: 'message', id: Number(info.lastInsertRowid), from: sender, sender, to, recipient: to,
    clientId, client_id: clientId, text, kind, media_id: media?.id || null, mime: media?.mime || null,
    filename: media?.filename || null, size: media?.size || null, created_at: now, seen_at: null, pinned_at: null, pinned_by: null, reactions: [],
    reply_to: quote ? quote.id : null, reply_quote: quote };
  if (typingState.has(sender + '>' + to)) setTyping(sender, to, false);
  sendTo(to, out);
  sendTo(sender, { ...out, type: 'ack' });
  if (!userReachable(to)) {
    // Unique tag AND Topic per message: a shared tag ('msg-<sender>') made
    // iOS silently replace the visible banner instead of banner-ing again,
    // and a shared Topic collapsed queued pushes to only the latest.
    // Unique per message => every message banners (renotify) and queues;
    // iOS still groups them under the app in Notification Centre. The
    // retry inside sendPush reuses this topic, so a network-retry
    // duplicate still collapses instead of double-banner-ing.
    const pushTag = `msg-${sender}-${out.id}`;
    sendPushTo(to, { title: USERS[sender].name, body: pushPreview(kind, text),
      tag: pushTag, renotify: true, timestamp: now,
      url: '/?peer=' + sender, peer: sender },
      { ttl: 86400, urgency: 'high', topic: pushTag });
  }
  return out;
}
function isGifUrl(s) {
  try { const u = new URL(s); return u.protocol === 'https:' && (/(^|\.)giphy\.com$/i.test(u.hostname) || /\.gif($|\?)/i.test(u.pathname + u.search)); }
  catch { return false; }
}
function handleWsMessage(user, msg, socket) {
  if (msg.type === 'visibility') {
    // Client backgrounded/foregrounded: hidden => push immediately,
    // visible => reachable again without waiting for the next ping.
    if (socket) { socket._hidden = !msg.visible; if (msg.visible) socket._lastActivity = Date.now(); }
    return;
  }
  if (msg.type === 'send') {
    const to = String(msg.to || ''), text = String(msg.text || '').slice(0, 4000).trim();
    if (!USERS[user].peers.includes(to) || !text) return;
    deliverMessage(user, to, msg.clientId, text, (msg.kind === 'gif' && isGifUrl(text)) ? 'gif' : 'text', null, msg.replyTo ?? msg.reply_to);
  } else if (msg.type === 'e2e-send') {
    // Feature-flagged E2E: server stores/forwards ciphertext envelope only.
    if (process.env.E2E_ENABLED !== '1') return;
    const to = String(msg.to || '');
    const envelope = typeof msg.envelope === 'string' ? msg.envelope : JSON.stringify(msg.envelope || {});
    if (!USERS[user].peers.includes(to) || envelope.length < 20 || envelope.length > 32768) return;
    try { const e = JSON.parse(envelope); if (e.v !== 1 || !e.iv || !e.ct || !e.keys) return; } catch { return; }
    deliverMessage(user, to, msg.clientId, envelope, 'e2e', null, null);
  } else if (msg.type === 'pin') {
    const row = msgByIdStmt.get(Number(msg.id || 0));
    if (!row || row.deleted_at) return;
    const peer = row.sender === user ? row.recipient : row.recipient === user ? row.sender : null;
    if (!peer || !USERS[user].peers.includes(peer)) return;
    const pinned = !!msg.pinned, now = pinned ? Date.now() : null;
    pinStmt.run(now, pinned ? user : null, row.id);
    const out = { type: 'pin', id: row.id, pinned, pinned_at: now, pinned_by: pinned ? user : null,
      sender: row.sender, recipient: row.recipient, by: user };
    sendTo(user, out); sendTo(peer, out);
  } else if (msg.type === 'delete') {
    const row = msgByIdStmt.get(Number(msg.id || 0));
    // Delete-for-everyone, sender only. Peer/third-party deletes are dropped.
    if (!row || row.deleted_at || row.sender !== user) return;
    const peer = row.recipient;
    if (!USERS[user].peers.includes(peer)) return;
    deleteStmt.run(Date.now(), row.id, user);
    db.prepare('DELETE FROM reactions WHERE message_id=?').run(row.id);
    if (row.media_id) {
      const ext = MEDIA_TYPES[row.mime]?.ext;
      if (ext) fs.rm(path.join(UPLOAD_DIR, row.media_id + '.' + ext), { force: true }, () => {});
    }
    const out = { type: 'delete', id: row.id, sender: row.sender, recipient: row.recipient, by: user };
    sendTo(user, out); sendTo(peer, out);
  } else if (msg.type === 'react') {
    const row = msgByIdStmt.get(Number(msg.id || 0));
    const emoji = String(msg.emoji || '');
    if (!row || row.deleted_at || !REACTION_EMOJIS.includes(emoji)) return;
    const peer = row.sender === user ? row.recipient : row.recipient === user ? row.sender : null;
    if (!peer || !USERS[user].peers.includes(peer)) return; // isolation
    const existing = reactionGetStmt.get(row.id, user);
    if (existing?.emoji === emoji) reactionDelStmt.run(row.id, user); // toggle off
    else reactionSetStmt.run(row.id, user, emoji, Date.now());
    const out = { type: 'reaction', id: row.id, sender: row.sender, recipient: row.recipient,
      by: user, reactions: reactionsFor([row.id]).get(row.id) || [] };
    sendTo(user, out); sendTo(peer, out);
  } else if (msg.type === 'typing') {
    const to = String(msg.to || '');
    if (USERS[user].peers.includes(to)) setTyping(user, to, !!msg.typing);
  } else if (msg.type === 'seen') {
    const peer = String(msg.peer || ''), upTo = Number(msg.upToId || 0);
    if (!USERS[user].peers.includes(peer) || !upTo) return;
    markSeenStmt.run(Date.now(), peer, user, upTo);
    sendTo(peer, { type: 'seen', by: user, peer: user, upToId: upTo });
  } else if (msg.type === 'call') {
    const to = String(msg.to || '');
    if (!USERS[user].peers.includes(to)) return;
    if (!['offer', 'answer', 'ice', 'end', 'decline', 'busy', 'ringing'].includes(msg.kind)) return;
    if (JSON.stringify(msg).length > 65536) return;
    sendTo(to, { type: 'call', from: user, kind: msg.kind, video: !!msg.video,
      sdp: msg.sdp || null, candidate: msg.candidate || null, callId: String(msg.callId || '').slice(0, 64) });
    if (msg.kind === 'offer' && !userReachable(to)) {
      // Unique tag/Topic per call so a second call banners again instead
      // of silently replacing the previous call's notification.
      const callTag = 'call-' + user + '-' +
        (String(msg.callId || '').replace(/[^\w-]/g, '').slice(0, 48) || Date.now());
      sendPushTo(to, { title: USERS[user].name,
        body: msg.video ? 'Incoming video call' : 'Incoming voice call',
        tag: callTag, renotify: true, timestamp: Date.now(),
        url: '/?peer=' + user, peer: user, call: true },
        { ttl: 60, urgency: 'high', topic: callTag });
    }
  } else if (msg.type === 'ping') sendTo(user, { type: 'pong', t: msg.t, seq: msg.seq, serverTime: Date.now() });
}
function attachWs(socket, user, head, jti) {
  socket._jti = jti || null;
  socket._sessionVersion = sessionVersion(user);
  if (!clients.has(user)) clients.set(user, new Set());
  socket._lastActivity = Date.now();
  clients.get(user).add(socket);
  socket.setNoDelay(true);
  let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragments = [], fragmentBytes = 0;
  const cleanup = () => { clients.get(user)?.delete(socket); clearTypingFrom(user); broadcastPresence(); };
  socket.on('close', cleanup); socket.on('error', cleanup);
  socket.on('data', chunk => {
    socket._lastActivity = Date.now();
    buf = Buffer.concat([buf, chunk]);
    if (buf.length > 1024 * 1024) { socket.destroy(); return; }
    if (socket._sessionVersion !== sessionVersion(user)) { socket.destroy(); return; }
    while (true) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0, opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      if ((buf[0] & 0x70) !== 0 || !masked || ![0,1,8,9,10].includes(opcode)) { socket.destroy(); return; }
      let len = buf[1] & 0x7f, off = 2;
      if (opcode >= 8 && (!fin || len > 125)) { socket.destroy(); return; }
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      let payload = buf.subarray(off + maskLen, off + maskLen + len);
      if (masked) { const mask = buf.subarray(off, off + 4); payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4])); }
      buf = buf.subarray(off + maskLen + len);
      if (opcode === 8) { socket.end(); return; }
      if (opcode === 9) { socket.write(Buffer.from([0x8a, 0])); continue; }
      if (opcode === 10) continue; // pong
      if (opcode === 1 || opcode === 0) {
        if (opcode === 1 && fragments.length) { socket.destroy(); return; }
        if (opcode === 0 && !fragments.length) { socket.destroy(); return; }
        fragmentBytes += payload.length;
        if (fragmentBytes > 256 * 1024) { socket.destroy(); return; }
        fragments.push(payload);
        if (fin) { const raw = Buffer.concat(fragments); fragments = []; fragmentBytes = 0;
          try { handleWsMessage(user, JSON.parse(raw.toString()), socket); } catch {} }
      }
    }
  });
  wsSend(socket, { type: 'hello', user, peers: USERS[user].peers });
  broadcastPresence();
}
// ---------- media ----------
const MEDIA_TYPES = {
  'image/jpeg': { ext: 'jpg', kind: 'image', max: () => MAX_IMAGE },
  'image/png': { ext: 'png', kind: 'image', max: () => MAX_IMAGE },
  'image/webp': { ext: 'webp', kind: 'image', max: () => MAX_IMAGE },
  'image/gif': { ext: 'gif', kind: 'gif', max: () => MAX_IMAGE },
  'image/heic': { ext: 'heic', kind: 'image', max: () => MAX_IMAGE },
  'video/mp4': { ext: 'mp4', kind: 'video', max: () => MAX_VIDEO },
  'video/webm': { ext: 'webm', kind: 'video', max: () => MAX_VIDEO },
  'video/quicktime': { ext: 'mov', kind: 'video', max: () => MAX_VIDEO },
};
function handleUpload(req, res, url) {
  const user = parseSession(req);
  const to = url.searchParams.get('to') || '';
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const spec = MEDIA_TYPES[mime];
  if (!user || !USERS[user].peers.includes(to)) return json(res, 401, { error: 'unauthorized' });
  if (!spec) return json(res, 415, { error: 'Only photos (jpg/png/webp/gif/heic, 15MB) and videos (mp4/webm/mov, 100MB)' });
  const max = spec.max();
  if (Number(req.headers['content-length'] || 0) > max) return json(res, 413, { error: 'File too large' });
  const mediaId = crypto.randomBytes(16).toString('hex');
  const filename = String(req.headers['x-filename'] || ('file.' + spec.ext)).slice(0, 120).replace(/[^\w.\- ]/g, '_');
  const filePath = path.join(UPLOAD_DIR, mediaId + '.' + spec.ext);
  const out = fs.createWriteStream(filePath);
  let size = 0, aborted = false;
  req.on('data', chunk => {
    size += chunk.length;
    if (size > max && !aborted) { aborted = true; out.destroy(); fs.rm(filePath, { force: true }, () => {}); json(res, 413, { error: 'File too large' }); req.destroy(); }
  });
  req.on('error', () => { aborted = true; out.destroy(); fs.rm(filePath, { force: true }, () => {}); });
  out.on('error', () => { if (!aborted) { aborted = true; json(res, 500, { error: 'Upload failed' }); } });
  req.pipe(out);
  out.on('finish', () => {
    if (aborted) return;
    if (!size) { fs.rm(filePath, { force: true }, () => {}); return json(res, 400, { error: 'Empty file' }); }
    const caption = String(url.searchParams.get('caption') || '').slice(0, 1000);
    const msg = deliverMessage(user, to, url.searchParams.get('clientId') || '', caption, spec.kind, { id: mediaId, mime, filename, size }, url.searchParams.get('replyTo'));
    // Idempotent upload retry: original row won, drop the duplicate file.
    if (msg.deduped && msg.media_id !== mediaId) fs.rm(filePath, { force: true }, () => {});
    json(res, 200, { ok: true, message: msg });
  });
}
function handleMedia(req, res, mediaId) {
  const user = parseSession(req);
  if (!user) return json(res, 401, { error: 'unauthorized' });
  if (!/^[a-f0-9]{32}$/.test(mediaId)) return json(res, 404, { error: 'not found' });
  const row = mediaStmt.get(mediaId);
  if (!row || row.deleted_at || (row.sender !== user && row.recipient !== user)) return json(res, 403, { error: 'forbidden' });
  const ext = MEDIA_TYPES[row.mime]?.ext;
  const filePath = path.join(UPLOAD_DIR, mediaId + '.' + ext);
  if (!ext || !fs.existsSync(filePath)) return json(res, 404, { error: 'not found' });
  const stat = fs.statSync(filePath);
  const headers = { 'Content-Type': row.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400',
    'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `inline; filename="${row.filename || 'media'}"` };
  const range = req.headers.range;
  const pipeFile = opts => { const st = fs.createReadStream(filePath, opts);
    st.on('error', () => { if (!res.headersSent) json(res, 500, { error: 'media error' }); else res.destroy(); });
    st.pipe(res); };
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!m || (!m[1] && !m[2])) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
    let start, end;
    if (!m[1]) { // suffix range: last N bytes
      const suffix = Number(m[2]);
      if (!suffix) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
      start = Math.max(0, stat.size - suffix); end = stat.size - 1;
    } else {
      start = Number(m[1]); end = m[2] ? Number(m[2]) : stat.size - 1;
    }
    if (start > end || start >= stat.size) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
    end = Math.min(end, stat.size - 1);
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
    pipeFile({ start, end });
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    pipeFile({});
  }
}

// ---------- link preview (SSRF-safe) ----------
function ipv4Private(a,b,c){
  return a===0||a===10||a===127||(a===100&&b>=64&&b<=127)||(a===169&&b===254)||
    (a===172&&b>=16&&b<=31)||(a===192&&b===0&&c===0)||(a===192&&b===0&&c===2)||
    (a===192&&b===88&&c===99)||(a===192&&b===168)||(a===198&&b>=18&&b<=19)||
    (a===198&&b===51&&c===100)||(a===203&&b===0&&c===113)||a>=224;
}
function expandIpv6(ip){
  let v=ip.toLowerCase().split('%')[0];
  const mapped=v.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if(mapped) return {mapped:mapped[1]};
  if(v.includes('.')){ // ::ffff:7f00:1 style handled below; dotted tail convert
    const tail=v.slice(v.lastIndexOf(':')+1);
    if(net.isIPv4(tail)){ const o=tail.split('.').map(Number);
      v=v.slice(0,v.lastIndexOf(':')+1)+((o[0]<<8)|o[1]).toString(16)+':'+((o[2]<<8)|o[3]).toString(16); }
  }
  const [l,r]=v.split('::');
  let parts;
  if(r===undefined) parts=v.split(':');
  else { const L=l?l.split(':'):[], R=r?r.split(':'):[];
    parts=[...L,...Array(Math.max(0,8-L.length-R.length)).fill('0'),...R]; }
  if(parts.length!==8||parts.some(x=>!/^[0-9a-f]{1,4}$/.test(x))) return null;
  return {groups:parts.map(x=>parseInt(x,16))};
}
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) { const [a,b,c]=ip.split('.').map(Number); return ipv4Private(a,b,c); }
  if (!net.isIPv6(ip)) return true; // fail closed
  const ex=expandIpv6(ip); if(!ex) return true;
  if(ex.mapped){ const [a,b,c]=ex.mapped.split('.').map(Number); return ipv4Private(a,b,c); }
  const g=ex.groups;
  if(g.every(x=>x===0)) return true; // ::
  if(g.slice(0,7).every(x=>x===0)&&g[7]===1) return true; // ::1
  if(g[0]===0xffff||(g.slice(0,5).every(x=>x===0)&&g[5]===0xffff)) // mapped hex form
    return ipv4Private(g[6]>>8,g[6]&255,g[7]>>8);
  if((g[0]&0xfe00)===0xfc00) return true; // fc00::/7 unique local
  if((g[0]&0xffc0)===0xfe80) return true; // fe80::/10 link local
  if((g[0]&0xff00)===0xff00) return true; // multicast
  if(g[0]===0x2001&&g[1]===0x0db8) return true; // documentation
  if(g[0]===0x0100&&g[1]===0&&g[2]===0&&g[3]===0) return true; // discard 100::/64 approx
  if(g[0]===0x2001&&g[1]===0) return true; // Teredo 2001::/32
  if(g[0]===0x2002) return true; // 6to4
  if(g[0]===0x0064&&g[1]===0xff9b) return true; // NAT64
  return false;
}
async function resolvePublic(u) {
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('blocked protocol');
  if (u.username || u.password) throw new Error('blocked credentials');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g,'');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) throw new Error('blocked host');
  if (net.isIP(host)) { if (isPrivateIp(host)) throw new Error('blocked private IP'); return [{address:host,family:net.isIP(host)}]; }
  const addrs = await dns.lookup(host, { all: true, verbatim: true });
  if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) throw new Error('blocked private IP');
  return addrs;
}
async function assertPublicUrl(u) { await resolvePublic(u); }
function fetchCapped(u, redirects = 0, ua = 'RajChatLinkPreview/1.0') {
  // DNS-rebinding safe: resolve+validate, then connect to the pinned IP.
  // Host header + TLS SNI/cert verification still use original hostname.
  return new Promise(async (resolve, reject) => {
    let addrs;
    try { addrs = await resolvePublic(u); } catch (e) { return reject(e); }
    const lib = u.protocol === 'https:' ? https : http;
    const pinned = addrs[0];
    const isHttps = u.protocol === 'https:';
    const req = lib.request({
      protocol: u.protocol, hostname: pinned.address, family: pinned.family,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search, method: 'GET', timeout: 5000,
      headers: { 'User-Agent': ua, Accept: 'text/html', Host: u.host },
      ...(isHttps && !net.isIP(u.hostname) ? { servername: u.hostname } : {}),
    }, resp => {
      if ([301, 302, 303, 307, 308].includes(resp.statusCode) && resp.headers.location) {
        resp.resume();
        if (redirects >= 3) return reject(new Error('too many redirects'));
        let next; try { next = new URL(resp.headers.location, u); }
        catch { return reject(new Error('blocked redirect')); }
        return resolve(fetchCapped(next, redirects + 1, ua));
      }
      if (!String(resp.headers['content-type'] || '').includes('text/html')) { resp.resume(); return reject(new Error('not html')); }
      let data = '', size = 0, done=false;
      resp.on('data', c => { size += c.length; if (size > 512 * 1024) { if(!done){done=true; req.destroy(); resolve(data);} } else data += c; });
      resp.on('end', () => { if(!done){done=true; resolve(data);} });
      resp.on('error', e => { if(!done){done=true; reject(e);} });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
    req.end();
  });
}
const previewCache = new Map();
function decodeEntities(s) {
  return s.replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; } })
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(Number(d)); } catch { return ''; } })
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
// Instagram reel/post/tv: /reel/<id>, /reels/<id>, /p/<id>, /tv/<id>,
// optionally prefixed with /<username>/. Share links carry ?igsh= junk.
function instagramInfo(u) {
  if (!/(^|\.)instagram\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/\/(reel|reels|p|tv)\/([\w-]+)/i);
  if (!m) return null;
  const kind = m[1].toLowerCase() === 'p' ? 'post' : 'reel';
  return { kind, id: m[2], embedUrl: `https://www.instagram.com/${kind === 'post' ? 'p' : 'reel'}/${m[2]}/embed/` };
}
function metaContent(html, prop) {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']*)["']`, 'i');
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${prop}["']`, 'i');
  const m = html.match(re) || html.match(re2);
  return m ? decodeEntities(m[1]).slice(0, 300) : '';
}
function youtubeId(u) {
  if (/(^|\.)youtube\.com$/i.test(u.hostname)) return u.searchParams.get('v') || (u.pathname.match(/\/(?:shorts|embed)\/([\w-]{6,})/) || [])[1] || null;
  if (u.hostname === 'youtu.be') return u.pathname.slice(1).split('/')[0] || null;
  return null;
}
async function linkPreview(rawUrl) {
  const u = new URL(rawUrl);
  await assertPublicUrl(u);
  if (previewCache.has(u.href)) return previewCache.get(u.href);
  const ig = instagramInfo(u);
  const out = { url: u.href, domain: u.hostname.replace(/^www\./, ''), title: '', description: '', image: '', youtubeId: youtubeId(u), instagram: ig ? ig.kind : null };
  // Instagram serves full og tags to link-preview crawlers; a generic UA
  // from a datacenter IP often gets a login wall with no og tags at all
  // (live bug 17 Dec: reel showed no preview). Use the crawler UA Meta
  // itself documents for previews, only for instagram.com hosts.
  const ua = ig ? 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)' : 'RajChatLinkPreview/1.0';
  try {
    const html = await fetchCapped(u, 0, ua);
    out.title = metaContent(html, 'og:title') || decodeEntities(((html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '')).trim().slice(0, 200);
    out.description = metaContent(html, 'og:description') || metaContent(html, 'description');
    const img = metaContent(html, 'og:image') || metaContent(html, 'og:image:secure_url') || metaContent(html, 'twitter:image');
    if (img) { try { const iu = new URL(img, u); await assertPublicUrl(iu); out.image = iu.href; } catch {} }
  } catch (e) { if (/blocked/.test(e.message)) throw e; }
  if (ig && (!out.image || !out.title || out.title === 'Instagram')) {
    // Second chance: the public embed page carries the cover image even
    // when the main page is login-walled. Same SSRF-pinned fetcher.
    try {
      const embed = await fetchCapped(new URL(ig.embedUrl), 0, ua);
      const m = embed.match(/class="[^"]*EmbeddedMediaImage[^"]*"[^>]*src="([^"]+)"/i)
        || embed.match(/src="(https:\/\/[^"]*cdninstagram\.com\/[^"]*t51\.71878[^"]*)"/i)
        || embed.match(/src="(https:\/\/[^"]*cdninstagram\.com\/[^"]*\.jpg[^"]*)"/i);
      if (m && !out.image) {
        const iu = new URL(decodeEntities(m[1]));
        await assertPublicUrl(iu); out.image = iu.href;
      }
      if (!out.title || out.title === 'Instagram') {
        const cap = embed.match(/class="[^"]*Caption[^"]*"[^>]*>([\s\S]{0,400}?)<\//i);
        if (cap) out.title = decodeEntities(cap[1].replace(/<[^>]+>/g, ' ')).trim().slice(0, 200);
      }
    } catch (e) { if (/blocked/.test(e.message)) throw e; }
  }
  if (ig) {
    // Graceful WhatsApp-style fallback: never a bare link, even if IG
    // blocks both fetches. Card still renders image/title/domain.
    if (!out.title || out.title === 'Instagram') out.title = ig.kind === 'reel' ? 'Instagram reel' : 'Instagram post';
    if (!out.description) out.description = 'Tap to view on Instagram';
  }
  if (!out.title) out.title = out.domain;
  previewCache.set(u.href, out);
  // Cache real previews 1h; image-less fallbacks only 5min so a transient
  // IG block does not pin a blank card for an hour.
  const t = setTimeout(() => previewCache.delete(u.href), out.image || out.youtubeId ? 3600e3 : 300e3);
  if (t.unref) t.unref();
  return out;
}
// ---------- GIPHY ----------
async function giphy(kind, q) {
  const key = process.env.GIPHY_API_KEY;
  if (!key) { const e = new Error('GIF search needs a free GIPHY API key — set GIPHY_API_KEY in .env (see README). Paste/drop GIF files and GIF links still work.'); e.code = 503; throw e; }
  const url = kind === 'search'
    ? `https://api.giphy.com/v1/gifs/search?api_key=${encodeURIComponent(key)}&q=${encodeURIComponent(q)}&limit=24&rating=pg-13`
    : `https://api.giphy.com/v1/gifs/trending?api_key=${encodeURIComponent(key)}&limit=24&rating=pg-13`;
  const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
  if (!r.ok) { const e = new Error('GIPHY request failed'); e.code = 502; throw e; }
  const data = await r.json();
  return (data.data || []).map(g => ({ id: g.id, title: String(g.title || 'GIF').slice(0, 120),
    url: g.images?.downsized_medium?.url || g.images?.original?.url,
    preview: g.images?.fixed_width_small?.url || g.images?.downsized_medium?.url }))
    .filter(g => g.url && isGifUrl(g.url));
}
// ---------- password change ----------
const PW_MIN = 8, PW_MAX = 128;
// In-memory attempt limiter (single-instance app). Change: 5 wrong
// current-password tries per user per 15 min. Login: 10 failures per
// user+IP per 15 min. Success clears the bucket. Passwords are never
// logged; only the fact of a change is.
const attemptBuckets = new Map();
function attemptLocked(key, max) {
  const b = attemptBuckets.get(key);
  if (!b) return 0;
  if (Date.now() - b.start > 15 * 60e3) { attemptBuckets.delete(key); return 0; }
  return b.fails >= max ? Math.ceil((b.start + 15 * 60e3 - Date.now()) / 1000) : 0;
}
function attemptFailed(key) {
  const now = Date.now(), b = attemptBuckets.get(key);
  if (!b || now - b.start > 15 * 60e3) attemptBuckets.set(key, { fails: 1, start: now });
  else b.fails++;
}
function clientIp(req) {
  // Behind Caddy (only ingress in prod) X-Forwarded-For is set by Caddy.
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket?.remoteAddress || 'unknown';
}
async function handleChangePassword(req, res) {
  const sess = parseSessionData(req);
  if (!sess) return json(res, 401, { error: 'not logged in' });
  const origin = req.headers.origin;
  if (origin && FRONTEND_ORIGINS.length && !FRONTEND_ORIGINS.includes(origin) &&
      origin !== `https://${req.headers.host}` && origin !== `http://${req.headers.host}`)
    return json(res, 403, { error: 'bad origin' });
  const user = sess.user, key = 'change:' + user;
  const retry = attemptLocked(key, 5);
  if (retry) return json(res, 429, { error: 'Too many attempts — try again later' }, { 'Retry-After': String(retry) });
  const body = await readBody(req);
  const current = String(body.currentPassword || '');
  const next = String(body.newPassword || '');
  const confirm = String(body.confirmPassword || '');
  if (!current || !verifyPassword(user, current)) {
    attemptFailed(key);
    return json(res, 401, { error: 'Current password is wrong' });
  }
  if (next.length < PW_MIN) return json(res, 400, { error: `New password must be at least ${PW_MIN} characters` });
  if (next.length > PW_MAX) return json(res, 400, { error: `New password must be at most ${PW_MAX} characters` });
  if (next !== confirm) return json(res, 400, { error: 'New passwords do not match' });
  if (next === current) return json(res, 400, { error: 'New password must differ from current password' });
  credSetStmt.run(user, hashPassword(next), Date.now()); // bumps session_version
  attemptBuckets.delete(key);
  // Revoke other devices: their cookies now fail the version gate, and
  // their live sockets are dropped here. The requesting session gets a
  // fresh cookie at the new version and keeps its socket (same jti).
  for (const sock of clients.get(user) || [])
    if (sock._jti !== sess.jti) sock.destroy();
    else sock._sessionVersion = sessionVersion(user); // kept session, new version
  console.log(`password changed for ${user}; other sessions revoked`);
  return json(res, 200, { ok: true },
    { 'Set-Cookie': `session=${signSession(user)}; ${cookieAttrs(30 * 86400)}` });
}
// ---------- HTTP ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.json': 'application/json' };
function json(res, code, obj, headers = {}) {
  if (res.headersSent) return;
  res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise(resolve => {
    let d = '', done = false;
    const finish = () => { if (done) return; done = true;
      try { const v = JSON.parse(d || '{}'); resolve(v && typeof v === 'object' ? v : {}); }
      catch { resolve({}); } };
    req.on('data', c => { d += c; if (d.length > 1e5) { d = ''; req.destroy(); finish(); } });
    req.on('end', finish); req.on('error', finish); req.on('aborted', finish);
  });
}
function iceServers() {
  const servers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (process.env.TURN_URL) servers.push({ urls: process.env.TURN_URL, username: process.env.TURN_USERNAME || undefined, credential: process.env.TURN_CREDENTIAL || undefined });
  return servers;
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  applyCors(req, res);
  if (req.method === 'OPTIONS') {
    if (req.headers.origin && FRONTEND_ORIGINS.includes(req.headers.origin)) {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Filename, Range');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
      res.setHeader('Access-Control-Max-Age', '86400');
      res.writeHead(204); return res.end();
    }
    res.writeHead(403); return res.end();
  }
  try {
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const { user, password } = await readBody(req);
      const u = String(user || '').toLowerCase();
      const loginKey = 'login:' + u + ':' + clientIp(req);
      const loginRetry = attemptLocked(loginKey, 10);
      if (loginRetry) return json(res, 429, { error: 'Too many attempts — try again later' }, { 'Retry-After': String(loginRetry) });
      if (!USERS[u] || !verifyPassword(u, String(password || ''))) {
        attemptFailed(loginKey);
        return json(res, 401, { error: 'Wrong user or password' });
      }
      attemptBuckets.delete(loginKey);
      return json(res, 200, { user: u, name: USERS[u].name, peers: USERS[u].peers, iceServers: iceServers(), e2eEnabled: process.env.E2E_ENABLED === '1' },
        { 'Set-Cookie': `session=${signSession(u)}; ${cookieAttrs(30 * 86400)}` });
    }
    if (url.pathname === '/api/change-password' && req.method === 'POST') return handleChangePassword(req, res);
    if (url.pathname === '/api/logout' && req.method === 'POST')
      return json(res, 200, { ok: true }, { 'Set-Cookie': `session=; ${cookieAttrs(0)}` });
    if (url.pathname === '/api/me') {
      const u = parseSession(req);
      return u ? json(res, 200, { user: u, name: USERS[u].name, peers: USERS[u].peers, iceServers: iceServers(), e2eEnabled: process.env.E2E_ENABLED === '1',
        peerNames: Object.fromEntries(USERS[u].peers.map(p => [p, USERS[p].name])) }) : json(res, 401, { error: 'not logged in' });
    }
    if (url.pathname === '/api/history') {
      const u = parseSession(req), peer = url.searchParams.get('peer') || '';
      if (!u || !USERS[u].peers.includes(peer)) return json(res, 401, { error: 'unauthorized' });
      const before = Number(url.searchParams.get('before') || 0) || Number.MAX_SAFE_INTEGER;
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 100) || 100));
      const rows = historyStmt.all(u, peer, peer, u, before, limit + 1);
      const hasMore = rows.length > limit;
      const messages = rows.slice(0, limit).reverse();
      const pinned = before === Number.MAX_SAFE_INTEGER ? pinnedStmt.all(u, peer, peer, u) : [];
      for (const m of [...messages, ...pinned])
        m.reply_quote = m.reply_to ? validReplyQuote(u, peer, m.reply_to) : null;
      attachReactions(messages); attachReactions(pinned);
      return json(res, 200, { messages, pinned, hasMore,
        nextBefore: messages.length ? messages[0].id : null });
    }
    if (url.pathname === '/api/upload' && req.method === 'POST') return handleUpload(req, res, url);
    if (url.pathname.startsWith('/api/media/')) return handleMedia(req, res, url.pathname.slice(11));
    if (url.pathname === '/api/link-preview' && req.method === 'POST') {
      if (!parseSession(req)) return json(res, 401, { error: 'unauthorized' });
      const { url: raw } = await readBody(req);
      try { return json(res, 200, await linkPreview(String(raw || ''))); }
      catch (e) { return json(res, /blocked/.test(e.message) ? 403 : 400, { error: e.message }); }
    }
    if (url.pathname === '/api/gif/trending' || url.pathname === '/api/gif/search') {
      if (!parseSession(req)) return json(res, 401, { error: 'unauthorized' });
      try { return json(res, 200, { gifs: await giphy(url.pathname.endsWith('search') ? 'search' : 'trending', String(url.searchParams.get('q') || '').slice(0, 80)) }); }
      catch (e) { return json(res, e.code || 502, { error: e.message }); }
    }
    if (url.pathname === '/api/e2e/keys' && req.method === 'POST') {
      const u = parseSession(req);
      if (!u) return json(res, 401, { error: 'unauthorized' });
      if (process.env.E2E_ENABLED !== '1') return json(res, 503, { error: 'e2e not enabled' });
      const body = await readBody(req);
      const deviceId = String(body.deviceId || '').slice(0, 64);
      const alg = String(body.alg || '');
      const jwk = body.publicJwk;
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(deviceId) || !['X25519','ECDH-P256'].includes(alg) ||
          !jwk || typeof jwk !== 'object' || jwk.d) return json(res, 400, { error: 'invalid device key' });
      const jwkStr = JSON.stringify(jwk);
      if (jwkStr.length > 2000) return json(res, 400, { error: 'invalid device key' });
      const fingerprint = crypto.createHash('sha256').update(alg + ':' + jwkStr).digest('hex').slice(0, 32);
      const now = Date.now();
      deviceKeyUpsert.run(u, deviceId, alg, jwkStr, fingerprint, now, now);
      return json(res, 200, { ok: true, fingerprint });
    }
    if (url.pathname === '/api/e2e/keys') {
      const u = parseSession(req), peer = url.searchParams.get('peer') || u;
      if (!u || (peer !== u && !USERS[u].peers.includes(peer))) return json(res, 401, { error: 'unauthorized' });
      if (process.env.E2E_ENABLED !== '1') return json(res, 200, { enabled: false, keys: [] });
      const keys = deviceKeysStmt.all(peer).map(r => ({ deviceId: r.device_id, alg: r.alg,
        publicJwk: JSON.parse(r.public_jwk), fingerprint: r.fingerprint, updated_at: r.updated_at }));
      return json(res, 200, { enabled: true, keys });
    }
    if (url.pathname === '/api/push/key') {
      if (!parseSession(req)) return json(res, 401, { error: 'unauthorized' });
      return json(res, 200, { enabled: pushEnabled, key: pushEnabled ? VAPID.publicKey : null });
    }
    if (url.pathname === '/api/push/subscribe' && req.method === 'POST') {
      const u = parseSession(req);
      if (!u) return json(res, 401, { error: 'unauthorized' });
      if (!pushEnabled) return json(res, 503, { error: 'push not configured on server' });
      const body = await readBody(req);
      const endpoint = String(body.endpoint || '');
      const p256dh = String(body.keys?.p256dh || ''), auth = String(body.keys?.auth || '');
      let ok = false;
      try { const eu = new URL(endpoint);
        const host = eu.hostname.toLowerCase();
        const pushHost = host === 'web.push.apple.com' || host.endsWith('.push.apple.com') ||
          host === 'fcm.googleapis.com' || host.endsWith('.googleapis.com') ||
          host.endsWith('.push.services.mozilla.com') || host === 'updates.push.services.mozilla.com' ||
          host.endsWith('.notify.windows.com') || host.endsWith('.push.microsoft.com');
        ok = eu.protocol === 'https:' && !eu.username && !eu.password &&
             (!eu.port || eu.port === '443') && pushHost &&
             Buffer.from(p256dh, 'base64url').length === 65 &&
             Buffer.from(auth, 'base64url').length >= 16;
      } catch {}
      if (!ok) return json(res, 400, { error: 'invalid push subscription' });
      const now = Date.now();
      pushUpsertStmt.run(endpoint, u, p256dh, auth, now, now);
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/push/unsubscribe' && req.method === 'POST') {
      const u = parseSession(req);
      if (!u) return json(res, 401, { error: 'unauthorized' });
      const body = await readBody(req);
      pushDeleteUserStmt.run(String(body.endpoint || ''), u);
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/healthz') return json(res, 200, { ok: true });
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const full = path.join(__dirname, 'public', path.normalize(file));
    if (!full.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(full) || fs.statSync(full).isDirectory())
      { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'Cache-Control': file === 'index.html' ? 'no-cache' : 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
    const st = fs.createReadStream(full);
    st.on('error', () => { if (!res.headersSent) { res.writeHead(500); res.end(); } else res.destroy(); });
    st.pipe(res);
  } catch (e) { json(res, 500, { error: 'server error' }); }
});
server.on('upgrade', (req, socket, head) => {
  // Browser WS always sends Origin. When FRONTEND_ORIGIN is configured,
  // only those origins (or same-host, for all-on-AWS mode) may upgrade.
  const origin = req.headers.origin;
  if (origin && FRONTEND_ORIGINS.length &&
      !FRONTEND_ORIGINS.includes(origin) &&
      origin !== `https://${req.headers.host}` && origin !== `http://${req.headers.host}`) {
    socket.destroy(); return;
  }
  const sess = parseSessionData(req);
  if (!sess || !req.headers['sec-websocket-key']) { socket.destroy(); return; }
  const user = sess.user;
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${wsAcceptKey(req.headers['sec-websocket-key'])}\r\n\r\n`);
  attachWs(socket, user, head, sess.jti);
});
server.listen(PORT, HOST, () => console.log(`Raj Chat on http://${HOST}:${PORT} db=${DB_PATH} uploads=${UPLOAD_DIR}`));
