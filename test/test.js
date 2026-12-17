'use strict';
/* End-to-end test: boots server on a test port with throwaway passwords,
   logs in Raj + Manya + Prakhar, checks WS message/ack/typing/seen/presence,
   tab isolation (Prakhar cannot message Manya), and history persistence. */
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 18099, BASE = `http://127.0.0.1:${PORT}`;
const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rajchat-')), 'test.db');
function hash(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt:${salt.toString('hex')}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
}
const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: dbPath,
  SESSION_SECRET: 'test-secret-test-secret-123456',
  RAJ_PASSWORD_HASH: hash('raj-test-pw'), PRAKHAR_PASSWORD_HASH: hash('prakhar-test-pw'),
  MANYA_PASSWORD_HASH: hash('manya-test-pw'), GIPHY_API_KEY: '',
  E2E_ENABLED: '1', FRONTEND_ORIGIN: 'https://zr9k.in', COOKIE_DOMAIN: '.zr9k.in', COOKIE_SAMESITE: 'Lax' };
delete env.GIPHY_API_KEY;
const pushLib = require('../push');
const testVapid = pushLib.generateVapidKeys();
env.VAPID_PUBLIC_KEY = testVapid.publicKey;
env.VAPID_PRIVATE_KEY = testVapid.privateKey;
env.VAPID_SUBJECT = 'mailto:test@example.com';

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); if (!cond) failures++; };
const wait = ms => new Promise(r => setTimeout(r, ms));

async function login(user, password) {
  const r = await fetch(BASE + '/api/login', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user, password }) });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  return { status: r.status, cookie, body: await r.json() };
}
function wsClient(cookie) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { Cookie: cookie } });
    const msgs = [], waiters = [];
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data); msgs.push(m);
      for (let i = waiters.length - 1; i >= 0; i--)
        if (waiters[i](m)) waiters.splice(i, 1);
    };
    ws.onerror = reject;
    ws.onopen = () => resolve({ ws, msgs,
      waitFor: (type, timeout = 3000, pred = () => true) => new Promise((res, rej) => {
        const found = msgs.find(m => m.type === type && pred(m));
        if (found) return res(found);
        const t = setTimeout(() => rej(new Error('timeout waiting ' + type)), timeout);
        waiters.push(m => { if (m.type === type && pred(m)) { clearTimeout(t); res(m); return true; } return false; });
      }),
      send: o => ws.send(JSON.stringify(o)) });
  });
}

