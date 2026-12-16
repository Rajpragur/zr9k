'use strict';
const $ = s => document.querySelector(s);
const NAMES = { raj: 'Raj', prakhar: 'Prakhar', manya: 'Manya' };
let me = null, peers = [], active = null, ws = null, iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
let selectedUser = 'raj';
const unread = {}, online = {}, seenUpTo = {};
for (const u of Object.keys(NAMES)) {
  const b = document.createElement('button');
  b.textContent = NAMES[u]; if (u === 'raj') b.className = 'sel';
  b.onclick = () => { selectedUser = u;
    document.querySelectorAll('#userPick button').forEach(x => x.classList.toggle('sel', x === b));
    $('#password').focus(); };
  $('#userPick').appendChild(b);
}
async function login() {
  const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user: selectedUser, password: $('#password').value }) });
  if (!r.ok) { $('#loginErr').textContent = 'Wrong password'; return; }
  start(await r.json());
}
$('#loginBtn').onclick = login;
$('#password').addEventListener('keydown', e => { if (e.key === 'Enter') login(); });
$('#logout').onclick = async () => { await fetch('/api/logout', { method: 'POST' }); location.reload(); };
function start(info) {
  me = info.user; peers = info.peers; active = peers[0];
  if (info.iceServers) iceServers = info.iceServers;
  $('#login').hidden = true; $('#app').hidden = false;
  renderTabs(); connect(); openChat(active, false);
}
function renderTabs() {
  $('#tabs').innerHTML = '';
  for (const p of peers) {
    const b = document.createElement('button');
    b.className = 'tab' + (p === active ? ' sel' : '');
    const av = document.createElement('span'); av.className = 'avatar'; av.textContent = NAMES[p][0];
    const dot = document.createElement('span'); dot.className = 'dot' + (online[p] ? ' on' : ''); av.appendChild(dot);
    const nm = document.createElement('span'); nm.textContent = NAMES[p];
    b.append(av, nm);
    if (unread[p]) { const bd = document.createElement('span'); bd.className = 'badge'; bd.textContent = unread[p]; b.appendChild(bd); }
    b.onclick = () => openChat(p, true);
    $('#tabs').appendChild(b);
  }
  $('#peerName').textContent = NAMES[active] || '';
  $('#status').textContent = online[active] ? 'online' : 'offline';
}
function openChat(peer, focusMobile) {
  active = peer; unread[peer] = 0; renderTabs(); loadHistory(peer);
  if (focusMobile) $('#app').classList.add('chat-open');
  if (window.innerWidth > 760) $('#input').focus();
}
$('#backBtn').onclick = () => $('#app').classList.remove('chat-open');
async function loadHistory(peer) {
  const r = await fetch('/api/history?peer=' + peer);
  if (!r.ok) return;
  const { messages } = await r.json();
  if (peer !== active) return;
  $('#messages').innerHTML = ''; lastDayKey = null; setReveal(0);
  let lastId = 0;
  for (const m of messages) { addBubble(m, m.sender === me); lastId = Math.max(lastId, m.id); }
  scrollDown(); markSeen(peer, lastId);
}
function fmtTime(ts) { return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
function fmtFull(ts) {
  return new Date(ts).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short',
    year: 'numeric', hour: 'numeric', minute: '2-digit' });
}
let lastDayKey = null;
function dayKey(ts) { const d = new Date(ts); return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate(); }
function fmtDaySep(ts) {
  const d = new Date(ts), now = new Date();
  const startOf = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOf(now) - startOf(d)) / 86400000);
  const date = d.toLocaleDateString([], { day: 'numeric', month: 'short',
    ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
  if (diffDays === 0) return 'Today · ' + date;
  if (diffDays === 1) return 'Yesterday · ' + date;
  return d.toLocaleDateString([], { weekday: 'short' }) + ' · ' + date;
}
function maybeDateSeparator(ts) {
  const key = dayKey(ts);
  if (key === lastDayKey) return;
  lastDayKey = key;
  const sep = document.createElement('div');
  sep.className = 'date-sep'; sep.textContent = fmtDaySep(ts);
  $('#messages').appendChild(sep);
}
function scrollDown() { const el = $('#messages'); el.scrollTop = el.scrollHeight; }
function markSeen(peer, upToId) {
  if (!upToId || (seenUpTo[peer] || 0) >= upToId) return;
  seenUpTo[peer] = upToId;
  if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'seen', peer, upToId }));
}
const URL_RE = /(https?:\/\/[^\s<>"']+)/g;
function isGifUrl(s) { try { const u = new URL(s); return /(^|\.)giphy\.com$/i.test(u.hostname) || /\.gif($|\?)/i.test(u.pathname + u.search); } catch { return false; } }
function linkify(el, text) {
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    if (m.index > last) el.appendChild(document.createTextNode(text.slice(last, m.index)));
    const a = document.createElement('a');
    a.href = m[1]; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = m[1];
    el.appendChild(a); last = m.index + m[1].length;
  }
  if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
}
async function addLinkPreview(row, url) {
  try {
    const r = await fetch('/api/link-preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
    if (!r.ok) return;
    const p = await r.json();
    if (p.youtubeId && /^[\w-]{6,}$/.test(p.youtubeId)) {
      const wrap = document.createElement('div'); wrap.className = 'yt-wrap';
      const f = document.createElement('iframe');
      f.src = 'https://www.youtube-nocookie.com/embed/' + encodeURIComponent(p.youtubeId);
      f.allow = 'accelerometer; autoplay; encrypted-media; picture-in-picture'; f.allowFullscreen = true; f.loading = 'lazy';
      wrap.appendChild(f); row.querySelector('.row-inner').insertBefore(wrap, row.querySelector('.meta')); scrollDown(); return;
    }
    const card = document.createElement('a');
    card.className = 'link-card'; card.href = p.url; card.target = '_blank'; card.rel = 'noopener noreferrer';
    if (p.image) { const img = document.createElement('img'); img.src = p.image; img.loading = 'lazy'; img.alt = ''; card.appendChild(img); }
    const body = document.createElement('div'); body.className = 'lc-body';
    const t = document.createElement('div'); t.className = 'lc-title'; t.textContent = p.title || p.domain;
    body.appendChild(t);
    if (p.description) { const d = document.createElement('div'); d.className = 'lc-desc'; d.textContent = p.description; body.appendChild(d); }
    const dom = document.createElement('div'); dom.className = 'lc-domain'; dom.textContent = p.domain; body.appendChild(dom);
    card.appendChild(body);
    row.querySelector('.row-inner').insertBefore(card, row.querySelector('.meta')); scrollDown();
  } catch {}
}
function openLightbox(kind, src) {
  const body = $('#lightboxBody'); body.innerHTML = '';
  const el = document.createElement(kind === 'video' ? 'video' : 'img');
  el.src = src; if (kind === 'video') { el.controls = true; el.autoplay = true; el.playsInline = true; }
  body.appendChild(el); $('#lightbox').hidden = false;
}
$('#lightboxClose').onclick = () => { $('#lightbox').hidden = true; $('#lightboxBody').innerHTML = ''; };
$('#lightbox').addEventListener('click', e => { if (e.target.id === 'lightbox') $('#lightboxClose').click(); });
function addBubble(m, mine) {
  maybeDateSeparator(m.created_at);
  const row = document.createElement('div');
  row.className = 'row ' + (mine ? 'me' : 'them');
  if (m.id) row.dataset.id = m.id;
  const cid = m.clientId || m.client_id;
  if (cid) row.dataset.clientId = cid;
  row.dataset.ts = m.created_at;
  row.title = fmtFull(m.created_at);
  const inner = document.createElement('div'); inner.className = 'row-inner';
  row.appendChild(inner);
  const kind = m.kind || 'text';
  if (kind === 'image' || kind === 'video' || kind === 'gif') {
    const wrap = document.createElement('div'); wrap.className = 'media-wrap';
    const src = m.localUrl || (m.media_id ? '/api/media/' + m.media_id : m.text);
    const el = document.createElement(kind === 'video' ? 'video' : 'img');
    el.src = src; el.loading = 'lazy';
    if (kind === 'video') { el.controls = true; el.playsInline = true; el.preload = 'metadata'; }
    el.onload = scrollDown;
    wrap.appendChild(el);
    if (m.uploading) { const bar = document.createElement('div'); bar.className = 'upload-bar'; wrap.appendChild(bar); }
    wrap.onclick = e => { if (kind !== 'video') openLightbox('image', src); };
    inner.appendChild(wrap);
    if (m.text && kind !== 'gif') { const cap = document.createElement('div'); cap.className = 'caption'; linkify(cap, m.text); inner.appendChild(cap); }
  } else if (m.text && isGifUrl(m.text.trim())) {
    const wrap = document.createElement('div'); wrap.className = 'media-wrap';
    const img = document.createElement('img'); img.src = m.text.trim(); img.loading = 'lazy'; img.onload = scrollDown;
    wrap.appendChild(img); wrap.onclick = () => openLightbox('image', img.src);
    inner.appendChild(wrap);
  } else {
    const bubble = document.createElement('div'); bubble.className = 'bubble';
    linkify(bubble, m.text || '');
    inner.appendChild(bubble);
    const urls = (m.text || '').match(URL_RE);
    if (urls) addLinkPreview(row, urls[0]);
  }
  // Status only (Delivered/Seen/Sending) — the time itself stays hidden
  // in the right column until swipe/hold reveals it, iMessage-style.
  const meta = document.createElement('div'); meta.className = 'meta';
  meta.textContent = mine ? (m.seen_at ? 'Seen' : m.id ? 'Delivered' : 'Sending…') : '';
  inner.appendChild(meta);
  const full = document.createElement('div'); full.className = 'full-ts';
  full.textContent = fmtFull(m.created_at);
  inner.appendChild(full);
  const ts = document.createElement('div'); ts.className = 'ts';
  ts.textContent = fmtTime(m.created_at);
  ts.setAttribute('aria-hidden', 'true');
  row.appendChild(ts);
  $('#messages').appendChild(row);
  return row;
}

// ----- iMessage-style timestamps: hidden right column, revealed by
// dragging the conversation left or press-and-hold; springs back on
// release. Laptop: drag left, hold, or hover the right edge.
// Transform/opacity only — no layout work while dragging. -----
const REVEAL_MAX = 68;
let revealPx = 0, revealRaf = null, revealVel = 0;
function setReveal(px) {
  revealPx = Math.max(0, Math.min(REVEAL_MAX + 10, px));
  const el = $('#messages');
  el.style.setProperty('--reveal', revealPx + 'px');
  el.style.setProperty('--ts-opacity', String(Math.min(1, revealPx / REVEAL_MAX)));
}
function animateReveal(target) {
  cancelAnimationFrame(revealRaf);
  let last = performance.now();
  const step = now => {
    const dt = Math.min(0.032, (now - last) / 1000); last = now;
    // spring: stiff, slightly under-damped for the iMessage settle
    const force = (target - revealPx) * 320 - revealVel * 26;
    revealVel += force * dt;
    setReveal(revealPx + revealVel * dt);
    if (Math.abs(target - revealPx) > 0.4 || Math.abs(revealVel) > 4) {
      revealRaf = requestAnimationFrame(step);
    } else { revealVel = 0; setReveal(target); }
  };
  revealRaf = requestAnimationFrame(step);
}
(function initTimestampGesture() {
  const el = $('#messages');
  let drag = null, holdTimer = null, hoverReveal = false, suppressClickUntil = 0;
  const clearHold = () => { if (holdTimer) clearTimeout(holdTimer); holdTimer = null; };
  el.addEventListener('pointerdown', e => {
    if (e.button !== undefined && e.button !== 0) return;
    cancelAnimationFrame(revealRaf); revealVel = 0;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, mode: null, held: false };
    clearHold();
    holdTimer = setTimeout(() => {
      if (drag && !drag.mode) {
        drag.held = true; drag.mode = 'hold';
        suppressClickUntil = Date.now() + 400;
        if (navigator.vibrate) navigator.vibrate(8);
        animateReveal(REVEAL_MAX);
      }
    }, 380);
  });
  el.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) {
      // laptop: hovering the right edge peeks the timestamp column
      if (e.pointerType === 'mouse' && !drag) {
        const rect = el.getBoundingClientRect();
        if (e.clientX > rect.right - 26 && !hoverReveal) { hoverReveal = true; animateReveal(REVEAL_MAX); }
        else if (e.clientX < rect.right - 110 && hoverReveal) { hoverReveal = false; animateReveal(0); }
      }
      return;
    }
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.mode) {
      if (Math.abs(dx) > 9 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        drag.mode = dx < 0 ? 'reveal' : 'ignore';
        clearHold();
        if (drag.mode === 'reveal') {
          try { el.setPointerCapture(e.pointerId); } catch {}
          el.classList.add('ts-dragging');
        }
      } else if (Math.abs(dy) > 9) { drag.mode = 'scroll'; clearHold(); }
    }
    if (drag.mode === 'reveal' || drag.held) {
      e.preventDefault();
      setReveal(Math.max(0, -dx));
      if (-dx > 8) suppressClickUntil = Date.now() + 400;
    }
  });
  const endDrag = e => {
    if (!drag || (e.pointerId !== undefined && e.pointerId !== drag.id)) return;
    clearHold();
    el.classList.remove('ts-dragging');
    drag = null; hoverReveal = false;
    animateReveal(0); // spring back, iMessage-style
  };
  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);
  el.addEventListener('pointerleave', e => {
    if (e.pointerType === 'mouse' && hoverReveal && !drag) { hoverReveal = false; animateReveal(0); }
  });
  el.addEventListener('contextmenu', e => {
    if (drag?.held || Date.now() < suppressClickUntil) e.preventDefault();
  });
  // Tap/click a message: toggle its full date + time under the bubble.
  el.addEventListener('click', e => {
    if (Date.now() < suppressClickUntil) return;
    if (e.target.closest('a, video, iframe, button')) return;
    const row = e.target.closest('.row');
    if (!row) return;
    const was = row.classList.contains('show-full');
    el.querySelectorAll('.row.show-full').forEach(r => r.classList.remove('show-full'));
    if (!was) row.classList.add('show-full');
  });
})();