(async () => {
  const server = spawn('node', ['server.js'], { cwd: path.join(__dirname, '..'), env });
  server.stdout.on('data', d => process.stdout.write('[server] ' + d));
  server.stderr.on('data', d => process.stderr.write('[server] ' + d));
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {}
      await wait(100);
    }
    check('healthz', (await fetch(BASE + '/healthz')).ok);
    // --- Web Push crypto unit checks (RFC 8291 Appendix A vector) ---
    const rfcSub = { endpoint: 'https://push.example.net/push/abc', keys: {
      p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      auth: 'BTBZMqHH6r4Tts7J_aSIgg' } };
    const rfcBody = pushLib.encryptPayload(rfcSub, 'When I grow up, I want to be a watermelon', {
      salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
      ephemeralPrivateKey: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url') });
    check('push RFC8291: body byte-exact vs RFC section 5 example',
      rfcBody.toString('base64url') ===
        'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
        'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
        'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
    const jwt = pushLib.vapidJwt(rfcSub.endpoint, 'mailto:test@example.com',
      testVapid.publicKey, testVapid.privateKey);
    const [jh, jp, js] = jwt.split('.');
    const vpub = Buffer.from(testVapid.publicKey, 'base64url');
    const vpubKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256',
      x: vpub.subarray(1, 33).toString('base64url'),
      y: vpub.subarray(33, 65).toString('base64url') }, format: 'jwk' });
    check('push VAPID JWT: ES256 verifies, aud=endpoint origin, sub set',
      crypto.verify('sha256', Buffer.from(jh + '.' + jp),
        { key: vpubKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(js, 'base64url')) &&
      JSON.parse(Buffer.from(jp, 'base64url')).aud === 'https://push.example.net' &&
      JSON.parse(Buffer.from(jh, 'base64url')).alg === 'ES256');
    // Apple: aud is exactly https://web.push.apple.com, JWT reused (Apple
    // says refresh at most hourly), Topic hashed to canonical 32-char
    // base64url (short topics like msg-manya get 400 BadWebPushTopic).
    const appleSub = { ...rfcSub, endpoint: 'https://web.push.apple.com/Qtoken123' };
    const ajwt1 = pushLib.vapidJwt(appleSub.endpoint, 'mailto:test@example.com',
      testVapid.publicKey, testVapid.privateKey);
    const ajwt2 = pushLib.vapidJwt(appleSub.endpoint, 'mailto:test@example.com',
      testVapid.publicKey, testVapid.privateKey);
    const aClaims = JSON.parse(Buffer.from(ajwt1.split('.')[1], 'base64url'));
    check('push Apple JWT: aud=web.push.apple.com, exp<24h, sub mailto, cached/reused',
      aClaims.aud === 'https://web.push.apple.com' &&
      aClaims.exp > Date.now() / 1000 && aClaims.exp < Date.now() / 1000 + 86400 &&
      aClaims.sub === 'mailto:test@example.com' && ajwt1 === ajwt2 &&
      JSON.parse(Buffer.from(ajwt1.split('.')[0], 'base64url')).typ === 'JWT');
    check('push Topic: hashed 32-char base64url, stable, distinct per topic',
      /^[A-Za-z0-9_-]{32}$/.test(pushLib.pushTopic('msg-manya')) &&
      pushLib.pushTopic('msg-manya') === pushLib.pushTopic('msg-manya') &&
      pushLib.pushTopic('msg-manya') !== pushLib.pushTopic('msg-prakhar') &&
      pushLib.pushTopic('') === null);
    let pushFetch = null;
    const realFetch = global.fetch;
    global.fetch = async (url, opts) => { pushFetch = { url, opts };
      return { status: 400, headers: { get: h => h === 'apns-id' ? 'test-apns-id' : null },
        text: async () => '{"reason":"BadWebPushTopic"}' }; };
    const sendRes = await pushLib.sendPush(appleSub, '{"title":"Raj"}',
      { ...testVapid, subject: 'mailto:test@example.com' }, { ttl: 86400, topic: 'msg-manya' });
    check('push send Apple: vapid t=/k=, aes128gcm, TTL/Urgency, hashed Topic, reason+apns-id surfaced',
      sendRes.status === 400 && sendRes.reason === 'BadWebPushTopic' &&
      sendRes.apnsId === 'test-apns-id' && sendRes.host === 'web.push.apple.com' &&
      pushFetch.opts.headers.Authorization.startsWith('vapid t=') &&
      pushFetch.opts.headers.Authorization.includes(', k=' + testVapid.publicKey) &&
      pushFetch.opts.headers['Content-Encoding'] === 'aes128gcm' &&
      pushFetch.opts.headers['Content-Type'] === 'application/octet-stream' &&
      pushFetch.opts.headers['Content-Length'] === String(pushFetch.opts.body.length) &&
      pushFetch.opts.headers.TTL === '86400' && pushFetch.opts.headers.Urgency === 'high' &&
      pushFetch.opts.headers.Topic === pushLib.pushTopic('msg-manya'));
    // Network failure: one retry, then success; persistent failure throws
    // with host + cause code only (no endpoint token / keys).
    let attempts = 0;
    global.fetch = async () => { attempts++;
      if (attempts === 1) { const e = new Error('fetch failed'); e.cause = { code: 'ECONNRESET' }; throw e; }
      return { status: 201, headers: { get: () => null }, text: async () => '' }; };
    const retryRes = await pushLib.sendPush(appleSub, '{"title":"Raj"}',
      { ...testVapid, subject: 'mailto:test@example.com' }, { retryDelayMs: 1 });
    check('push send: retries once on fetch failed, then 201', retryRes.status === 201 && attempts === 2);
    global.fetch = async () => { const e = new Error('fetch failed'); e.cause = { code: 'ENOTFOUND' }; throw e; };
    let fetchErr = null;
    try { await pushLib.sendPush(appleSub, '{"title":"Raj"}',
      { ...testVapid, subject: 'mailto:test@example.com' }, { retryDelayMs: 1 }); }
    catch (e) { fetchErr = e; }
    global.fetch = realFetch;
    check('push send: persistent fetch failure throws host+cause, no token/keys',
      !!fetchErr && fetchErr.message.includes('web.push.apple.com') &&
      fetchErr.message.includes('ENOTFOUND') && !fetchErr.message.includes('Qtoken123'));
    check('wrong password rejected', (await login('raj', 'nope')).status === 401);
    const raj = await login('raj', 'raj-test-pw');
    const manya = await login('manya', 'manya-test-pw');
    const prakhar = await login('prakhar', 'prakhar-test-pw');
    check('raj login + peers', raj.status === 200 && raj.body.peers.join() === 'prakhar,manya');
    check('manya peers only raj', manya.body.peers.join() === 'raj');
    check('prakhar peers only raj', prakhar.body.peers.join() === 'raj');

    const rajWs = await wsClient(raj.cookie);
    const manyaWs = await wsClient(manya.cookie);
    const prakharWs = await wsClient(prakhar.cookie);
    await rajWs.waitFor('hello'); await manyaWs.waitFor('hello');
    const pres = await rajWs.waitFor('presence', 3000, m => m.online.manya === true);
    check('presence shows manya online', pres.online.manya === true);

    const t0 = Date.now();
    rajWs.send({ type: 'send', to: 'manya', clientId: 'c1', text: 'hello manya' });
    const delivered = await manyaWs.waitFor('message');
    const latency = Date.now() - t0;
    check(`raj->manya delivered (${latency}ms)`, delivered.text === 'hello manya' && delivered.from === 'raj');
    const ack = await rajWs.waitFor('ack');
    check('raj got ack with id', ack.clientId === 'c1' && ack.id === delivered.id);

    manyaWs.send({ type: 'typing', to: 'raj', typing: true });
    check('typing indicator', (await rajWs.waitFor('typing')).from === 'manya');
    manyaWs.send({ type: 'seen', peer: 'raj', upToId: delivered.id });
    check('seen receipt', (await rajWs.waitFor('seen')).by === 'manya');

    // isolation: prakhar -> manya must be dropped
    prakharWs.send({ type: 'send', to: 'manya', clientId: 'x1', text: 'should not arrive' });
    await wait(400);
    check('prakhar cannot message manya', !manyaWs.msgs.some(m => m.text === 'should not arrive'));

    manyaWs.send({ type: 'send', to: 'raj', clientId: 'c2', text: 'hi raj' });
    await wait(300);
    const hist = await (await fetch(BASE + '/api/history?peer=manya',
      { headers: { Cookie: raj.cookie } })).json();
    check('history persisted (2 msgs)', hist.messages.length === 2 &&
      hist.messages[0].text === 'hello manya' && hist.messages[1].text === 'hi raj');
    check('seen_at persisted', !!hist.messages[0].seen_at);
    const forbidden = await fetch(BASE + '/api/history?peer=manya',
      { headers: { Cookie: prakhar.cookie } });
    check('prakhar history access to manya blocked', forbidden.status === 401);

    // --- idempotent resend (offline outbox retry after lost ack) ---
    const manyaBefore = manyaWs.msgs.filter(m => m.type === 'message').length;
    rajWs.send({ type: 'send', to: 'manya', clientId: 'c1', text: 'hello manya' });
    const dupAck = await rajWs.waitFor('ack', 3000, m => m.clientId === 'c1' && m.deduped);
    check('resend same clientId: deduped ack, original id', dupAck.id === delivered.id);
    await wait(300);
    check('resend same clientId: not re-delivered to recipient',
      manyaWs.msgs.filter(m => m.type === 'message').length === manyaBefore);
    const histDup = await (await fetch(BASE + '/api/history?peer=manya',
      { headers: { Cookie: raj.cookie } })).json();
    check('resend same clientId: no duplicate row in history',
      histDup.messages.filter(m => m.client_id === 'c1').length === 1);
    // Same clientId, different sender is a different message.
    manyaWs.send({ type: 'send', to: 'raj', clientId: 'c1', text: 'same id other sender' });
    const otherSender = await rajWs.waitFor('message', 3000, m => m.text === 'same id other sender');
    check('clientId scoped per sender', otherSender.clientId === 'c1' && otherSender.id !== delivered.id);
    // Client outbox wiring (static checks, same style as UI checks below).
    const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    check('outbox: persisted per user in localStorage',
      appSrc.includes("'zr9k-outbox-'") && appSrc.includes('outboxAdd('));
    check('outbox: flush on reconnect + ack removes + retry same clientId',
      appSrc.includes('outboxFlush(); // resend unacked') &&
      appSrc.includes('outboxRemove(String(m.clientId))') &&
      appSrc.includes('crypto.randomUUID'));
    check('sync-on-reconnect reloads active history',
      appSrc.includes('if (active) loadHistory(active);')); 

    // --- media upload: raj -> manya photo, isolation for prakhar ---
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const up = await fetch(BASE + '/api/upload?to=manya&clientId=up1', { method: 'POST',
      headers: { Cookie: raj.cookie, 'Content-Type': 'image/png', 'X-Filename': 'pic.png' }, body: png });
    const upBody = await up.json();
    check('photo upload ok', up.status === 200 && upBody.message.kind === 'image' && !!upBody.message.media_id);
    const mediaMsg = await manyaWs.waitFor('message', 3000, m => m.kind === 'image');
    check('photo delivered over WS', mediaMsg.media_id === upBody.message.media_id);
    const mediaUrl = BASE + '/api/media/' + upBody.message.media_id;
    const asManya = await fetch(mediaUrl, { headers: { Cookie: manya.cookie } });
    check('recipient can fetch media', asManya.status === 200 && (await asManya.arrayBuffer()).byteLength === png.length);
    const asPrakhar = await fetch(mediaUrl, { headers: { Cookie: prakhar.cookie } });
    check('third user blocked from media (403)', asPrakhar.status === 403);
    check('unauthenticated media blocked (401)', (await fetch(mediaUrl)).status === 401);
    const badMime = await fetch(BASE + '/api/upload?to=manya', { method: 'POST',
      headers: { Cookie: raj.cookie, 'Content-Type': 'application/x-msdownload' }, body: Buffer.from('MZ') });
    check('disallowed mime rejected (415)', badMime.status === 415);
    const isoUp = await fetch(BASE + '/api/upload?to=manya', { method: 'POST',
      headers: { Cookie: prakhar.cookie, 'Content-Type': 'image/png' }, body: png });
    check('prakhar cannot upload to manya (401)', isoUp.status === 401);
    const ranged = await fetch(mediaUrl, { headers: { Cookie: raj.cookie, Range: 'bytes=0-3' } });
    check('media range request (206, video seeking)', ranged.status === 206);

    // --- link preview SSRF protection ---
    for (const evil of ['http://127.0.0.1:8080/admin', 'http://localhost/admin', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.1/', 'file:///etc/passwd']) {
      const r = await fetch(BASE + '/api/link-preview', { method: 'POST',
        headers: { Cookie: raj.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ url: evil }) });
      check('SSRF blocked: ' + evil, r.status === 403 || r.status === 400);
    }
    check('link preview requires auth', (await fetch(BASE + '/api/link-preview', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://example.com' }) })).status === 401);

    // --- call signaling relay + isolation ---
    rajWs.send({ type: 'call', to: 'manya', kind: 'offer', video: true, callId: 'call1', sdp: { type: 'offer', sdp: 'fake-sdp' } });
    const offer = await manyaWs.waitFor('call', 3000, m => m.kind === 'offer');
    check('call offer relayed raj->manya', offer.from === 'raj' && offer.video === true && offer.sdp.sdp === 'fake-sdp');
    manyaWs.send({ type: 'call', to: 'raj', kind: 'answer', callId: 'call1', sdp: { type: 'answer', sdp: 'fake-answer' } });
    check('call answer relayed manya->raj', (await rajWs.waitFor('call', 3000, m => m.kind === 'answer')).from === 'manya');
    rajWs.send({ type: 'call', to: 'manya', kind: 'ice', callId: 'call1', candidate: { candidate: 'candidate:1' } });
    check('ICE candidate relayed', (await manyaWs.waitFor('call', 3000, m => m.kind === 'ice')).candidate.candidate === 'candidate:1');
    prakharWs.send({ type: 'call', to: 'manya', kind: 'offer', callId: 'evil', sdp: { type: 'offer', sdp: 'x' } });
    await wait(400);
    check('prakhar call to manya dropped (isolation)', !manyaWs.msgs.some(m => m.type === 'call' && m.from === 'prakhar'));
    rajWs.send({ type: 'call', to: 'manya', kind: 'end', callId: 'call1' });
    check('call end relayed', (await manyaWs.waitFor('call', 3000, m => m.kind === 'end')).from === 'raj');

    // --- GIF: no-key fallback + GIF URL message flow ---
    const gifNoKey = await fetch(BASE + '/api/gif/trending', { headers: { Cookie: raj.cookie } });
    const gifBody = await gifNoKey.json();
    check('GIF picker no-key graceful 503', gifNoKey.status === 503 && /GIPHY_API_KEY/.test(gifBody.error));
    rajWs.send({ type: 'send', to: 'manya', clientId: 'gif1', kind: 'gif', text: 'https://media.giphy.com/media/abc/giphy.gif' });
    const gifMsg = await manyaWs.waitFor('message', 3000, m => m.kind === 'gif');
    check('GIF URL message delivered as gif kind', gifMsg.text.includes('giphy.com'));
    // GIF file upload
    const gifUp = await fetch(BASE + '/api/upload?to=manya&clientId=gifup', { method: 'POST',
      headers: { Cookie: raj.cookie, 'Content-Type': 'image/gif', 'X-Filename': 'fun.gif' },
      body: Buffer.from('GIF89a123456') });
    check('GIF file upload ok (kind gif)', gifUp.status === 200 && (await gifUp.json()).message.kind === 'gif');


    // --- Instagram-style replies ---
    manyaWs.send({ type: 'send', to: 'raj', clientId: 'rep1', text: 'replying to hello', replyTo: delivered.id });
    const repMsg = await rajWs.waitFor('message', 3000, m => m.clientId === 'rep1');
    check('reply delivered with reply_to', repMsg.reply_to === delivered.id);
    check('reply quote snippet + original sender', repMsg.reply_quote?.text === 'hello manya' && repMsg.reply_quote?.sender === 'raj');
    const repAck = await manyaWs.waitFor('ack', 3000, m => m.clientId === 'rep1');
    check('reply ack carries reply_to + quote', repAck.reply_to === delivered.id && !!repAck.reply_quote);
    // reply to a photo: quote carries kind + media thumbnail reference
    rajWs.send({ type: 'send', to: 'manya', clientId: 'rep2', text: 'nice pic', replyTo: mediaMsg.id });
    const repPhoto = await manyaWs.waitFor('message', 3000, m => m.clientId === 'rep2');
    check('reply to photo quote kind/media', repPhoto.reply_quote?.kind === 'image' &&
      repPhoto.reply_quote?.media_id === mediaMsg.media_id && repPhoto.reply_quote?.text === 'Photo');
    // isolation: quoting a message from the OTHER conversation is stripped, no leak
    prakharWs.send({ type: 'send', to: 'raj', clientId: 'repEvil', text: 'sneaky quote', replyTo: delivered.id });
    const evil = await rajWs.waitFor('message', 3000, m => m.clientId === 'repEvil');
    check('cross-conversation quote stripped (prakhar)', evil.reply_to === null && evil.reply_quote === null);
    rajWs.send({ type: 'send', to: 'prakhar', clientId: 'repEvil2', text: 'wrong tab quote', replyTo: delivered.id });
    const evil2 = await prakharWs.waitFor('message', 3000, m => m.clientId === 'repEvil2');
    check('cross-conversation quote stripped (raj->prakhar)', evil2.reply_to === null && evil2.reply_quote === null);
    rajWs.send({ type: 'send', to: 'manya', clientId: 'repBogus', text: 'bogus id', replyTo: 999999 });
    const bogus = await manyaWs.waitFor('message', 3000, m => m.clientId === 'repBogus');
    check('nonexistent reply_to stripped', bogus.reply_to === null && bogus.reply_quote === null);
    // media upload as a reply
    const upReply = await fetch(BASE + '/api/upload?to=manya&clientId=uprep&replyTo=' + delivered.id, { method: 'POST',
      headers: { Cookie: raj.cookie, 'Content-Type': 'image/png', 'X-Filename': 'r.png' }, body: png });
    const upReplyBody = await upReply.json();
    check('photo upload reply carries quote', upReply.status === 200 &&
      upReplyBody.message.reply_to === delivered.id && upReplyBody.message.reply_quote?.text === 'hello manya');
    // history payload includes reply_to + quoted snippet
    const hist2 = await (await fetch(BASE + '/api/history?peer=manya',
      { headers: { Cookie: raj.cookie } })).json();
    const histReply = hist2.messages.find(m => m.text === 'replying to hello');
    check('history reply_to + quote persisted', histReply?.reply_to === delivered.id &&
      histReply?.reply_quote?.text === 'hello manya' && histReply?.reply_quote?.sender === 'raj');
    const histPhotoReply = hist2.messages.find(m => m.text === 'nice pic');
    check('history photo-reply quote persisted', histPhotoReply?.reply_quote?.kind === 'image');

    // --- iMessage-style timestamps (static UI checks) ---
    const appJs = await (await fetch(BASE + '/app.js')).text();
    const css = await (await fetch(BASE + '/styles.css')).text();
    check('timestamp swipe-left gesture present', appJs.includes('initTimestampGesture') && appJs.includes('animateReveal(0)') && appJs.includes("drag.mode = dx < 0 ? 'reveal'"));
    check('tap/click/hold/hover do NOT reveal timestamp, swipe-left only',
      !appJs.includes('show-full') && !appJs.includes('full-ts') && !appJs.includes('fmtFull') &&
      !appJs.includes('holdTimer') && !appJs.includes('hoverReveal') &&
      !css.includes('.full-ts') && !css.includes('show-full'));
    check('date separators present', appJs.includes('maybeDateSeparator') && css.includes('.date-sep'));
    check('hidden right timestamp column', css.includes('--reveal') && css.includes('opacity:var(--ts-opacity)'));
    check('history carries created_at for timestamps', hist.messages.every(m => !!m.created_at));
    // --- Instagram reply UI (static checks) ---
    const html = await (await fetch(BASE + '/')).text();
    check('composer reply preview bar present', html.includes('id="replyBar"') && html.includes('id="replyCancel"'));
    check('swipe-right reply gesture present', appJs.includes("'reply'") && appJs.includes('replyArmed') && appJs.includes('startReply'));
    check('reply send does not auto-scroll (stay at level)', appJs.includes('scrollAfterSend(!!reply, wasAtBottom)'));
    check('dim transparent quote block styled', css.includes('.quote{') && css.includes('opacity:.72'));
    check('tap quote jumps to original', appJs.includes('jumpToOriginal') && appJs.includes('reply-flash'));
    check('hover reply button + double-click (laptop)', appJs.includes('reply-btn') && appJs.includes('dblclick'));
    check('swipe-right reply icon is clean SVG arrow, no emoji/text arrow',
      appJs.includes('REPLY_SVG') && appJs.includes('rIcon.innerHTML = REPLY_SVG') &&
      appJs.includes('stroke="currentColor"') && !appJs.includes('↩') &&
      css.includes('.reply-icon svg{width:18px;height:18px'));
    // --- split deploy: CORS, cookie scope, runtime config ---
    const pre = await fetch(BASE + '/api/login', { method: 'OPTIONS',
      headers: { Origin: 'https://zr9k.in', 'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type' } });
    check('CORS preflight allowed origin (204 + credentials)', pre.status === 204 &&
      pre.headers.get('access-control-allow-origin') === 'https://zr9k.in' &&
      pre.headers.get('access-control-allow-credentials') === 'true');
    const preBad = await fetch(BASE + '/api/login', { method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
    check('CORS preflight foreign origin blocked (403)', preBad.status === 403 &&
      !preBad.headers.get('access-control-allow-origin'));
    const corsGet = await fetch(BASE + '/healthz', { headers: { Origin: 'https://zr9k.in' } });
    check('CORS headers on API response for frontend origin',
      corsGet.headers.get('access-control-allow-origin') === 'https://zr9k.in');
    const loginRaw = await fetch(BASE + '/api/login', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://zr9k.in' },
      body: JSON.stringify({ user: 'raj', password: 'raj-test-pw' }) });
    const setCookie = loginRaw.headers.get('set-cookie') || '';
    check('session cookie scoped Domain=.zr9k.in SameSite=Lax',
      setCookie.includes('Domain=.zr9k.in') && setCookie.includes('SameSite=Lax') && setCookie.includes('HttpOnly'));
    const configJs = await (await fetch(BASE + '/config.js')).text();
    check('runtime config auto-points zr9k.in at api.zr9k.in',
      configJs.includes('https://api.zr9k.in') && configJs.includes('wss://api.zr9k.in'));
    check('frontend uses API_BASE/WS_BASE + credentials include',
      appJs.includes('API_BASE') && appJs.includes('WS_BASE') && appJs.includes("credentials: 'include'") &&
      appJs.includes('xhr.withCredentials = true'));
    const vercel = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'vercel.json'), 'utf8'));
    check('vercel.json serves public/ statically', vercel.outputDirectory === 'public');

    // --- live latency: ping/pong + pill UI ---
    rajWs.send({ type: 'ping', t: 12345 });
    const pong = await rajWs.waitFor('pong', 3000, m => m.t === 12345);
    check('ping -> pong echoes t + serverTime', pong.t === 12345 && typeof pong.serverTime === 'number' && Math.abs(Date.now() - pong.serverTime) < 5000);
    check('latency pill in header', html.includes('id="latencyPill"') && css.includes('.latency-pill.good') && css.includes('.latency-pill.ok') && css.includes('.latency-pill.bad'));
    check('client ping every 2s, median of last 5', appJs.includes('setInterval(ping, 2000)') && appJs.includes('rttSamples') && appJs.includes('median < 80') && appJs.includes('median < 150'));
    check('ack latency in message meta briefly', appJs.includes('Delivered · ${ackLatency.ms}ms') && appJs.includes('sentAt'));
    check('status monotonic: only last outgoing shows Delivered/Seen/Sending',
      appJs.includes('function refreshOutgoingStatus()') &&
      appJs.includes("if (row !== last) { meta.textContent = ''; continue; }") &&
      appJs.includes("row.dataset.status = m.seen_at ? 'seen' : m.id ? 'delivered' : 'sending'") &&
      !appJs.includes("meta.textContent = mine ?"));
    check('seen event marks dataset, label refreshed on last only',
      appJs.includes("row.dataset.status = 'seen'") &&
      appJs.includes('Seen only on last outgoing'));
    check('ack latency briefly on last outgoing only',
      appJs.includes('ackLatency') && appJs.includes('ackLatency.clientId === row.dataset.clientId') &&
      appJs.includes('setTimeout(refreshOutgoingStatus, 4000)'));
    // --- mobile responsiveness (static checks) ---
    check('viewport meta viewport-fit=cover', html.includes('width=device-width,initial-scale=1,viewport-fit=cover'));
    check('hidden panes actually hidden (no display override)', css.includes('[hidden]{display:none!important}'));
    check('100dvh + visualViewport keyboard height', css.includes('100dvh') && css.includes('--app-height') && appJs.includes('visualViewport') && appJs.includes('syncAppHeight'));
    check('no horizontal overflow guards', css.includes('overflow-x:hidden') && css.includes('min-width:0') && css.includes('max-width:100%'));
    check('mobile single pane + back button', css.includes('@media(max-width:760px)') && css.includes('#app.chat-open #chatPane{display:flex}') && css.includes('#backBtn{display:block}'));
    check('composer safe-area + 44px targets + 16px input', css.includes('env(safe-area-inset-bottom)') && css.includes('#send{width:44px;height:44px}') && css.includes('#input{font-size:16px'));
    check('header pill/call fit + gif sheet + call wrap', css.includes('.latency-pill{font-size:10px') && css.includes('grid-template-columns:repeat(3,minmax(0,1fr))') && css.includes('#callControls{flex-wrap:wrap') || css.includes('flex-wrap:wrap'));
    // --- mobile UX overhaul + latency flicker fix (static checks) ---
    check('latency never 0ms: <1ms samples ignored, clamped min 1',
      appJs.includes('if (!(rtt >= 1)') && appJs.includes('Math.max(1, Math.round') &&
      !appJs.includes('Math.max(0, performance.now()'));
    check('latency seq-matched, stale/duplicate pong ignored, last-good kept',
      appJs.includes('pendingPings') && appJs.includes('lastGoodMs') &&
      appJs.includes("classList.add('stale')") && !appJs.includes("rttSamples.length = 0"));
    rajWs.send({ type: 'ping', t: 999, seq: 4242 });
    const pong2 = await rajWs.waitFor('pong', 3000, m => m.seq === 4242);
    check('pong echoes seq for matching', pong2.seq === 4242 && pong2.t === 999);
    check('touch: manipulation, no tap highlight, active states',
      css.includes('touch-action:manipulation') && css.includes('-webkit-tap-highlight-color:transparent') &&
      css.includes('button:active'));
    check('composer sole text field v19 (accessory bar best attempt)',
      html.includes('contenteditable="plaintext-only"') && !html.includes('role="textbox"') &&
      !html.includes('id="input" class="is-empty" contenteditable="plaintext-only" aria-label="Message" data-placeholder="Message" enterkeyhint') && !html.includes('<textarea') && !html.includes('<form') &&
      html.includes('id="gifSearch" placeholder="Search GIFs" autocomplete="off" disabled tabindex="-1"') &&
      appJs.includes("$('#login').remove()") && appJs.includes('function setField'));
    check('composer placeholder + auto-grow cap + send disabled state',
      html.includes('data-placeholder="Message"') &&
      css.includes('#input.is-empty::before{content:attr(data-placeholder)') &&
      css.includes('max-height:120px') && css.includes('white-space:pre-wrap') &&
      appJs.includes('syncComposer') && appJs.includes("$('#send').disabled") &&
      css.includes('#send:disabled'));
    check('composer plain text only: plaintext-only + plain paste, no rich HTML',
      appJs.includes("inputEl.contentEditable = 'plaintext-only'") &&
      appJs.includes("getData('text/plain')") && appJs.includes('insertPlainText') &&
      appJs.includes("e.inputType.startsWith('format')"));
    check('composer Enter: desktop sends, phone newline, IME composition safe',
      appJs.includes("e.key === 'Enter' && !e.shiftKey && !e.isComposing") &&
      appJs.includes('window.innerWidth > 760') &&
      !appJs.includes('enterKeyHint'));
    check('composer send click + keyboard stays up (mousedown no blur, refocus)',
      appJs.includes("$('#send').addEventListener('click', submitComposer)") &&
      appJs.includes("$('#send').addEventListener('mousedown'") &&
      appJs.includes('function focusComposer()') &&
      appJs.includes('focusComposer(); // keep keyboard up'));
    check('composer reply focus + file paste still uploads (not inserted)',
      appJs.includes('focusComposer(); // opens keyboard on phone') &&
      appJs.includes("items.some(i => i.kind === 'file')"));
    check('fast tab switch history cache + previews + empty/loading states',
      appJs.includes('historyCache') && appJs.includes('tab-preview') &&
      appJs.includes('empty-state') && appJs.includes('loading-state') && css.includes('.spinner'));
    check('header avatar + compact mobile header + stale pill style',
      html.includes('id="headAvatar"') && css.includes('.head-avatar') && css.includes('.latency-pill.stale'));
    check('gesture diagonal tolerance ~50deg, low threshold, scroll only if clearly vertical',
      appJs.includes('Math.abs(dx) > 8') && appJs.includes('Math.abs(dy) * 0.84') &&
      appJs.includes('Math.abs(dy) > 18') && appJs.includes('Math.abs(dx) * 1.5') &&
      css.includes('.row{touch-action:pan-y}'));
    check('swipe reveal/reply proportional, no threshold jump',
      appJs.includes('setReveal(Math.max(0, -dx - 6))') &&
      appJs.includes('(dx - 6) * 0.72') && appJs.includes('drag.dx >= 48'));
    check('PWA standalone + interactive-widget viewport',
      html.includes('interactive-widget=resizes-content') && html.includes('mobile-web-app-capable'));
    // --- iOS keyboard: composer-at-top bug (visualViewport offset) ---
    check('iOS kb: app translated by visualViewport.offsetTop',
      appJs.includes("setProperty('--app-offset'") && appJs.includes('vv.offsetTop') &&
      css.includes('transform:translateY(var(--app-offset,0px))'));
    check('iOS kb: visualViewport scroll listener (pan without resize)',
      appJs.includes("visualViewport.addEventListener('scroll', syncAppHeight)") &&
      appJs.includes("visualViewport.addEventListener('resize', syncAppHeight)"));
    check('iOS kb: body full height, #app/#login visual-viewport sized only kb-open',
      css.includes('html,body{height:100%}') &&
      css.includes('.kb-open #login,.kb-open #app{height:var(--app-height,100dvh);'));
    check('iOS kb: kb-open drops double safe-area padding',
      appJs.includes("classList.toggle('kb-open'") && css.includes('.kb-open #composer{padding-bottom:6px}'));
    // --- gap under composer (keyboard open + closed) ---
    check('gap: kb-open from shrink vs max height seen, not innerHeight (iOS shrinks it too)',
      appJs.includes('maxAppH - h > 140') && appJs.includes('if (h > maxAppH) maxAppH = h') &&
      !appJs.includes('window.innerHeight - h > 80'));
    check('composer not cut: keyboard closed app is 100dvh visible height, no 100lvh overshoot',
      css.includes('#login,#app{height:100vh;height:100dvh;') && !css.includes('100lvh{') && !/height:100lvh/.test(css));
    check('kb-open header keeps status-bar safe-area (no overlap with time)',
      css.includes('.kb-open header{padding-top:calc(6px + env(safe-area-inset-top))}'));
    check('SW never stale: updateViaCache none + forced update check',
      appJs.includes("updateViaCache: 'none'") && appJs.includes('r.update()'));
    check('gap: composer bottom padding is safe-area only, no stacked extra',
      css.includes('#composer{padding-bottom:max(8px,env(safe-area-inset-bottom))}') &&
      !css.includes('padding-bottom:calc(8px + env(safe-area-inset-bottom))') &&
      !css.includes('padding-bottom:calc(6px + env(safe-area-inset-bottom))'));
    const swJs = await (await fetch(BASE + '/sw.js')).text();
    check('cache bust: SW version + asset ?v=28 so phone gets new CSS/JS',
      swJs.includes("VERSION = 'zr9k-v28'") && swJs.includes('skipWaiting') &&
      html.includes('/styles.css?v=28') && html.includes('/app.js?v=28') && html.includes('/config.js?v=28'));
    check('v24 composer cut: standalone height exactly 100%/100dvh, NO safe-area-top added to any height (v22/v23 overshot ~59px, composer/footer sliver)',
      css.includes('@media(display-mode:standalone)') &&
      css.includes('body,#login,#app{height:100%;height:100dvh}') &&
      css.includes('#callOverlay,#lightbox,#pwOverlay,#msgMenuBackdrop{height:100%;height:100dvh}') &&
      !css.includes('calc(100% + env(safe-area-inset-top))') &&
      css.includes('.kb-open #login,.kb-open #app{height:var(--app-height,100dvh)}') &&
      css.includes('#login,#app{height:100vh;height:100dvh;'));
    check('v25 quote no overlap: positive 3px gap, no negative quote margin, same-side alignment me/them',
      css.includes('.quote{display:flex;align-items:center;gap:8px;max-width:100%;margin:0 4px 3px;') &&
      !/\.quote\{[^}]*margin:[^;}]*-\d/.test(css) &&
      css.includes('.row.them .quote{align-self:flex-start}') &&
      css.includes('.row.me .quote{align-self:flex-end;'));
    check('v24 safe-area once: header top inset padding once, composer bottom inset via max() not stacked',
      css.includes('header{padding-top:calc(6px + env(safe-area-inset-top))') &&
      css.includes('#composer{padding-bottom:max(8px,env(safe-area-inset-bottom))}') &&
      !css.includes('padding-bottom:calc(env(safe-area-inset-bottom)'));
    check('v20 gap: messages bottom padding minimal 8px',
      css.includes('scrollbar-width:none;padding-bottom:8px}'));
    check('v20 kb pin: stickBottom tracked pre-resize, pin only if stuck, no yank reading history',
      appJs.includes('let stickBottom = true') &&
      appJs.includes('stickBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 90') &&
      appJs.includes('function pinIfStuck()') &&
      appJs.includes('if (resized) {') && appJs.includes('setTimeout(pinIfStuck, 340)') &&
      !appJs.includes('el.clientHeight < 260'));
    check('v20 typing: stop on send/blur/switch/hide/empty, false to original peer',
      appJs.includes('function stopTyping()') && appJs.includes('typingPeer') &&
      appJs.includes("inputEl.addEventListener('blur', () => { saveDraft(); stopTyping(); })") &&
      appJs.includes('if (!composerText().trim()) { stopTyping(); return; }'));
    check('v20 typing: receiver + server expiry 4s, clear on message/disconnect',
      appJs.includes('typingHideTimer = setTimeout(hideTyping, 4000)') &&
      appJs.includes('if (m.from === active) hideTyping()'));
    check('push frontend: banner + permission + subscribe flow + SW handlers',
      html.includes('id="pushBanner"') && html.includes('id="pushBtn"') &&
      appJs.includes('Notification.requestPermission()') &&
      appJs.includes("pushManager.subscribe") && appJs.includes("api('/api/push/key')") &&
      appJs.includes("api('/api/push/subscribe')") &&
      appJs.includes('Add to Home Screen to enable notifications') &&
      swJs.includes("addEventListener('push'") &&
      swJs.includes("addEventListener('notificationclick'") &&
      swJs.includes('showNotification') && swJs.includes("visibilityState === 'visible'"));
    // --- banner collapse fix: unique tag/Topic per message, renotify ---
    const serverJs = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    check('push: unique tag+Topic per message (msg-<sender>-<id>), renotify, urgency high',
      serverJs.includes('const pushTag = `msg-${sender}-${out.id}`') &&
      serverJs.includes('tag: pushTag, renotify: true') &&
      serverJs.includes("{ ttl: 86400, urgency: 'high', topic: pushTag }") &&
      !serverJs.includes("tag: 'msg-' + sender") &&
      !serverJs.includes("topic: 'msg-' + sender"));
    check('push: unique tag+Topic per call, renotify, urgency high',
      serverJs.includes("'call-' + user + '-'") &&
      serverJs.includes('tag: callTag, renotify: true') &&
      serverJs.includes("{ ttl: 60, urgency: 'high', topic: callTag }") &&
      !serverJs.includes("tag: 'call-' + user,"));
    check('push SW: renotify + unique fallback tag (no constant collapse tag)',
      swJs.includes('renotify: d.renotify !== false') &&
      swJs.includes("'raj-chat-' + Date.now()") &&
      !swJs.includes("tag: d.tag || 'raj-chat'"));
    check('push latency: hidden reported at once, stale window 3.5s',
      appJs.includes("type: 'visibility'") && appJs.includes('pagehide') &&
      serverJs.includes('socket._hidden = !msg.visible') &&
      serverJs.includes('!sock._hidden') &&
      serverJs.includes('ONLINE_STALE_MS = 3500'));
    manyaWs.send({ type: 'visibility', visible: false });
    manyaWs.send({ type: 'visibility', visible: true });
    rajWs.send({ type: 'send', to: 'manya', clientId: 'vis1', text: 'after visibility' });
    const visMsg = await manyaWs.waitFor('message', 3000, m => m.clientId === 'vis1');
    check('visibility msgs handled, messaging unaffected', visMsg.text === 'after visibility');
    // --- long-press menu backend: pin/unpin + delete-for-everyone ---
    rajWs.send({ type: 'send', to: 'manya', clientId: 'pin1', text: 'pin me please' });
    const pinMsg = await manyaWs.waitFor('message', 3000, m => m.clientId === 'pin1');
    await rajWs.waitFor('ack', 3000, m => m.clientId === 'pin1');
    manyaWs.send({ type: 'pin', id: pinMsg.id, pinned: true });
    const pinEv = await rajWs.waitFor('pin', 3000, m => m.id === pinMsg.id && m.pinned === true);
    check('pin syncs to peer with pinned_at/by', !!pinEv.pinned_at && pinEv.pinned_by === 'manya');
    const histPin = await (await fetch(BASE + '/api/history?peer=manya', { headers: { Cookie: raj.cookie } })).json();
    check('history carries pinned list + pinned_at',
      histPin.pinned?.some(m => m.id === pinMsg.id) &&
      histPin.messages.find(m => m.id === pinMsg.id)?.pinned_at > 0);
    // isolation: prakhar cannot pin a raj<->manya message
    prakharWs.send({ type: 'pin', id: pinMsg.id, pinned: false });
    await wait(350);
    check('third user cannot pin/unpin others message',
      !rajWs.msgs.some(m => m.type === 'pin' && m.by === 'prakhar'));
    manyaWs.send({ type: 'pin', id: pinMsg.id, pinned: false });
    await rajWs.waitFor('pin', 3000, m => m.id === pinMsg.id && m.pinned === false);
    const histUnpin = await (await fetch(BASE + '/api/history?peer=manya', { headers: { Cookie: raj.cookie } })).json();
    check('unpin clears pinned list', !histUnpin.pinned?.some(m => m.id === pinMsg.id));
    // delete: peer cannot delete raj's message, sender can (for everyone)
    manyaWs.send({ type: 'delete', id: pinMsg.id });
    await wait(350);
    check('peer cannot delete sender message',
      !rajWs.msgs.some(m => m.type === 'delete' && m.id === pinMsg.id));
    rajWs.send({ type: 'delete', id: pinMsg.id });
    const delEv = await manyaWs.waitFor('delete', 3000, m => m.id === pinMsg.id);
    check('delete syncs to peer', delEv.by === 'raj');
    const histDel = await (await fetch(BASE + '/api/history?peer=raj', { headers: { Cookie: manya.cookie } })).json();
    check('deleted message gone from history + pinned',
      !histDel.messages.some(m => m.id === pinMsg.id) &&
      !histDel.pinned?.some(m => m.id === pinMsg.id));
    check('long-press menu UI: Pin/Delete red dustbin SVG + pin SVG, backdrop blur',
      appJs.includes('showMsgMenu') && appJs.includes('TRASH_SVG') && appJs.includes('PIN_SVG') &&
      appJs.includes("addItem('Delete', TRASH_SVG, 'danger'") &&
      css.includes('.msg-menu-item.danger{color:#ff3b30}') &&
      css.includes('#msgMenuBackdrop') && css.includes('backdrop-filter:blur(7px)'));
    check('menu leaves composer put: no focus/blur in menu, pointerdown preventDefault',
      appJs.includes('Composer stays exactly where it is') &&
      appJs.includes("msgMenuBackdrop.addEventListener('pointerdown'") &&
      !/function showMsgMenu[\s\S]*?focusComposer\(\)/.test(appJs.slice(appJs.indexOf('function showMsgMenu'), appJs.indexOf('// ----- iMessage-style'))));
    check('hold 450ms opens menu, move cancels, no text selection/callout',
      appJs.includes('}, 450);') && appJs.includes('cancelMenuTimer()') &&
      appJs.includes('removeAllRanges()') &&
      css.includes('-webkit-touch-callout:none') && css.includes('user-select:none'));
    check('pinned banner: jump + unpin, tap outside closes menu',
      html.includes('id="pinnedBar"') && html.includes('id="pinnedUnpin"') &&
      appJs.includes('renderPinned') && appJs.includes('jumpToOriginal(m.id)') &&
      appJs.includes('if (e.target === msgMenuBackdrop) closeMsgMenu()'));

    // --- v28 reactions: toggle, replace, isolation, history ---
    rajWs.send({ type: 'send', to: 'manya', clientId: 'react1', text: 'react to me' });
    const reactMsg = await manyaWs.waitFor('message', 3000, m => m.clientId === 'react1');
    await rajWs.waitFor('ack', 3000, m => m.clientId === 'react1');
    manyaWs.send({ type: 'react', id: reactMsg.id, emoji: '\u2764\uFE0F' });
    const reactEv = await rajWs.waitFor('reaction', 3000, m => m.id === reactMsg.id);
    check('reaction syncs to peer', reactEv.by === 'manya' &&
      reactEv.reactions.length === 1 && reactEv.reactions[0].user === 'manya');
    rajWs.send({ type: 'react', id: reactMsg.id, emoji: '\u2764\uFE0F' });
    const reactEv2 = await manyaWs.waitFor('reaction', 3000,
      m => m.id === reactMsg.id && m.reactions.length === 2);
    check('both users can react same emoji', reactEv2.reactions.length === 2);
    manyaWs.send({ type: 'react', id: reactMsg.id, emoji: '\u{1F602}' });
    const reactEv3 = await rajWs.waitFor('reaction', 3000,
      m => m.id === reactMsg.id && m.by === 'manya' && m.reactions.some(x => x.user === 'manya' && x.emoji === '\u{1F602}'));
    check('different emoji replaces own reaction (one per user)',
      reactEv3.reactions.filter(x => x.user === 'manya').length === 1 && reactEv3.reactions.length === 2);
    manyaWs.send({ type: 'react', id: reactMsg.id, emoji: '\u{1F602}' });
    const reactEv4 = await rajWs.waitFor('reaction', 3000,
      m => m.id === reactMsg.id && m.by === 'manya' && !m.reactions.some(x => x.user === 'manya'));
    check('same emoji again toggles off', reactEv4.reactions.length === 1);
    prakharWs.send({ type: 'react', id: reactMsg.id, emoji: '\u{1F44D}' });
    manyaWs.send({ type: 'react', id: reactMsg.id, emoji: 'not-an-emoji' });
    await wait(350);
    check('third user + invalid emoji reactions dropped',
      !rajWs.msgs.some(m => m.type === 'reaction' && m.by === 'prakhar') &&
      !rajWs.msgs.some(m => m.type === 'reaction' && m.reactions?.some(x => x.emoji === 'not-an-emoji')));
    const histReact = await (await fetch(BASE + '/api/history?peer=manya', { headers: { Cookie: raj.cookie } })).json();
    check('history carries reactions', histReact.messages.find(m => m.id === reactMsg.id)?.reactions?.length === 1);
    check('reaction UI: menu emoji row + badge + WS handler',
      appJs.includes('msg-menu-reactions') && appJs.includes('function reactTo') &&
      appJs.includes("m.type === 'reaction'") && css.includes('.reaction-badge'));
    // --- v28 drafts + instagram preview (static + fallback shape) ---
    check('draft v28: save on input/back/hide, per me+peer localStorage, clear on send',
      appJs.includes("draftKey(peer)") && appJs.includes('localStorage.setItem(draftKey(active), text)') &&
      appJs.includes("$('#backBtn').onclick = () => { saveDraft(true);") &&
      appJs.includes('clearDraft(active)') && appJs.includes('draftGuardUntil') &&
      appJs.includes("'Draft: '"));
    check('instagram preview: reel/p parse, crawler UA, embed fallback, graceful card',
      serverJs.includes('function instagramInfo') && serverJs.includes('facebookexternalhit/1.1') &&
      serverJs.includes('/embed/') && serverJs.includes("'Instagram reel'") &&
      appJs.includes('ig-card') && appJs.includes('lc-play') && css.includes('.link-card.ig-card'));
    check('link preview entities: numeric/hex decoded (IG og:title)',
      serverJs.includes('fromCodePoint(parseInt(h, 16))'));

    // --- push subscription API + offline message push attempt ---
    const pushKeyRes = await fetch(BASE + '/api/push/key', { headers: { Cookie: manya.cookie } });
    const pushKey = await pushKeyRes.json();
    check('push key endpoint: enabled + public key, auth required',
      pushKeyRes.status === 200 && pushKey.enabled === true &&
      pushKey.key === testVapid.publicKey &&
      (await fetch(BASE + '/api/push/key')).status === 401);
    const fakeSub = { endpoint: 'https://web.push.apple.com/sub/manya-1',
      keys: { p256dh: rfcSub.keys.p256dh, auth: rfcSub.keys.auth } };
    const subRes = await fetch(BASE + '/api/push/subscribe', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: manya.cookie },
      body: JSON.stringify(fakeSub) });
    check('push subscribe: stored for user', subRes.status === 200);
    check('push subscribe: invalid endpoint/keys rejected, unauth rejected',
      (await fetch(BASE + '/api/push/subscribe', { method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: manya.cookie },
        body: JSON.stringify({ endpoint: 'http://push.example.net/x', keys: fakeSub.keys }) })).status === 400 &&
      (await fetch(BASE + '/api/push/subscribe', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fakeSub) })).status === 401);
    manyaWs.ws.close(); await wait(300); // manya offline: next message triggers push attempt
    rajWs.send({ type: 'send', to: 'manya', clientId: 'push1', text: 'push while offline' });
    const pushAck = await rajWs.waitFor('ack', 3000, m => m.clientId === 'push1');
    await wait(500); // push fetch to fake endpoint fails async; must not crash server
    check('push on offline message: ack still delivered, server survives push failure',
      pushAck.text === 'push while offline' && (await fetch(BASE + '/healthz')).ok);
    const unsubRes = await fetch(BASE + '/api/push/unsubscribe', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: manya.cookie },
      body: JSON.stringify({ endpoint: fakeSub.endpoint }) });
    check('push unsubscribe: ok', unsubRes.status === 200);
    check('GIF button compact pill 20% smaller (30x26), centred, 44px tap target',
      css.includes('#gifBtn{position:relative;min-width:30px;min-height:0;height:26px') &&
      css.includes('margin-bottom:9px') && css.includes('font-size:8.5px') &&
      css.includes('#gifBtn::after{content:\'\';position:absolute;inset:-9px 0}'));
    check('attach kb-open: blur + suppress kb-open + delayed picker (no midway sheet)',
      appJs.includes('kbSuppressed = true') && appJs.includes('document.activeElement?.blur()') &&
      appJs.includes("classList.remove('kb-open')") &&
      appJs.includes("setTimeout(() => { syncAppHeight(); openFilePicker(); }, 340)") &&
      appJs.includes("!kbSuppressed && maxAppH - h > 140"));
    check('attach return: change/cancel/focus reset layout, composer back at bottom',
      appJs.includes("setField('#fileInput',false); resetAfterPicker()") &&
      appJs.includes('function resetAfterPicker()') &&
      appJs.includes("window.addEventListener('focus'") &&
      appJs.includes("e.target.id !== 'fileInput'"));
    check('clean SVG call/video icons, no emoji icons',
      html.includes('id="audioCallBtn"') && html.includes('stroke="currentColor"') &&
      (html.match(/<svg /g) || []).length >= 7 &&
      !html.includes('📞') && !html.includes('📹') && !appJs.includes('🔇'));
    check('PWA standalone: manifest + apple capable + status bar (no Safari chrome)',
      html.includes('apple-mobile-web-app-capable') &&
      html.includes('apple-mobile-web-app-status-bar-style') &&
      css.includes('@media(display-mode:standalone)'));

    // --- secure password change (v18) ---
    const changePw = (cookie, body) => fetch(BASE + '/api/change-password', { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body) });
    check('change password: unauthenticated rejected',
      (await changePw(null, { currentPassword: 'raj-test-pw', newPassword: 'raj-new-password-1', confirmPassword: 'raj-new-password-1' })).status === 401);
    check('change password: wrong current rejected',
      (await changePw(raj.cookie, { currentPassword: 'nope-nope', newPassword: 'raj-new-password-1', confirmPassword: 'raj-new-password-1' })).status === 401);
    check('change password: too short rejected',
      (await changePw(raj.cookie, { currentPassword: 'raj-test-pw', newPassword: 'short', confirmPassword: 'short' })).status === 400);
    check('change password: confirm mismatch rejected',
      (await changePw(raj.cookie, { currentPassword: 'raj-test-pw', newPassword: 'raj-new-password-1', confirmPassword: 'raj-new-password-2' })).status === 400);
    check('change password: same as current rejected',
      (await changePw(raj.cookie, { currentPassword: 'raj-test-pw', newPassword: 'raj-test-pw', confirmPassword: 'raj-test-pw' })).status === 400);
    const changed = await changePw(raj.cookie, { currentPassword: 'raj-test-pw',
      newPassword: 'raj-new-password-1', confirmPassword: 'raj-new-password-1' });
    const rajNewCookie = (changed.headers.get('set-cookie') || '').split(';')[0];
    check('change password: success + fresh session cookie issued',
      changed.status === 200 && rajNewCookie.startsWith('session=') && rajNewCookie !== raj.cookie);
    check('change password: old session revoked, current session kept',
      (await fetch(BASE + '/api/me', { headers: { Cookie: raj.cookie } })).status === 401 &&
      (await fetch(BASE + '/api/me', { headers: { Cookie: rajNewCookie } })).status === 200);
    rajWs.send({ type: 'ping', t: Date.now(), seq: 4242 });
    check('change password: current live socket survives',
      (await rajWs.waitFor('pong', 3000, m => m.seq === 4242)).seq === 4242);
    let oldWsRejected = false;
    try { const c = await Promise.race([wsClient(raj.cookie),
      wait(1500).then(() => { throw new Error('timeout'); })]); c.ws.close(); }
    catch { oldWsRejected = true; }
    check('change password: old session cannot open WebSocket', oldWsRejected);
    check('change password: old password no longer logs in',
      (await login('raj', 'raj-test-pw')).status === 401);
    check('change password: new password logs in',
      (await login('raj', 'raj-new-password-1')).status === 200);
    check('change password: other users unaffected',
      (await fetch(BASE + '/api/me', { headers: { Cookie: manya.cookie } })).status === 200 &&
      (await login('manya', 'manya-test-pw')).status === 200);
    // Rate limit: 5 wrong current tries lock the account's change endpoint.
    let rlStatuses = [];
    for (let i = 0; i < 5; i++)
      rlStatuses.push((await changePw(prakhar.cookie, { currentPassword: 'wrong-' + i,
        newPassword: 'prakhar-new-password', confirmPassword: 'prakhar-new-password' })).status);
    const rlLocked = await changePw(prakhar.cookie, { currentPassword: 'prakhar-test-pw',
      newPassword: 'prakhar-new-password', confirmPassword: 'prakhar-new-password' });
    check('change password: rate limited after 5 wrong current tries (429 + Retry-After)',
      rlStatuses.every(s => s === 401) && rlLocked.status === 429 && !!rlLocked.headers.get('retry-after'));
    check('change password UI: sidebar button + sheet fields + endpoint wired',
      html.includes('id="changePwBtn"') && html.includes('id="pwCurrent"') &&
      html.includes('id="pwNew"') && html.includes('id="pwConfirm"') &&
      html.includes('autocomplete="new-password"') &&
      appJs.includes('/api/change-password') && css.includes('#pwOverlay'));
    // Persistence: restart on same DB with the ORIGINAL .env hashes.
    // DB credential must win — new password works, old stays dead, and
    // the post-change session cookie still validates (version persisted).
    const server2 = spawn('node', ['server.js'], { cwd: path.join(__dirname, '..'),
      env: { ...env, PORT: '18100' } });
    try {
      const B2 = 'http://127.0.0.1:18100';
      for (let i = 0; i < 50; i++) {
        try { if ((await fetch(B2 + '/healthz')).ok) break; } catch {}
        await wait(100);
      }
      const login2 = pw => fetch(B2 + '/api/login', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user: 'raj', password: pw }) });
      check('password change persists across restart (DB wins over stale .env)',
        (await login2('raj-new-password-1')).status === 200 &&
        (await login2('raj-test-pw')).status === 401 &&
        (await fetch(B2 + '/api/me', { headers: { Cookie: rajNewCookie } })).status === 200 &&
        (await fetch(B2 + '/api/me', { headers: { Cookie: raj.cookie } })).status === 401);
    } finally { server2.kill(); }

    // --- P0 fix wave regression tests ---
    const page1 = await (await fetch(BASE + '/api/history?peer=manya&limit=2',
      { headers: { Cookie: rajNewCookie } })).json();
    check('history pagination: limit + hasMore + nextBefore',
      page1.messages.length === 2 && page1.hasMore === true && page1.nextBefore === page1.messages[0].id);
    const page2 = await (await fetch(BASE + `/api/history?peer=manya&limit=2&before=${page1.nextBefore}`,
      { headers: { Cookie: rajNewCookie } })).json();
    check('history pagination: older page disjoint + descending cursor',
      page2.messages.length === 2 && page2.messages.every(m => m.id < page1.nextBefore));
    const suffix = await fetch(mediaUrl, { headers: { Cookie: rajNewCookie, Range: 'bytes=-4' } });
    check('media suffix range: last N bytes 206', suffix.status === 206 &&
      suffix.headers.get('content-range') === `bytes ${png.length - 4}-${png.length - 1}/${png.length}` &&
      (await suffix.arrayBuffer()).byteLength === 4);
    check('media invalid range 416', (await fetch(mediaUrl,
      { headers: { Cookie: rajNewCookie, Range: 'bytes=abc' } })).status === 416);
    for (const evil of ['https://[::1]/x', 'https://[::ffff:127.0.0.1]/x', 'https://[::ffff:7f00:1]/x',
        'https://[fe80::1]/x', 'https://[fd00::1]/x', 'https://web.push.apple.com.evil.example/x',
        'https://evilweb.push.apple.com@127.0.0.1/x']) {
      const r = await fetch(BASE + '/api/push/subscribe', { method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: manya.cookie },
        body: JSON.stringify({ endpoint: evil, keys: fakeSub.keys }) });
      check('push SSRF blocked: ' + evil, r.status === 400);
    }
    for (const evil of ['http://[::1]/', 'http://[::ffff:7f00:1]/', 'http://[fe80::1]/', 'http://user:pass@127.0.0.1/']) {
      const r = await fetch(BASE + '/api/link-preview', { method: 'POST',
        headers: { Cookie: rajNewCookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ url: evil }) });
      check('link-preview SSRF blocked: ' + evil, r.status === 403 || r.status === 400);
    }
    check('malformed login body types do not crash',
      (await fetch(BASE + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user: 123, password: { x: 1 } }) })).status === 401 &&
      (await fetch(BASE + '/healthz')).ok);
    check('client P0: wsSendWhenReady queue for pin/delete',
      appJs.includes('function wsSendWhenReady') && appJs.includes('while (wsQueue.length)'));
    check('client P0: drafts per peer, seen guards, outbox no silent loss',
      appJs.includes('function saveDraft(force)') && appJs.includes('saveDraft(); // per-peer draft') &&
      appJs.includes('if (peer !== active) return; // never mark') &&
      appJs.includes('if (m.by !== active)') &&
      appJs.includes('never slice-drop oldest silently'));
    check('client P0: ICE queue pre-accept + object URL revoke + fragment render',
      appJs.includes('pendingIce') && appJs.includes('flushIce') &&
      appJs.includes('URL.revokeObjectURL(localUrl)') &&
      appJs.includes('renderBatch = document.createDocumentFragment()'));
    check('client pagination: loadOlder on scroll top, preserve scroll',
      appJs.includes('async function loadOlder') && appJs.includes('preserveScroll: true'));
    // --- E2E feature-flagged slice ---
    const e2eJwk = { kty: 'OKP', crv: 'X25519', x: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' };
    const keyRes = await fetch(BASE + '/api/e2e/keys', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: manya.cookie },
      body: JSON.stringify({ deviceId: 'device1234', alg: 'X25519', publicJwk: e2eJwk }) });
    check('e2e device key register', keyRes.status === 200 && !!(await keyRes.json()).fingerprint);
    check('e2e private key in JWK rejected', (await fetch(BASE + '/api/e2e/keys', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: manya.cookie },
      body: JSON.stringify({ deviceId: 'device1234', alg: 'X25519', publicJwk: { ...e2eJwk, d: 'secret' } }) })).status === 400);
    const peerKeys = await (await fetch(BASE + '/api/e2e/keys?peer=manya',
      { headers: { Cookie: rajNewCookie } })).json();
    check('e2e peer public keys listed for peer only', peerKeys.enabled === true && peerKeys.keys.length === 1);
    check('e2e keys isolation prakhar->manya blocked',
      (await fetch(BASE + '/api/e2e/keys?peer=manya', { headers: { Cookie: prakhar.cookie } })).status === 401);
    const envelope = JSON.stringify({ v: 1, iv: 'aXY', ct: 'Y2lwaGVy', keys: [{ deviceId: 'device1234' }] });
    const rajWs2 = await wsClient(rajNewCookie);
    const manyaWs2 = await wsClient(manya.cookie);
    rajWs2.send({ type: 'e2e-send', to: 'manya', clientId: 'e2e1', envelope });
    const e2eMsg = await manyaWs2.waitFor('message', 3000, m => m.kind === 'e2e');
    check('e2e ciphertext relayed, server stores envelope only', e2eMsg.text === envelope);
    rajWs2.ws.close(); manyaWs2.ws.close();
    const e2eJs = await (await fetch(BASE + '/e2e.js')).text();
    check('e2e client: WebCrypto AES-GCM + HKDF, flag-gated',
      e2eJs.includes('AES-GCM') && e2eJs.includes('HKDF') && appJs.includes("localStorage.getItem('zr9k-e2e') === '1'"));

    // v20: typing clears on disconnect (no stuck 'is typing')
    prakharWs.send({ type: 'typing', to: 'raj', typing: true });
    await rajWs.waitFor('typing', 3000, m => m.from === 'prakhar' && m.typing === true);
    prakharWs.ws.close();
    check('typing cleared on disconnect',
      (await rajWs.waitFor('typing', 3000, m => m.from === 'prakhar' && m.typing === false)).typing === false);
    rajWs.ws.close();
  } finally {
    server.kill();
  }
  console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} FAILURES`);
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