let reconnectMs = 500;
function connect() {
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  ws.onopen = () => { reconnectMs = 500; };
  ws.onclose = () => { setTimeout(connect, reconnectMs); reconnectMs = Math.min(reconnectMs * 2, 8000); };
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.type === 'presence') { Object.assign(online, m.online); renderTabs(); }
    else if (m.type === 'message') {
      if (m.from === active) { addBubble(m, false); scrollDown(); markSeen(active, m.id); }
      else { unread[m.from] = (unread[m.from] || 0) + 1; renderTabs(); }
      notify(m);
    } else if (m.type === 'ack') {
      const row = document.querySelector(`[data-client-id="${CSS.escape(String(m.clientId))}"]`);
      if (row) { row.dataset.id = m.id; row.dataset.ts = m.created_at;
        row.title = fmtFull(m.created_at);
        row.querySelector('.ts').textContent = fmtTime(m.created_at);
        row.querySelector('.full-ts').textContent = fmtFull(m.created_at);
        if (row.querySelector('.meta').textContent !== 'Seen')
          row.querySelector('.meta').textContent = 'Delivered';
        const bar = row.querySelector('.upload-bar'); if (bar) bar.remove(); }
    } else if (m.type === 'seen') {
      document.querySelectorAll('.row.me').forEach(row => {
        if (Number(row.dataset.id) <= m.upToId)
          row.querySelector('.meta').textContent = 'Seen';
      });
    } else if (m.type === 'typing' && m.from === active) {
      $('#typing').hidden = !m.typing;
      $('#typing').textContent = `${NAMES[m.from]} is typing…`;
    } else if (m.type === 'call') handleCallSignal(m);
  };
}
function wsSendWhenReady(payload) {
  if (ws?.readyState === 1) ws.send(payload);
  else { const t = setInterval(() => { if (ws?.readyState === 1) { ws.send(payload); clearInterval(t); } }, 200); }
}
function sendText(text, kind) {
  const clientId = Math.random().toString(36).slice(2) + Date.now();
  addBubble({ text, kind: kind || 'text', clientId, created_at: Date.now() }, true); scrollDown();
  wsSendWhenReady(JSON.stringify({ type: 'send', to: active, clientId, text, kind: kind || 'text' }));
}
$('#composer').addEventListener('submit', e => {
  e.preventDefault();
  const text = $('#input').value.trim(); if (!text) return;
  $('#input').value = '';
  sendText(text, isGifUrl(text) ? 'gif' : 'text');
  sendTyping(false);
});
let typingTimer = null, isTyping = false;
function sendTyping(v) {
  if (v === isTyping) return; isTyping = v;
  if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'typing', to: active, typing: v }));
}
$('#input').addEventListener('input', () => {
  sendTyping(true); clearTimeout(typingTimer);
  typingTimer = setTimeout(() => sendTyping(false), 1200);
});
// ----- photo/video/GIF upload with progress + optimistic placeholder -----
function uploadFile(file) {
  const isVideo = file.type.startsWith('video/');
  const isGif = file.type === 'image/gif';
  const max = isVideo ? 100 * 1024 * 1024 : 15 * 1024 * 1024;
  if (!file.type.startsWith('image/') && !isVideo) { alert('Only photos, GIFs and videos'); return; }
  if (file.size > max) { alert(isVideo ? 'Video max 100MB' : 'Photo/GIF max 15MB'); return; }
  const clientId = Math.random().toString(36).slice(2) + Date.now();
  const localUrl = URL.createObjectURL(file);
  const row = addBubble({ kind: isVideo ? 'video' : isGif ? 'gif' : 'image', text: '', clientId,
    created_at: Date.now(), localUrl, uploading: true }, true);
  scrollDown();
  const xhr = new XMLHttpRequest();
  xhr.open('POST', `/api/upload?to=${active}&clientId=${clientId}`);
  xhr.setRequestHeader('Content-Type', file.type);
  xhr.setRequestHeader('X-Filename', file.name || 'media');
  xhr.upload.onprogress = e => {
    if (e.lengthComputable) { const bar = row.querySelector('.upload-bar'); if (bar) bar.style.width = (e.loaded / e.total * 100) + '%'; }
  };
  xhr.onload = () => {
    if (xhr.status !== 200) {
      row.querySelector('.meta').textContent = 'Failed: ' + (JSON.parse(xhr.responseText || '{}').error || xhr.status);
    }
  };
  xhr.onerror = () => { row.querySelector('.meta').textContent = 'Upload failed'; };
  xhr.send(file);
}
$('#attachBtn').onclick = () => $('#fileInput').click();
$('#fileInput').addEventListener('change', e => { for (const f of e.target.files) uploadFile(f); e.target.value = ''; });
document.addEventListener('paste', e => {
  if (!me) return;
  for (const item of e.clipboardData?.items || [])
    if (item.kind === 'file') { const f = item.getAsFile(); if (f) uploadFile(f); }
});
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => {
  e.preventDefault(); if (!me) return;
  for (const f of e.dataTransfer?.files || []) uploadFile(f);
});
// ----- GIF picker (GIPHY) -----
let gifTimer = null;
async function loadGifs(q) {
  $('#gifMsg').textContent = 'Loading…'; $('#gifGrid').innerHTML = '';
  try {
    const r = await fetch(q ? '/api/gif/search?q=' + encodeURIComponent(q) : '/api/gif/trending');
    const data = await r.json();
    if (!r.ok) { $('#gifMsg').textContent = data.error || 'GIFs unavailable'; return; }
    $('#gifMsg').textContent = data.gifs.length ? '' : 'No GIFs found';
    for (const g of data.gifs) {
      const img = document.createElement('img');
      img.src = g.preview || g.url; img.alt = g.title; img.loading = 'lazy';
      img.onclick = () => { $('#gifPicker').hidden = true; sendText(g.url, 'gif'); };
      $('#gifGrid').appendChild(img);
    }
  } catch { $('#gifMsg').textContent = 'GIFs unavailable'; }
}
$('#gifBtn').onclick = () => {
  const p = $('#gifPicker'); p.hidden = !p.hidden;
  if (!p.hidden) { loadGifs(''); $('#gifSearch').focus(); }
};
$('#gifClose').onclick = () => { $('#gifPicker').hidden = true; };
$('#gifSearch').addEventListener('input', e => {
  clearTimeout(gifTimer);
  gifTimer = setTimeout(() => loadGifs(e.target.value.trim()), 350);
});
function notify(m) {
  if (document.visibilityState === 'visible' || !('Notification' in window)) return;
  if (Notification.permission === 'granted')
    new Notification(NAMES[m.from], { body: m.kind === 'text' ? m.text : '📷 Media', icon: '/icon.svg' });
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
fetch('/api/me').then(async r => { if (r.ok) start(await r.json()); });

// ----- WebRTC 1:1 voice/video calls (signaling over WebSocket) -----
let pc = null, localStream = null, callPeer = null, callId = null, callVideo = false;
let callStartedAt = null, callTimerInt = null, pendingOffer = null, muted = false, camOff = false;
function callSignal(kind, extra = {}) {
  if (ws?.readyState === 1)
    ws.send(JSON.stringify({ type: 'call', to: callPeer, kind, video: callVideo, callId, ...extra }));
}
function showCall(state) {
  $('#callOverlay').hidden = false;
  $('#callName').textContent = NAMES[callPeer] || '';
  $('#callState').textContent = state;
  $('#localVideo').style.display = callVideo ? '' : 'none';
  $('#cameraBtn').style.display = callVideo ? '' : 'none';
}
async function getMedia(video) {
  return navigator.mediaDevices.getUserMedia({ audio: true, video: video ? { facingMode: 'user' } : false });
}
function newPeerConnection() {
  pc = new RTCPeerConnection({ iceServers });
  pc.onicecandidate = e => { if (e.candidate) callSignal('ice', { candidate: e.candidate.toJSON() }); };
  pc.ontrack = e => { $('#remoteVideo').srcObject = e.streams[0]; };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') {
      $('#callState').textContent = callVideo ? 'Video call' : 'Voice call';
      if (!callStartedAt) {
        callStartedAt = Date.now();
        callTimerInt = setInterval(() => {
          const s = Math.floor((Date.now() - callStartedAt) / 1000);
          $('#callTimer').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
        }, 500);
      }
    }
    if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) endCall(false);
  };
  for (const track of localStream.getTracks()) pc.addTrack(track, localStream);
}
async function startCall(video) {
  if (pc) return;
  callPeer = active; callVideo = video; callId = Math.random().toString(36).slice(2);
  try { localStream = await getMedia(video); }
  catch { alert('Camera/microphone permission needed for calls (HTTPS required)'); return; }
  $('#localVideo').srcObject = localStream;
  $('#acceptBtn').hidden = true;
  showCall('Calling…');
  newPeerConnection();
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  callSignal('offer', { sdp: pc.localDescription.toJSON() });
}
async function acceptCall() {
  if (!pendingOffer) return;
  $('#acceptBtn').hidden = true;
  try { localStream = await getMedia(callVideo); }
  catch { alert('Camera/microphone permission needed'); callSignal('decline'); cleanupCall(); return; }
  $('#localVideo').srcObject = localStream;
  showCall('Connecting…');
  newPeerConnection();
  await pc.setRemoteDescription(pendingOffer.sdp);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  callSignal('answer', { sdp: pc.localDescription.toJSON() });
  pendingOffer = null;
}
function cleanupCall() {
  if (callTimerInt) clearInterval(callTimerInt);
  callTimerInt = null; callStartedAt = null; pendingOffer = null;
  if (pc) { pc.close(); pc = null; }
  if (localStream) { localStream.getTracks().forEach(t => t.stop()); localStream = null; }
  $('#remoteVideo').srcObject = null; $('#localVideo').srcObject = null;
  $('#callOverlay').hidden = true; $('#callTimer').textContent = '';
  muted = false; camOff = false;
  $('#muteBtn').classList.remove('off'); $('#cameraBtn').classList.remove('off');
  callPeer = null; callId = null;
}
function endCall(notifyPeer = true) {
  if (notifyPeer && callPeer) callSignal('end');
  cleanupCall();
}
async function handleCallSignal(m) {
  if (m.kind === 'offer') {
    if (pc || pendingOffer) { // busy
      ws.send(JSON.stringify({ type: 'call', to: m.from, kind: 'busy', callId: m.callId }));
      return;
    }
    callPeer = m.from; callVideo = !!m.video; callId = m.callId; pendingOffer = m;
    $('#acceptBtn').hidden = false;
    showCall(m.video ? 'Incoming video call…' : 'Incoming voice call…');
    if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  } else if (m.kind === 'answer' && pc && m.from === callPeer) {
    await pc.setRemoteDescription(m.sdp);
  } else if (m.kind === 'ice' && pc && m.from === callPeer && m.candidate) {
    try { await pc.addIceCandidate(m.candidate); } catch {}
  } else if (['end', 'decline', 'busy'].includes(m.kind) && m.from === callPeer) {
    $('#callState').textContent = m.kind === 'busy' ? 'Busy' : m.kind === 'decline' ? 'Declined' : 'Call ended';
    setTimeout(cleanupCall, 900);
  }
}
$('#audioCallBtn').onclick = () => startCall(false);
$('#videoCallBtn').onclick = () => startCall(true);
$('#acceptBtn').onclick = acceptCall;
$('#endBtn').onclick = () => {
  if (pendingOffer && !pc) { callSignal('decline'); cleanupCall(); }
  else endCall(true);
};
$('#muteBtn').onclick = () => {
  muted = !muted;
  localStream?.getAudioTracks().forEach(t => t.enabled = !muted);
  $('#muteBtn').classList.toggle('off', muted);
  $('#muteBtn').textContent = muted ? '🔇' : '🎙️';
};
$('#cameraBtn').onclick = () => {
  camOff = !camOff;
  localStream?.getVideoTracks().forEach(t => t.enabled = !camOff);
  $('#cameraBtn').classList.toggle('off', camOff);
};
$('#speakerBtn').onclick = async () => {
  const v = $('#remoteVideo');
  if (v.setSinkId && navigator.mediaDevices?.enumerateDevices) {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const speakers = devices.filter(d => d.kind === 'audiooutput');
      if (speakers.length > 1) {
        const cur = speakers.findIndex(d => d.deviceId === v.sinkId);
        await v.setSinkId(speakers[(cur + 1) % speakers.length].deviceId);
        return;
      }
    } catch {}
  }
  v.muted = !v.muted;
  $('#speakerBtn').classList.toggle('off', v.muted);
};
