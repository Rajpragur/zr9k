'use strict';
const $ = s => document.querySelector(s);
// Mobile keyboard / browser-chrome resize: track the *visual* viewport.
// iOS Safari bug this fixes: keyboard opens -> visualViewport.height shrinks
// AND Safari pans the visual viewport down (offsetTop > 0) to reveal the
// focused input, while the layout viewport / position:fixed body stay put.
// Sizing the app to vv.height alone leaves it anchored at layout y=0, so
// only its bottom strip (the composer) is inside the panned visual viewport
// -> composer appears at the TOP of the screen, header/messages off-screen.
// Fix: size to vv.height AND translateY(vv.offsetTop) so the app exactly
// covers the visible region [offsetTop, offsetTop + height]: header at the
// visible top, composer glued just above the keyboard.
//
// Gap bug (v7 screenshot, ~45px black under composer, keyboard open AND
// ~120px closed): kb-open was detected via `innerHeight - vv.height > 80`,
// but on iOS innerHeight shrinks WITH the keyboard, so the difference stays
// ~0, kb-open never applied, and composer kept padding-bottom
// calc(8px + safe-area 34px) = 42px of dead black above the keyboard.
// Closed, sizing #app to vv.height also leaves Safari's bottom-toolbar
// zone (~80-115px) as black body below the app. Fixes:
//  1. kb-open = vv.height shrank >140px below the largest height seen
//     (keyboard+accessory is ~340px; Safari toolbar show/hide is <~100px).
//  2. CSS only applies --app-height/offset while .kb-open; keyboard closed
//     the app is 100dvh (currently-visible height). v8 100lvh overshot the
//     visible area and cut the composer off at the bottom; dvh keeps it
//     fully visible, bottom at the safe-area inset, no gap, no cut.
let lastAppH = 0, lastAppOffset = -1, maxAppH = 0;
// While the iOS file picker is being opened from a keyboard-open composer,
// kb-open must stay OFF: the keyboard dismisses for the sheet, and a stale
// kb-open shrink/translate leaves the sheet anchored midway up the screen
// and the composer stranded there after cancel. Cleared on picker return
// (change/cancel/focus) or when the user focuses an input again.
let kbSuppressed = false;
// v20: was the user at the bottom BEFORE the keyboard resized the view?
// Old code measured distance-to-bottom AFTER the shrink: clientHeight
// drops ~340px, so distance jumps past the threshold and no pin happened
// -> last message hidden behind composer, view jumped to older messages.
// Track stickiness continuously from scroll position instead.
let stickBottom = true;
function pinIfStuck() {
  if (!stickBottom) return;
  const el = document.querySelector('#messages');
  if (el) requestAnimationFrame(() => { el.scrollTop = el.scrollHeight; });
}
function syncAppHeight() {
  const vv = window.visualViewport;
  const h = Math.round(vv ? vv.height : window.innerHeight);
  const offset = Math.max(0, Math.round(vv ? vv.offsetTop : 0));
  if (h > maxAppH) maxAppH = h;
  if (h === lastAppH && offset === lastAppOffset) {
    // Still re-apply kb-open: kbSuppressed may have flipped with no resize.
    document.documentElement.classList.toggle('kb-open', !kbSuppressed && maxAppH - h > 140);
    return;
  }
  const resized = lastAppH && Math.abs(h - lastAppH) > 40;
  lastAppH = h; lastAppOffset = offset;
  const root = document.documentElement;
  root.style.setProperty('--app-height', h + 'px');
  root.style.setProperty('--app-offset', offset + 'px');
  // Keyboard open: drop home-indicator/status safe-area padding so the
  // composer sits flush above the keyboard accessory bar, header flush top.
  root.classList.toggle('kb-open', !kbSuppressed && maxAppH - h > 140);
  if (resized) { // keyboard opening/closing: pin only if already at bottom
    pinIfStuck(); setTimeout(pinIfStuck, 60); setTimeout(pinIfStuck, 340);
  }
}
syncAppHeight();
if (window.visualViewport) {
  // 'scroll' is essential: offsetTop changes as Safari pans, often with
  // no resize event. Applied synchronously (no rAF gate) to avoid lag/jump.
  window.visualViewport.addEventListener('resize', syncAppHeight);
  window.visualViewport.addEventListener('scroll', syncAppHeight);
}
window.addEventListener('resize', syncAppHeight);
window.addEventListener('orientationchange', () => { maxAppH = 0; lastAppH = 0; syncAppHeight(); setTimeout(syncAppHeight, 120); setTimeout(syncAppHeight, 350); });
// Keyboard animation settles over ~300ms; re-sync through it.
document.addEventListener('focusin', e => { if (e.target.id !== 'fileInput') kbSuppressed = false; syncAppHeight(); setTimeout(syncAppHeight, 100); setTimeout(syncAppHeight, 320); });
document.addEventListener('focusout', () => { setTimeout(syncAppHeight, 60); setTimeout(syncAppHeight, 320); });
document.querySelector('#messages')?.addEventListener('scroll', e => {
  const el = e.target;
  stickBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
  if (el.scrollTop < 240 && active && typeof loadOlder === 'function') loadOlder(active);
}, { passive: true });
// Split deploy runtime config (see public/config.js + DEPLOY.md).
// Defaults: same-origin API + WebSocket (local dev / all-on-AWS).
// On qx7m.chat (Vercel) it auto-points at api.qx7m.chat (AWS Mumbai).
const CFG = window.RAJ_CHAT_CONFIG || {};
const API_BASE = (CFG.apiBase || '').replace(/\/$/, '');
const WS_BASE = (CFG.wsBase || '').replace(/\/$/, '');
const api = p => API_BASE + p;
const NAMES = { raj: 'Raj', prakhar: 'Prakhar', manya: 'Manya' };
let me = null, peers = [], active = null, ws = null, iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
let selectedUser = 'raj';
const unread = {}, online = {}, seenUpTo = {};
const historyCache = {}; // peer -> messages, instant tab switch
const preview = {}; // peer -> {text, ts} for sidebar
const msgStore = new Map(); // id -> message (for reply quotes)
let replyTarget = null; // Instagram-style: message being replied to
const drafts = {}; // peer -> composer text (never carries across chats)
// v28 draft fix: v27 saved only at the openChat() switch moment, so any
// path that did not go through a tab tap (back button, reload, push
// notification navigate, app kill) lost the draft or left it sitting in
// the composer for the next chat. Now every keystroke saves the ACTIVE
// peer's draft to memory + localStorage, switching/back/hide flush too,
// and send clears only that peer's draft.
let draftGuardUntil = 0; // ignore IME composition commits right after a switch
function draftKey(peer) { return 'zr9k-draft-' + (me || '?') + '-' + peer; }
function saveDraft(force) {
  if (!active || (!force && Date.now() < draftGuardUntil)) return;
  const text = composerText();
  drafts[active] = text;
  try {
    if (text) localStorage.setItem(draftKey(active), text);
    else localStorage.removeItem(draftKey(active));
  } catch {}
}
function loadDraft(peer) {
  if (drafts[peer] != null) return drafts[peer];
  try { drafts[peer] = localStorage.getItem(draftKey(peer)) || ''; } catch { drafts[peer] = ''; }
  return drafts[peer];
}
function clearDraft(peer) {
  drafts[peer] = '';
  try { localStorage.removeItem(draftKey(peer)); } catch {}
}
const historyMeta = {}; // peer -> {hasMore, nextBefore, loadingOlder}
let e2eEnabled = false;
for (const u of Object.keys(NAMES)) {
  const b = document.createElement('button');
  b.textContent = NAMES[u]; if (u === 'raj') b.className = 'sel';
  b.onclick = () => { selectedUser = u;
    document.querySelectorAll('#userPick button').forEach(x => x.classList.toggle('sel', x === b));
    $('#password').focus(); };
  $('#userPick').appendChild(b);
}
async function login() {
  const btn = $('#loginBtn');
  if (btn.disabled) return;
  btn.disabled = true; btn.textContent = 'Entering…'; $('#loginErr').textContent = '';
  try {
    const r = await fetch(api('/api/login'), { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: selectedUser, password: $('#password').value }) });
    if (!r.ok) { $('#loginErr').textContent = 'Wrong password'; return; }
    start(await r.json());
  } catch { $('#loginErr').textContent = 'Network error — try again'; }
  finally { btn.disabled = false; btn.textContent = 'Enter'; }
}
$('#loginBtn').onclick = login;
$('#password').addEventListener('keydown', e => { if (e.key === 'Enter') login(); });
$('#logout').onclick = async () => { await fetch(api('/api/logout'), { method: 'POST', credentials: 'include' }); location.reload(); };
// ----- Change password (own account only; server verifies current) -----
// iOS accessory bar: keep composer the ONLY enabled text field in DOM.
// Other inputs disabled+tabindex=-1 except while their own UI is open.
function setField(id,on){const el=$(id); if(el){el.disabled=!on; el.tabIndex=on?0:-1;}}
function closePw() {
  for(const id of ['#pwCurrent','#pwNew','#pwConfirm']) setField(id,false);
  $('#pwOverlay').hidden = true;
  $('#pwCurrent').value = $('#pwNew').value = $('#pwConfirm').value = '';
  $('#pwMsg').textContent = ''; $('#pwMsg').className = '';
  $('#pwSave').disabled = false; $('#pwSave').textContent = 'Change';
  $('#pwCancel').textContent = 'Cancel';
  $('#pwSave').onclick = changePassword; // reset after a successful change
}
$('#changePwBtn').onclick = () => { closePw(); for(const id of ['#pwCurrent','#pwNew','#pwConfirm']) setField(id,true); $('#pwOverlay').hidden = false; $('#pwCurrent').focus(); };
$('#pwCancel').onclick = closePw;
$('#pwOverlay').addEventListener('click', e => { if (e.target === $('#pwOverlay')) closePw(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#pwOverlay').hidden) closePw(); });
async function changePassword() {
  const msg = $('#pwMsg'), save = $('#pwSave');
  const current = $('#pwCurrent').value, next = $('#pwNew').value, confirm = $('#pwConfirm').value;
  const fail = t => { msg.className = ''; msg.textContent = t; };
  if (!current) return fail('Enter your current password');
  if (next.length < 8) return fail('New password must be at least 8 characters');
  if (next !== confirm) return fail('New passwords do not match');
  if (next === current) return fail('New password must differ from current password');
  save.disabled = true; save.textContent = 'Changing…'; msg.textContent = '';
  try {
    const r = await fetch(api('/api/change-password'), { method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: current, newPassword: next, confirmPassword: confirm }) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) { fail(body.error || 'Could not change password'); save.disabled = false; save.textContent = 'Change'; return; }
    $('#pwCurrent').value = $('#pwNew').value = $('#pwConfirm').value = '';
    msg.className = 'ok'; msg.textContent = 'Password changed. Other devices signed out.';
    save.textContent = 'Done'; save.disabled = false;
    save.onclick = closePw;
    $('#pwCancel').textContent = 'Close';
  } catch { fail('Network error — try again'); save.disabled = false; save.textContent = 'Change'; }
}
$('#pwSave').onclick = changePassword;
for (const id of ['#pwCurrent', '#pwNew', '#pwConfirm'])
  $(id).addEventListener('keydown', e => { if (e.key === 'Enter') changePassword(); });
function start(info) {
  me = info.user; peers = info.peers; e2eEnabled = !!info.e2eEnabled; if (window.ZR9K_E2E) ZR9K_E2E.init({api, me: () => me, enabled: () => e2eEnabled});
  const wanted = new URLSearchParams(location.search).get('peer');
  active = peers.includes(wanted) ? wanted : peers[0];
  if (info.iceServers) iceServers = info.iceServers;
  $('#login').hidden = true; $('#app').hidden = false; setField('#password',false); $('#login').remove();
  renderTabs(); connect(); openChat(active, false); initPush();
}
function renderTabs() {
  $('#tabs').innerHTML = '';
  for (const p of peers) {
    const b = document.createElement('button');
    b.className = 'tab' + (p === active ? ' sel' : '');
    const av = document.createElement('span'); av.className = 'avatar'; av.textContent = NAMES[p][0];
    const dot = document.createElement('span'); dot.className = 'dot' + (online[p] ? ' on' : ''); av.appendChild(dot);
    const body = document.createElement('span'); body.className = 'tab-body';
    const nm = document.createElement('span'); nm.className = 'tab-name'; nm.textContent = NAMES[p];
    const pv = document.createElement('span'); pv.className = 'tab-preview';
    const d = (drafts[p] ?? loadDraft(p)).trim();
    pv.textContent = d ? 'Draft: ' + d.slice(0, 60)
      : preview[p]?.text || (online[p] ? 'Online' : 'Tap to chat');
    pv.classList.toggle('is-draft', !!d);
    body.append(nm, pv);
    b.append(av, body);
    if (preview[p]?.ts) { const tm = document.createElement('span'); tm.className = 'tab-time';
      tm.textContent = fmtTime(preview[p].ts); b.appendChild(tm); }
    if (unread[p]) { const bd = document.createElement('span'); bd.className = 'badge'; bd.textContent = unread[p]; b.appendChild(bd); }
    b.onclick = () => openChat(p, true);
    $('#tabs').appendChild(b);
  }
  $('#peerName').textContent = NAMES[active] || '';
  $('#status').textContent = online[active] ? 'online' : 'offline';
  const ha = $('#headAvatar');
  if (ha) { ha.textContent = (NAMES[active] || '?')[0];
    ha.classList.toggle('is-online', !!online[active]); }
}
function openChat(peer, focusMobile) {
  stopTyping(); hideTyping(); stickBottom = true;
  if (active && active !== peer) saveDraft(true); // flush outgoing peer first
  active = peer; unread[peer] = 0; cancelReply(); closeMsgMenu(); renderTabs(); renderPinned(peer); loadHistory(peer);
  // Restore ONLY this peer's draft; guard stops a late iOS IME/autocorrect
  // commit of the previous chat's text landing in (and being saved as)
  // this chat's draft.
  draftGuardUntil = Date.now() + 350;
  inputEl.textContent = loadDraft(peer); syncComposer();
  document.getSelection()?.removeAllRanges();
  if (focusMobile) $('#app').classList.add('chat-open');
  if (window.innerWidth > 760) focusComposer();
}
$('#backBtn').onclick = () => { saveDraft(true); stopTyping(); $('#app').classList.remove('chat-open'); };
function renderMessages(peer, messages, opts = {}) {
  const box = $('#messages');
  const prevScroll = box.scrollTop, prevHeight = box.scrollHeight;
  const wasNear = nearBottom();
  box.innerHTML = ''; lastDayKey = null; setReveal(0);
  renderBatch = document.createDocumentFragment();
  if (!messages.length && !outboxLoad().some(x => x.to === peer)) {
    const empty = document.createElement('div'); empty.className = 'empty-state';
    empty.innerHTML = '<div class="empty-avatar"></div><div class="empty-name"></div>' +
      '<div class="empty-hint">No messages yet. Say hi.</div>';
    empty.querySelector('.empty-avatar').textContent = NAMES[peer][0];
    empty.querySelector('.empty-name').textContent = NAMES[peer];
    renderBatch = null;
    box.appendChild(empty);
    return 0;
  }
  let lastId = 0;
  try { for (const m of messages) { addBubble(m, m.sender === me); lastId = Math.max(lastId, m.id || 0); } }
  finally { if (renderBatch) { box.appendChild(renderBatch); renderBatch = null; } }
  // Pending outbox bubbles (offline/reload) not yet in server history.
  const known = new Set(messages.map(m => String(m.client_id || m.clientId || '')));
  for (const item of outboxLoad())
    if (item.to === peer && !known.has(item.clientId))
      addBubble({ text: item.text, kind: item.kind, clientId: item.clientId,
        created_at: item.created_at, reply_to: item.replyTo }, true);
  refreshOutgoingStatus();
  const last = messages[messages.length - 1];
  if (last) preview[peer] = { text: quoteSnippet(last) || 'Media', ts: last.created_at };
  if (opts.preserveScroll) box.scrollTop = prevScroll + (box.scrollHeight - prevHeight);
  else if (opts.onlyIfNearBottom && !wasNear) box.scrollTop = prevScroll;
  else scrollDown();
  return lastId;
}
async function loadHistory(peer) {
  const isRefresh = !!historyCache[peer];
  // Instant paint from cache (fast tab switch), then refresh in background.
  if (historyCache[peer]) {
    markSeen(peer, renderMessages(peer, historyCache[peer]));
  } else {
    $('#messages').innerHTML = '<div class="loading-state"><span class="spinner"></span></div>';
  }
  try {
    const r = await fetch(api('/api/history?peer=' + peer), { credentials: 'include' });
    if (!r.ok) return;
    const { messages, pinned, hasMore, nextBefore } = await r.json();
    if (window.ZR9K_E2E) { try { await ZR9K_E2E.decryptAll(messages); } catch {} }
    const older = (historyCache[peer] || []).filter(m => m.id && messages.length && m.id < messages[0].id);
    historyCache[peer] = [...older, ...messages];
    historyMeta[peer] = { hasMore: !!hasMore, nextBefore, loadingOlder: false };
    pinnedByPeer[peer] = pinned || messages.filter(m => m.pinned_at);
    renderPinned(peer);
    if (peer !== active) { renderTabs(); return; }
    markSeen(peer, renderMessages(peer, historyCache[peer], { onlyIfNearBottom: isRefresh }));
    renderTabs();
  } catch {
    if (peer === active && !historyCache[peer])
      $('#messages').innerHTML = '<div class="empty-state"><div class="empty-hint">Could not load — check connection</div></div>';
  }
}
async function loadOlder(peer) {
  const meta = historyMeta[peer];
  if (!meta?.hasMore || meta.loadingOlder || !meta.nextBefore) return;
  meta.loadingOlder = true;
  try {
    const r = await fetch(api(`/api/history?peer=${peer}&before=${meta.nextBefore}&limit=100`), { credentials: 'include' });
    if (!r.ok) { meta.loadingOlder = false; return; }
    const { messages, hasMore, nextBefore } = await r.json();
    if (window.ZR9K_E2E) { try { await ZR9K_E2E.decryptAll(messages); } catch {} }
    const known = new Set((historyCache[peer] || []).map(m => m.id));
    historyCache[peer] = [...messages.filter(m => !known.has(m.id)), ...(historyCache[peer] || [])];
    historyMeta[peer] = { hasMore: !!hasMore, nextBefore, loadingOlder: false };
    if (peer === active) renderMessages(peer, historyCache[peer], { preserveScroll: true });
  } catch { meta.loadingOlder = false; }
}
function fmtTime(ts) { return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
let lastDayKey = null;
let renderBatch = null; // DocumentFragment during bulk render (no quadratic reflow)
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
  (renderBatch || $('#messages')).appendChild(sep);
}
function scrollDown(smooth) { const el = $('#messages');
  if (smooth) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  else el.scrollTop = el.scrollHeight; }
function nearBottom() {
  const el = $('#messages');
  return el.scrollHeight - el.scrollTop - el.clientHeight < 140;
}
// Instagram rule: sending a REPLY stays at the current scroll level
// (where the replied message was) unless already at the bottom.
// Normal sends always scroll down, as before.
function scrollAfterSend(isReply, wasAtBottom) {
  if (!isReply || wasAtBottom) scrollDown();
}
function markSeen(peer, upToId) {
  if (peer !== active) return; // never mark unseen conversation read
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
    const r = await fetch(api('/api/link-preview'), { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
    if (!r.ok) return;
    const p = await r.json();
    if (p.youtubeId && /^[\w-]{6,}$/.test(p.youtubeId)) {
      const wrap = document.createElement('div'); wrap.className = 'yt-wrap';
      const f = document.createElement('iframe');
      f.src = 'https://www.youtube-nocookie.com/embed/' + encodeURIComponent(p.youtubeId);
      f.allow = 'accelerometer; autoplay; encrypted-media; picture-in-picture'; f.allowFullscreen = true; f.loading = 'lazy';
      wrap.appendChild(f); row.querySelector('.row-inner').insertBefore(wrap, row.querySelector('.meta')); if (nearBottom()) scrollDown(); return;
    }
    const card = document.createElement('a');
    card.className = 'link-card' + (p.instagram ? ' ig-card' : '');
    card.href = p.url; card.target = '_blank'; card.rel = 'noopener noreferrer';
    if (p.image) {
      const media = document.createElement('div'); media.className = 'lc-media';
      const img = document.createElement('img'); img.src = p.image; img.loading = 'lazy'; img.alt = '';
      img.onerror = () => media.classList.add('lc-media-empty');
      media.appendChild(img);
      if (p.instagram) {
        const play = document.createElement('span'); play.className = 'lc-play';
        play.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>';
        media.appendChild(play);
      }
      card.appendChild(media);
    } else if (p.instagram) {
      // IG blocked the preview fetch: still a proper card, never bare link.
      const media = document.createElement('div'); media.className = 'lc-media lc-media-empty';
      const play = document.createElement('span'); play.className = 'lc-play';
      play.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>';
      media.appendChild(play); card.appendChild(media);
    }
    const body = document.createElement('div'); body.className = 'lc-body';
    const t = document.createElement('div'); t.className = 'lc-title'; t.textContent = p.title || p.domain;
    body.appendChild(t);
    if (p.description) { const d = document.createElement('div'); d.className = 'lc-desc'; d.textContent = p.description; body.appendChild(d); }
    const dom = document.createElement('div'); dom.className = 'lc-domain'; dom.textContent = p.domain; body.appendChild(dom);
    card.appendChild(body);
    row.querySelector('.row-inner').insertBefore(card, row.querySelector('.meta')); if (nearBottom()) scrollDown();
  } catch {}
}
function openLightbox(kind, src) {
  const body = $('#lightboxBody'); body.innerHTML = '';
  const el = document.createElement(kind === 'video' ? 'video' : 'img');
  el.src = src; if (kind === 'video') { el.controls = true; el.autoplay = true; el.playsInline = true; }
  body.appendChild(el); $('#lightbox').hidden = false;
}
$('#lightboxClose').onclick = () => { $('#lightbox').hidden = true; const v = $('#lightboxBody video'); if (v) { v.pause(); v.removeAttribute('src'); v.load(); } $('#lightboxBody').innerHTML = ''; };
$('#lightbox').addEventListener('click', e => { if (e.target.id === 'lightbox') $('#lightboxClose').click(); });
function quoteSnippet(q) {
  if (!q) return '';
  let t = String(q.text || '').trim();
  if (q.kind === 'image') return t || 'Photo';
  if (q.kind === 'video') return t || 'Video';
  if (q.kind === 'gif') return 'GIF';
  if (/^https?:\/\/\S+$/.test(t)) {
    try { return new URL(t).hostname.replace(/^www\./, ''); } catch {}
  }
  return t.slice(0, 140);
}
function quoteThumb(q) {
  // thumbnail for photo/gif, small video preview, icon for link/text
  if ((q.kind === 'image' || q.kind === 'gif') && (q.media_id || isGifUrl(String(q.text || '')))) {
    const img = document.createElement('img');
    img.src = q.media_id ? api('/api/media/' + q.media_id) : q.text;
    img.alt = ''; img.loading = 'lazy';
    return img;
  }
  if (q.kind === 'video' && q.media_id) {
    const v = document.createElement('video');
    v.src = api('/api/media/' + q.media_id); v.muted = true; v.playsInline = true; v.preload = 'metadata';
    return v;
  }
  if (/https?:\/\//.test(String(q.text || ''))) {
    const i = document.createElement('span'); i.className = 'q-icon'; i.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M10 14a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 10a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>'; return i;
  }
  return null;
}
function buildQuote(q) {
  const el = document.createElement('div');
  el.className = 'quote'; el.dataset.replyTo = q.id;
  el.title = 'Go to original message';
  const thumb = quoteThumb(q); if (thumb) el.appendChild(thumb);
  const sender = document.createElement('span'); sender.className = 'q-sender';
  sender.textContent = NAMES[q.sender] || q.sender;
  const text = document.createElement('span'); text.className = 'q-text';
  text.textContent = quoteSnippet(q);
  el.append(sender, text);
  return el;
}
function startReply(m) {
  if (!m || !m.id) return; // only acked/history messages can be replied to
  replyTarget = { id: m.id, sender: m.sender, kind: m.kind || 'text',
    text: m.text || '', media_id: m.media_id || null, mime: m.mime || null };
  $('#replyBarSender').textContent = 'Replying to ' + (NAMES[m.sender] || m.sender);
  $('#replyBarText').textContent = quoteSnippet(replyTarget);
  const thumbBox = $('#replyBarThumb'); thumbBox.innerHTML = '';
  const thumb = quoteThumb(replyTarget); if (thumb) thumbBox.appendChild(thumb);
  $('#replyBar').hidden = false;
  focusComposer(); // opens keyboard on phone
}
function cancelReply() {
  replyTarget = null;
  const bar = document.querySelector('#replyBar');
  if (bar) bar.hidden = true;
}
$('#replyCancel').onclick = () => { cancelReply(); focusComposer(); };
function jumpToOriginal(id) {
  const row = document.querySelector(`.row[data-id="${CSS.escape(String(id))}"]`);
  if (!row) return;
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  row.classList.remove('reply-flash');
  void row.offsetWidth; // restart animation
  row.classList.add('reply-flash');
  setTimeout(() => row.classList.remove('reply-flash'), 1300);
}
// Monotonic status: Delivered/Seen/Sending shows ONLY on the last
// outgoing message. If the last is Seen, everything above is seen;
// if it is Delivered/Sending, no per-bubble labels above it.
let ackLatency = null; // {clientId, ms, expires} shown briefly on last
function refreshOutgoingStatus() {
  const rows = [...document.querySelectorAll('#messages .row.me')];
  const last = rows[rows.length - 1];
  for (const row of rows) {
    const meta = row.querySelector('.meta');
    if (!meta) continue;
    if (row.dataset.failed) { meta.textContent = row.dataset.failed; continue; }
    if (row !== last) { meta.textContent = ''; continue; }
    if (row.dataset.status === 'seen') meta.textContent = 'Seen';
    else if (row.dataset.status === 'sending') meta.textContent = 'Sending…';
    else if (ackLatency && ackLatency.clientId === row.dataset.clientId &&
        Date.now() < ackLatency.expires)
      meta.textContent = `Delivered · ${ackLatency.ms}ms`;
    else meta.textContent = 'Delivered';
  }
}
const REPLY_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>';
function addBubble(m, mine) {
  maybeDateSeparator(m.created_at);
  const row = document.createElement('div');
  row.className = 'row ' + (mine ? 'me' : 'them');
  if (m.id) row.dataset.id = m.id;
  const cid = m.clientId || m.client_id;
  if (cid) row.dataset.clientId = cid;
  if (mine) row.dataset.status = m.seen_at ? 'seen' : m.id ? 'delivered' : 'sending';
  row.dataset.ts = m.created_at;
  if (m.pinned_at) row.classList.add('is-pinned');
  if (m.id) msgStore.set(m.id, { ...m, sender: m.sender || (mine ? me : active) });
  const inner = document.createElement('div'); inner.className = 'row-inner';
  row.appendChild(inner);
  const quote = m.reply_quote || (m.reply_to && msgStore.get(m.reply_to)
    ? { ...msgStore.get(m.reply_to) } : null);
  if (quote) inner.appendChild(buildQuote(quote));
  const kind = m.kind || 'text';
  if (kind === 'image' || kind === 'video' || kind === 'gif') {
    const wrap = document.createElement('div'); wrap.className = 'media-wrap';
    const src = m.localUrl || (m.media_id ? api('/api/media/' + m.media_id) : m.text);
    const el = document.createElement(kind === 'video' ? 'video' : 'img');
    el.src = src; el.loading = 'lazy'; el.decoding = 'async'; el.onerror = () => wrap.classList.add('media-error');
    if (kind === 'video') { el.controls = true; el.playsInline = true; el.preload = 'metadata'; }
    el.onload = () => { if (nearBottom()) scrollDown(); };
    wrap.appendChild(el);
    if (m.uploading) { const bar = document.createElement('div'); bar.className = 'upload-bar'; wrap.appendChild(bar); }
    wrap.onclick = e => { if (kind !== 'video') openLightbox('image', src); };
    inner.appendChild(wrap);
    if (m.text && kind !== 'gif') { const cap = document.createElement('div'); cap.className = 'caption'; linkify(cap, m.text); inner.appendChild(cap); }
  } else if (m.text && isGifUrl(m.text.trim())) {
    const wrap = document.createElement('div'); wrap.className = 'media-wrap';
    const img = document.createElement('img'); img.src = m.text.trim(); img.loading = 'lazy'; img.onload = () => { if (nearBottom()) scrollDown(); };
    wrap.appendChild(img); wrap.onclick = () => openLightbox('image', img.src);
    inner.appendChild(wrap);
  } else {
    const bubble = document.createElement('div'); bubble.className = 'bubble';
    linkify(bubble, m.text || '');
    inner.appendChild(bubble);
    const urls = (m.text || '').match(URL_RE);
    if (urls) addLinkPreview(row, urls[0]);
  }
  // Status (Delivered/Seen/Sending) is monotonic: refreshOutgoingStatus
  // fills this only on the last outgoing row. Time stays hidden in the
  // right column until swipe-left reveals it, iMessage-style.
  const meta = document.createElement('div'); meta.className = 'meta';
  inner.appendChild(meta);
  renderReactions(row, m.reactions || []);
  const rIcon = document.createElement('div'); rIcon.className = 'reply-icon';
  rIcon.innerHTML = REPLY_SVG; rIcon.setAttribute('aria-hidden', 'true');
  row.appendChild(rIcon);
  const rBtn = document.createElement('button'); rBtn.className = 'reply-btn';
  rBtn.innerHTML = REPLY_SVG; rBtn.title = 'Reply'; rBtn.setAttribute('aria-label', 'Reply');
  rBtn.onclick = e => { e.stopPropagation(); startReply(msgStore.get(Number(row.dataset.id))); };
  row.appendChild(rBtn);
  const ts = document.createElement('div'); ts.className = 'ts';
  ts.textContent = fmtTime(m.created_at);
  ts.setAttribute('aria-hidden', 'true');
  row.appendChild(ts);
  (renderBatch || $('#messages')).appendChild(row);
  if (!renderBatch) refreshOutgoingStatus();
  return row;
}


// ----- reactions (v28: were missing entirely, no UI/WS/DB) -----
const REACTION_EMOJIS = ['\u2764\uFE0F', '\u{1F602}', '\u{1F62E}', '\u{1F622}', '\u{1F64F}', '\u{1F44D}'];
function renderReactions(row, list) {
  row.querySelector('.reactions')?.remove();
  if (!list?.length) { row.classList.remove('has-reactions'); return; }
  row.classList.add('has-reactions');
  const box = document.createElement('div'); box.className = 'reactions';
  const byEmoji = new Map();
  for (const r of list) {
    if (!byEmoji.has(r.emoji)) byEmoji.set(r.emoji, []);
    byEmoji.get(r.emoji).push(r.user);
  }
  for (const [emoji, users] of byEmoji) {
    const b = document.createElement('button'); b.type = 'button';
    b.className = 'reaction-badge' + (users.includes(me) ? ' mine' : '');
    b.textContent = emoji + (users.length > 1 ? ' ' + users.length : '');
    b.title = users.map(u => NAMES[u] || u).join(', ');
    b.setAttribute('aria-label', 'Reaction ' + emoji + ' from ' + b.title);
    b.addEventListener('pointerdown', e => e.stopPropagation());
    b.onclick = e => { e.stopPropagation(); reactTo(Number(row.dataset.id), emoji); };
    box.appendChild(b);
  }
  row.querySelector('.row-inner').appendChild(box);
}
function applyReactions(peer, id, list) {
  const cached = (historyCache[peer] || []).find(x => x.id === id);
  if (cached) cached.reactions = list;
  if (msgStore.has(id)) msgStore.get(id).reactions = list;
  if (peer === active) {
    const row = document.querySelector(`.row[data-id="${CSS.escape(String(id))}"]`);
    if (row) { renderReactions(row, list); if (nearBottom()) scrollDown(); }
  }
}
function reactTo(id, emoji) {
  if (!id || !REACTION_EMOJIS.includes(emoji)) return;
  const m = msgStore.get(id);
  const cur = [...(m?.reactions || [])];
  const mine = cur.findIndex(r => r.user === me);
  if (mine >= 0 && cur[mine].emoji === emoji) cur.splice(mine, 1); // toggle off
  else if (mine >= 0) cur[mine] = { user: me, emoji }; // replace
  else cur.push({ user: me, emoji });
  applyReactions(active, id, cur); // optimistic, server broadcasts truth
  wsSendWhenReady(JSON.stringify({ type: 'react', id, emoji }));
  if (navigator.vibrate) navigator.vibrate(8);
}
// ----- long-press message menu: React / Pin / Delete (iMessage-style) -----
// Composer stays exactly where it is: opening, tapping outside, and
// choosing an action never focus or blur the composer, so the keyboard
// does not move. Backdrop/menu pointerdown is preventDefault-ed, which
// keeps focus (and the iOS keyboard) on the composer throughout.
const PIN_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M9 3h6l1 7 3 3H5l3-3 1-7z"/></svg>';
const TRASH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M10 11v6M14 11v6"/></svg>';
const pinnedByPeer = {}; // peer -> [pinned messages, oldest first]
let pinnedCycle = 0;
function renderPinned(peer) {
  const bar = $('#pinnedBar'); if (!bar) return;
  const list = pinnedByPeer[peer] || [];
  if (peer !== active || !list.length) { bar.hidden = true; return; }
  const latest = list[list.length - 1];
  const main = $('#pinnedMain');
  main.innerHTML = '';
  const icon = document.createElement('span'); icon.className = 'pin-icon'; icon.innerHTML = PIN_SVG;
  const body = document.createElement('span'); body.className = 'pin-body';
  const label = document.createElement('span'); label.className = 'pin-label';
  label.textContent = list.length > 1 ? `Pinned · ${list.length}` : 'Pinned message';
  const text = document.createElement('span'); text.className = 'pin-text';
  text.textContent = quoteSnippet(latest) || 'Media';
  body.append(label, text);
  main.append(icon, body);
  bar.hidden = false;
}
// Banner tap jumps to pinned messages (cycles newest -> oldest);
// its ✕ unpins the latest. Neither moves the composer/keyboard.
$('#pinnedMain')?.addEventListener('pointerdown', e => e.preventDefault());
$('#pinnedMain')?.addEventListener('click', () => {
  const list = pinnedByPeer[active] || [];
  if (!list.length) return;
  const m = list[(list.length - 1 - (pinnedCycle++ % list.length) + list.length) % list.length];
  jumpToOriginal(m.id);
});
$('#pinnedUnpin')?.addEventListener('pointerdown', e => e.preventDefault());
$('#pinnedUnpin')?.addEventListener('click', () => {
  const list = pinnedByPeer[active] || [];
  if (list.length) setPinned(list[list.length - 1], false);
});
function applyPinState(peer, m, pinned) {
  const list = (pinnedByPeer[peer] ||= []);
  const i = list.findIndex(x => x.id === m.id);
  if (pinned && i < 0) list.push({ ...m, pinned_at: m.pinned_at || Date.now() });
  if (!pinned && i >= 0) list.splice(i, 1);
  const cached = (historyCache[peer] || []).find(x => x.id === m.id);
  if (cached) cached.pinned_at = pinned ? (m.pinned_at || Date.now()) : null;
  if (msgStore.has(m.id)) msgStore.get(m.id).pinned_at = pinned ? (m.pinned_at || Date.now()) : null;
  if (peer === active) {
    const row = document.querySelector(`.row[data-id="${CSS.escape(String(m.id))}"]`);
    if (row) row.classList.toggle('is-pinned', pinned);
    renderPinned(peer);
  }
}
function setPinned(m, pinned) {
  if (!m?.id) return;
  applyPinState(active, m, pinned); // optimistic, server syncs peer
  wsSendWhenReady(JSON.stringify({ type: 'pin', id: m.id, pinned }));
}
function deleteMessage(m) {
  if (!m?.id || m.sender !== me) return;
  removeMessageLocally(active, m.id); // optimistic, server syncs peer
  wsSendWhenReady(JSON.stringify({ type: 'delete', id: m.id }));
}
function removeMessageLocally(peer, id) {
  if (historyCache[peer]) historyCache[peer] = historyCache[peer].filter(x => x.id !== id);
  applyPinState(peer, { id }, false);
  msgStore.delete(id);
  if (replyTarget?.id === id) cancelReply();
  if (peer === active) {
    document.querySelector(`.row[data-id="${CSS.escape(String(id))}"]`)?.remove();
    refreshOutgoingStatus();
    const last = (historyCache[peer] || []).at(-1);
    if (last) preview[peer] = { text: quoteSnippet(last) || 'Media', ts: last.created_at };
    else delete preview[peer];
    renderTabs();
  }
}
const msgMenuBackdrop = document.createElement('div');
msgMenuBackdrop.id = 'msgMenuBackdrop'; msgMenuBackdrop.hidden = true;
const msgMenu = document.createElement('div');
msgMenu.id = 'msgMenu'; msgMenu.setAttribute('role', 'menu');
msgMenuBackdrop.appendChild(msgMenu);
document.body.appendChild(msgMenuBackdrop);
let msgMenuRow = null;
function closeMsgMenu() {
  msgMenuBackdrop.hidden = true;
  msgMenuRow?.classList.remove('menu-target');
  msgMenuRow = null;
}
// Tap outside closes; preventDefault keeps composer focus/keyboard put.
msgMenuBackdrop.addEventListener('pointerdown', e => {
  e.preventDefault();
  if (e.target === msgMenuBackdrop) closeMsgMenu();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMsgMenu(); });
function showMsgMenu(row, clientX, clientY) {
  const m = msgStore.get(Number(row?.dataset.id));
  if (!row || !m) return;
  closeMsgMenu();
  msgMenuRow = row; row.classList.add('menu-target');
  const pinned = !!m.pinned_at || row.classList.contains('is-pinned');
  msgMenu.innerHTML = '';
  const reactRow = document.createElement('div'); reactRow.className = 'msg-menu-reactions';
  for (const emoji of REACTION_EMOJIS) {
    const b = document.createElement('button'); b.type = 'button';
    b.className = 'msg-menu-reaction' +
      ((m.reactions || []).some(r => r.user === me && r.emoji === emoji) ? ' mine' : '');
    b.textContent = emoji; b.setAttribute('aria-label', 'React ' + emoji);
    b.addEventListener('pointerdown', e => e.preventDefault());
    b.addEventListener('mousedown', e => e.preventDefault());
    b.addEventListener('click', () => { closeMsgMenu(); reactTo(m.id, emoji); });
    reactRow.appendChild(b);
  }
  msgMenu.appendChild(reactRow);
  const addItem = (label, svg, cls, fn) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'msg-menu-item ' + cls;
    b.setAttribute('role', 'menuitem');
    const s = document.createElement('span'); s.textContent = label;
    const i = document.createElement('span'); i.className = 'msg-menu-icon'; i.innerHTML = svg;
    b.append(s, i);
    // No focus/blur of composer on press or choose: keyboard stays put.
    b.addEventListener('pointerdown', e => e.preventDefault());
    b.addEventListener('mousedown', e => e.preventDefault());
    b.addEventListener('click', () => { closeMsgMenu(); fn(); });
    msgMenu.appendChild(b);
  };
  addItem(pinned ? 'Unpin' : 'Pin', PIN_SVG, '', () => setPinned(m, !pinned));
  if (m.sender === me)
    addItem('Delete', TRASH_SVG, 'danger', () => deleteMessage(m));
  msgMenuBackdrop.hidden = false;
  // Position near the bubble, clamped inside the visual viewport.
  const vv = window.visualViewport;
  const vw = vv ? vv.width : window.innerWidth;
  const vh = vv ? vv.height : window.innerHeight;
  const rect = row.querySelector('.row-inner')?.getBoundingClientRect() || row.getBoundingClientRect();
  const menuW = 230, menuH = msgMenu.offsetHeight || 104;
  let x = clientX != null && clientX > 0 ? clientX - menuW / 2
    : (row.classList.contains('me') ? rect.right - menuW : rect.left);
  let y = rect.bottom + 8;
  if (y + menuH > vh - 12) y = rect.top - menuH - 8;
  x = Math.max(12, Math.min(x, vw - menuW - 12));
  y = Math.max(12, Math.min(y, vh - menuH - 12));
  msgMenu.style.left = x + 'px'; msgMenu.style.top = y + 'px';
  if (navigator.vibrate) navigator.vibrate(10);
}

// ----- iMessage-style timestamps: hidden right column, revealed only
// by dragging/swiping the conversation left; springs back on release.
// Tap/click, press-and-hold and hover do NOT reveal timestamps.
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
  let drag = null, suppressClickUntil = 0, menuTimer = null;
  const cancelMenuTimer = () => { clearTimeout(menuTimer); menuTimer = null; };
  el.addEventListener('pointerdown', e => {
    if (e.button !== undefined && e.button !== 0) return;
    cancelAnimationFrame(revealRaf); revealVel = 0;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, mode: null,
      row: e.target.closest('.row'), dx: 0, replyArmed: false };
    // Hold a message -> Pin/Delete dropdown. Composer is untouched:
    // no focus/blur here, so it (and the keyboard) stays where it is.
    cancelMenuTimer();
    if (drag.row?.dataset.id && !e.target.closest('button, iframe, .quote')) {
      const row = drag.row, x = e.clientX, y = e.clientY;
      menuTimer = setTimeout(() => {
        menuTimer = null;
        if (!drag || drag.row !== row || drag.mode) return;
        drag.mode = 'menu';
        suppressClickUntil = Date.now() + 600;
        document.getSelection()?.removeAllRanges(); // no text selection
        showMsgMenu(row, x, y);
      }, 450);
    }
  });
  el.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) cancelMenuTimer();
    if (drag.mode === 'menu') return;
    if (!drag.mode) {
      // Generous diagonal tolerance: horizontal-ish up to ~50 degrees
      // from horizontal (dx > 0.84*dy), low 8px threshold. Only lock to
      // vertical scroll when clearly vertical, so diagonal swipes work.
      if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 0.84) {
        // left = hidden timestamps (iMessage), right = reply (Instagram)
        drag.mode = dx < 0 ? 'reveal'
          : (drag.row?.dataset.id && !e.target.closest('button') ? 'reply' : 'ignore');
        if (drag.mode === 'reveal' || drag.mode === 'reply') {
          try { el.setPointerCapture(e.pointerId); } catch {}
          el.classList.add('ts-dragging');
          if (drag.mode === 'reply') drag.row.classList.add('swipe-replying');
        }
      } else if (Math.abs(dy) > 18 && Math.abs(dy) > Math.abs(dx) * 1.5) { drag.mode = 'scroll'; }
    }
    if (drag.mode === 'reveal') {
      e.preventDefault();
      setReveal(Math.max(0, -dx - 6)); // proportional, no threshold jump
      if (-dx > 8) suppressClickUntil = Date.now() + 400;
    }
    if (drag.mode === 'reply') {
      e.preventDefault();
      drag.dx = Math.max(0, Math.min(84, (dx - 6) * 0.72)); // rubber-band, proportional
      const inner = drag.row.querySelector('.row-inner');
      inner.style.transform = `translateX(${drag.dx}px)`;
      const icon = drag.row.querySelector('.reply-icon');
      const k = Math.min(1, drag.dx / 48);
      icon.style.opacity = String(k);
      icon.style.transform = `scale(${0.6 + 0.4 * k})`;
      const armed = drag.dx >= 48;
      if (armed && !drag.replyArmed && navigator.vibrate) navigator.vibrate(8);
      drag.replyArmed = armed;
      suppressClickUntil = Date.now() + 400;
    }
  });
  const endDrag = e => {
    cancelMenuTimer();
    if (!drag || (e.pointerId !== undefined && e.pointerId !== drag.id)) return;
    el.classList.remove('ts-dragging');
    const finished = drag;
    drag = null;
    animateReveal(0); // spring back, iMessage-style
    if (finished.mode === 'reply' && finished.row) {
      const row = finished.row;
      row.classList.remove('swipe-replying');
      row.classList.add('swipe-spring');
      const inner = row.querySelector('.row-inner');
      requestAnimationFrame(() => { inner.style.transform = ''; });
      const icon = row.querySelector('.reply-icon');
      icon.style.opacity = '0'; icon.style.transform = 'scale(.6)';
      setTimeout(() => row.classList.remove('swipe-spring'), 360);
      if (finished.replyArmed)
        startReply(msgStore.get(Number(row.dataset.id))); // opens keyboard
    }
  };
  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);
  el.addEventListener('contextmenu', e => {
    // Right-click (laptop) / iOS long-press callout: same dropdown,
    // never the browser menu or text selection. Composer untouched.
    const row = e.target.closest('.row');
    if (row?.dataset.id && !e.target.closest('button, iframe')) {
      e.preventDefault(); cancelMenuTimer();
      document.getSelection()?.removeAllRanges();
      suppressClickUntil = Date.now() + 600;
      showMsgMenu(row, e.clientX, e.clientY);
    } else if (Date.now() < suppressClickUntil) e.preventDefault();
  });
  // Double-click a message (laptop): reply. Single tap/click does
  // nothing to timestamps — swipe-left is the only timestamp reveal.
  el.addEventListener('dblclick', e => {
    const row = e.target.closest('.row');
    if (!row || e.target.closest('a, video, iframe, button, .quote')) return;
    startReply(msgStore.get(Number(row.dataset.id)));
  });
  el.addEventListener('click', e => {
    if (Date.now() < suppressClickUntil) return;
    const quote = e.target.closest('.quote');
    if (quote) jumpToOriginal(quote.dataset.replyTo);
  });
})();

let reconnectMs = 500;
const wsQueue = []; // pin/delete etc while socket reconnecting (cap 50)
function wsSendWhenReady(payload) {
  if (ws?.readyState === 1) { ws.send(payload); return true; }
  if (wsQueue.length >= 50) return false;
  wsQueue.push(payload); return true;
}
const sentAt = new Map(); // clientId -> performance.now() for ack latency
const rttSamples = [];
const pendingPings = new Map(); // seq -> performance.now() sent
let pingSeq = 0, pingTimer = null, lastGoodMs = null, shownMs = null;
function updateLatencyPill() {
  const pill = $('#latencyPill'); if (!pill || !rttSamples.length) return;
  const sorted = [...rttSamples].sort((a, b) => a - b);
  // Median of valid samples only; clamp so it can NEVER render 0ms.
  const median = Math.max(1, Math.round(sorted[Math.floor(sorted.length / 2)]));
  lastGoodMs = median;
  if (median === shownMs) return; // no DOM write, no flicker
  shownMs = median;
  pill.textContent = median + 'ms';
  pill.className = 'latency-pill ' + (median < 80 ? 'good' : median < 150 ? 'ok' : 'bad');
}
function onPong(m) {
  const t0 = pendingPings.get(m.seq);
  if (t0 === undefined) return; // duplicate / stale / unmatched pong
  pendingPings.delete(m.seq);
  const rtt = performance.now() - t0;
  if (!(rtt >= 1) || rtt > 10000) return; // ignore 0ms artifacts + absurd
  rttSamples.push(rtt);
  if (rttSamples.length > 5) rttSamples.shift();
  updateLatencyPill();
}
function startPing() {
  clearInterval(pingTimer);
  const ping = () => {
    if (ws?.readyState !== 1 || document.hidden) return;
    const seq = ++pingSeq;
    pendingPings.set(seq, performance.now());
    if (pendingPings.size > 8) pendingPings.delete(pendingPings.keys().next().value);
    ws.send(JSON.stringify({ type: 'ping', t: performance.now(), seq }));
  };
  ping(); pingTimer = setInterval(ping, 2000);
}
function connect() {
  ws = new WebSocket((WS_BASE || ((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host)) + '/ws');
  ws.onopen = () => { reconnectMs = 500; $('#latencyPill')?.classList.remove('stale'); startPing();
    ws.send(JSON.stringify({ type: 'visibility', visible: !document.hidden }));
    while (wsQueue.length) ws.send(wsQueue.shift());
    outboxFlush(); // resend unacked with same clientIds (server dedupes)
    if (active) loadHistory(active); }; // sync-on-reconnect
  ws.onclose = () => { clearInterval(pingTimer); pendingPings.clear(); hideTyping(); isTyping = false; typingPeer = null;
    // If our session was revoked (password changed elsewhere), /api/me
    // says 401 -> reload to the login screen instead of retrying forever.
    // A plain network drop leaves /api/me unreachable/ok, so no reload.
    fetch(api('/api/me'), { credentials: 'include' }).then(r => { if (r.status === 401) location.reload(); }).catch(() => {});
    const pill = $('#latencyPill');
    if (pill) { if (lastGoodMs !== null) pill.classList.add('stale');
      else { pill.textContent = '--ms'; pill.className = 'latency-pill'; } }
    setTimeout(connect, reconnectMs); reconnectMs = Math.min(reconnectMs * 2, 8000); };
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.type === 'pong') onPong(m); else if (m.type === 'presence') { Object.assign(online, m.online); renderTabs(); }
    else if (m.type === 'message') {
      if (m.kind === 'e2e' && window.ZR9K_E2E) { ZR9K_E2E.decryptOne(m).then(() => {
        if (m.from === active) loadHistory(active); }); }
      if (m.from === active) hideTyping(); // message arrived: no longer typing
      (historyCache[m.from] ||= []).push(m);
      preview[m.from] = { text: quoteSnippet(m) || 'Media', ts: m.created_at };
      if (m.from === active) { const wasNear = nearBottom();
        $('#messages .empty-state, #messages .loading-state')?.remove();
        addBubble(m, false);
        if (wasNear) scrollDown(true); markSeen(active, m.id); renderTabs(); }
      else { unread[m.from] = (unread[m.from] || 0) + 1; renderTabs(); }
      notify(m);
    } else if (m.type === 'ack') {
      outboxRemove(String(m.clientId)); // terminal ack: stop retrying
      const row = document.querySelector(`[data-client-id="${CSS.escape(String(m.clientId))}"]`);
      if (m.deleted) { row?.remove(); refreshOutgoingStatus(); return; }
      msgStore.set(m.id, { ...m, sender: me });
      if (row) { row.dataset.id = m.id; row.dataset.ts = m.created_at;
        if (!m.reply_to) { const q = row.querySelector('.quote'); if (q) q.remove(); }
        row.querySelector('.ts').textContent = fmtTime(m.created_at);
        if (row.dataset.status !== 'seen') row.dataset.status = 'delivered';
        const t0 = sentAt.get(String(m.clientId));
        const ackMs = t0 ? Math.max(1, Math.round(performance.now() - t0)) : null;
        if (ackMs !== null && row.dataset.status !== 'seen') {
          ackLatency = { clientId: String(m.clientId), ms: ackMs, expires: Date.now() + 4000 };
          setTimeout(refreshOutgoingStatus, 4000);
        }
        refreshOutgoingStatus(); // label only if this is last outgoing
        sentAt.delete(String(m.clientId));
        const bar = row.querySelector('.upload-bar'); if (bar) bar.remove(); }
    } else if (m.type === 'seen') {
      if (m.by !== active) { /* seen for other tab: don't touch this view */ }
      else document.querySelectorAll('.row.me').forEach(row => {
        if (row.dataset.id && Number(row.dataset.id) <= m.upToId)
          row.dataset.status = 'seen';
      });
      refreshOutgoingStatus(); // Seen only on last outgoing
    } else if (m.type === 'pin') {
      const peer = m.sender === me ? m.recipient : m.sender;
      const known = msgStore.get(m.id) || (historyCache[peer] || []).find(x => x.id === m.id) || { id: m.id, sender: m.sender, recipient: m.recipient };
      applyPinState(peer, { ...known, pinned_at: m.pinned_at }, m.pinned);
    } else if (m.type === 'reaction') {
      const peer = m.sender === me ? m.recipient : m.sender;
      applyReactions(peer, m.id, m.reactions || []);
    } else if (m.type === 'delete') {
      const peer = m.sender === me ? m.recipient : m.sender;
      removeMessageLocally(peer, m.id);
    } else if (m.type === 'typing' && m.from === active) {
      if (m.typing) showTyping(m.from); else hideTyping();
    } else if (m.type === 'call') handleCallSignal(m);
  };
}
// --- Offline outbox: at-least-once send + server dedupe ---
// Pending text/gif sends persist in localStorage (per user) BEFORE the
// socket send, survive reload/offline, and retry with the SAME clientId
// until the server acks. Server dedupes on (sender, client_id), so a
// retry after a lost ack never double-delivers. Media uploads excluded.
const OUTBOX_MAX = 100;
const outboxTimers = new Map(); // clientId -> retry timer
function outboxKey() { return 'zr9k-outbox-' + (me || 'anon'); }
function outboxLoad() {
  try { const v = JSON.parse(localStorage.getItem(outboxKey()) || '[]');
    return Array.isArray(v) ? v.filter(x => x && x.clientId && x.to && x.text) : []; }
  catch { return []; }
}
function outboxSave(items) {
  try { localStorage.setItem(outboxKey(), JSON.stringify(items)); return true; }
  catch { return false; } // quota/private mode: caller must surface, not silently lose
}
function outboxAdd(item) {
  const items = outboxLoad();
  if (items.length >= OUTBOX_MAX) return false; // never slice-drop oldest silently
  items.push(item); return outboxSave(items);
}
function outboxRemove(clientId) {
  clearTimeout(outboxTimers.get(clientId)); outboxTimers.delete(clientId);
  outboxSave(outboxLoad().filter(x => x.clientId !== clientId));
}
function outboxFlush() {
  if (ws?.readyState !== 1) return;
  for (const item of outboxLoad()) { // oldest first, preserve order
    ws.send(JSON.stringify({ type: 'send', to: item.to, clientId: item.clientId,
      text: item.text, kind: item.kind || 'text', replyTo: item.replyTo || null }));
    if (!sentAt.has(item.clientId)) sentAt.set(item.clientId, performance.now());
    clearTimeout(outboxTimers.get(item.clientId));
    const delay = Math.min(8000 * 2 ** Math.min(item.attempts || 0, 3), 60000);
    outboxTimers.set(item.clientId, setTimeout(() => {
      const items = outboxLoad(); const it = items.find(x => x.clientId === item.clientId);
      if (!it) return; it.attempts = (it.attempts || 0) + 1; outboxSave(items); outboxFlush();
    }, delay));
  }
}
function sendText(text, kind) {
  stopTyping();
  const clientId = crypto.randomUUID ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now();
  const reply = replyTarget, wasAtBottom = nearBottom();
  $('#messages .empty-state, #messages .loading-state')?.remove();
  addBubble({ text, kind: kind || 'text', clientId, created_at: Date.now(),
    reply_to: reply?.id || null, reply_quote: reply }, true);
  preview[active] = { text: kind === 'gif' ? 'GIF' : text.slice(0, 60), ts: Date.now() };
  renderTabs();
  scrollAfterSend(!!reply, wasAtBottom); // reply: stay where you were
  cancelReply();
  sentAt.set(clientId, performance.now());
  const durable = outboxAdd({ clientId, to: active, text, kind: kind || 'text',
    replyTo: reply?.id || null, created_at: Date.now(), attempts: 0 });
  if (!durable && ws?.readyState !== 1) {
    const row = document.querySelector(`[data-client-id="${CSS.escape(clientId)}"]`);
    if (row) { row.dataset.failed = 'Not saved — storage full/offline'; refreshOutgoingStatus(); }
    return;
  }
  if (window.ZR9K_E2E && e2eEnabled && localStorage.getItem('zr9k-e2e') === '1') {
    ZR9K_E2E.encryptFor(active, text).then(envelope => {
      if (!envelope) { outboxFlush(); return; }
      outboxRemove(clientId);
      wsSendWhenReady(JSON.stringify({ type: 'e2e-send', to: active, clientId, envelope }));
    }).catch(() => outboxFlush());
    return;
  }
  outboxFlush(); // no-op offline; ws.onopen flushes on reconnect
}
const inputEl = $('#input');
// Composer is a contenteditable div, NOT a textarea/input inside a <form>:
// iOS Safari + PWA standalone render the form-assistant accessory bar
// (up/down/check) above the keyboard for form controls, and there is no
// web API to hide it. A non-form editable region is the known workaround
// to avoid that bar; it also auto-grows natively (CSS max-height caps it).
// Plain text only: use contenteditable=plaintext-only where supported
// (Safari/Chrome), fall back to true + plain-text paste handling below.
try {
  inputEl.contentEditable = 'plaintext-only';
  if (inputEl.contentEditable !== 'plaintext-only') inputEl.contentEditable = 'true';
} catch { inputEl.contentEditable = 'true'; }
function composerText() {
  // innerText preserves line breaks (<br>/<div> lines); NBSP -> space.
  return (inputEl.innerText ?? inputEl.textContent ?? '').replace(/\u00a0/g, ' ');
}
function syncComposer() {
  const raw = composerText();
  // Empty contenteditable often holds a stray <br> (innerText "\n"):
  // placeholder shows only when there is no visible character at all.
  inputEl.classList.toggle('is-empty', raw.replace(/\n/g, '') === '');
  $('#send').disabled = !raw.trim();
}
function focusComposer() {
  try { inputEl.focus({ preventScroll: true }); }
  catch { inputEl.focus(); }
  if (document.activeElement !== inputEl) inputEl.focus();
  // Caret to end when focus came from outside (reply, send, tab switch);
  // a tap inside the text keeps its own caret position.
  const sel = document.getSelection();
  if (sel && !inputEl.contains(sel.anchorNode)) {
    const range = document.createRange();
    range.selectNodeContents(inputEl); range.collapse(false);
    sel.removeAllRanges(); sel.addRange(range);
  }
}
function submitComposer() {
  const text = composerText().trim(); if (!text) return;
  inputEl.textContent = ''; clearDraft(active); syncComposer();
  stopTyping();
  sendText(text, isGifUrl(text) ? 'gif' : 'text');
  focusComposer(); // keep keyboard up for the next message
}
$('#send').addEventListener('click', submitComposer);
// Keep focus (and the iOS keyboard) on the composer when tapping Send:
// mousedown preventDefault stops the blur, click still fires.
$('#send').addEventListener('mousedown', e => { if (!$('#send').disabled) e.preventDefault(); });
// No enterkeyhint/role on composer: form semantics may invite iOS accessory bar.
inputEl.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && ['b', 'i', 'u'].includes(e.key.toLowerCase()))
    e.preventDefault(); // no rich-text formatting in a chat composer
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 &&
      window.innerWidth > 760) {
    e.preventDefault(); submitComposer();
  }
});
inputEl.addEventListener('beforeinput', e => {
  if (e.inputType && e.inputType.startsWith('format')) e.preventDefault();
});
function insertPlainText(text) {
  if (document.execCommand && document.execCommand('insertText', false, text)) return;
  const sel = document.getSelection();
  if (!sel || !sel.rangeCount) { inputEl.textContent += text; }
  else {
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node);
    range.setStartAfter(node); range.collapse(true);
    sel.removeAllRanges(); sel.addRange(range);
  }
  inputEl.dispatchEvent(new Event('input', { bubbles: true }));
}
inputEl.addEventListener('paste', e => {
  const items = [...(e.clipboardData?.items || [])];
  // Files: stop the image landing in the editable div; the document-level
  // paste handler still receives the event and uploads it.
  if (items.some(i => i.kind === 'file')) { e.preventDefault(); return; }
  const text = e.clipboardData?.getData('text/plain');
  if (text == null) return;
  e.preventDefault(); insertPlainText(text); // plain text, never pasted HTML
});
inputEl.addEventListener('blur', () => {
  // Clear stray <br>/blank lines so placeholder + single-line height return.
  if (!composerText().trim()) { inputEl.textContent = ''; syncComposer(); }
});
syncComposer();
let typingTimer = null, isTyping = false, typingPeer = null, lastTypingSent = 0;
// v20 stuck-typing fix: false must go to the peer it was sent to (not
// whoever is active later), and must fire on send/blur/switch/hide/empty.
function stopTyping() {
  clearTimeout(typingTimer); typingTimer = null;
  if (!isTyping) return; isTyping = false;
  const to = typingPeer; typingPeer = null;
  if (to && ws?.readyState === 1) ws.send(JSON.stringify({ type: 'typing', to, typing: false }));
}
let typingHideTimer = null;
function hideTyping() {
  clearTimeout(typingHideTimer); typingHideTimer = null;
  const el = $('#typing'); if (el) el.hidden = true;
  pinIfStuck();
}
function showTyping(from) {
  const el = $('#typing'); if (!el) return;
  el.hidden = false; el.textContent = `${NAMES[from]} is typing…`;
  // Receiver-side expiry: even if the false is lost (app killed, socket
  // drop), the indicator dies on its own. Sender refreshes true while
  // actively typing, so this never cuts a live indicator.
  clearTimeout(typingHideTimer);
  typingHideTimer = setTimeout(hideTyping, 4000);
  pinIfStuck();
}
inputEl.addEventListener('input', () => {
  saveDraft(); // per-peer draft, saved as you type (v28)
  syncComposer();
  if (!composerText().trim()) { stopTyping(); return; }
  if (typingPeer && typingPeer !== active) stopTyping();
  const now = Date.now();
  if (!isTyping || now - lastTypingSent > 2000) { // refresh true for receiver expiry
    isTyping = true; typingPeer = active; lastTypingSent = now;
    if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'typing', to: active, typing: true }));
  }
  clearTimeout(typingTimer);
  typingTimer = setTimeout(stopTyping, 1200);
});
inputEl.addEventListener('blur', () => { saveDraft(); stopTyping(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) saveDraft(); });
// ----- photo/video/GIF upload with progress + optimistic placeholder -----
function uploadFile(file) {
  stopTyping();
  const isVideo = file.type.startsWith('video/');
  const isGif = file.type === 'image/gif';
  const max = isVideo ? 100 * 1024 * 1024 : 15 * 1024 * 1024;
  if (!file.type.startsWith('image/') && !isVideo) { alert('Only photos, GIFs and videos'); return; }
  if (file.size > max) { alert(isVideo ? 'Video max 100MB' : 'Photo/GIF max 15MB'); return; }
  const clientId = Math.random().toString(36).slice(2) + Date.now();
  const localUrl = URL.createObjectURL(file);
  const reply = replyTarget, wasAtBottom = nearBottom();
  const row = addBubble({ kind: isVideo ? 'video' : isGif ? 'gif' : 'image', text: '', clientId,
    created_at: Date.now(), localUrl, uploading: true,
    reply_to: reply?.id || null, reply_quote: reply }, true);
  scrollAfterSend(!!reply, wasAtBottom);
  cancelReply();
  const xhr = new XMLHttpRequest();
  xhr.open('POST', api(`/api/upload?to=${active}&clientId=${clientId}`) +
    (reply ? `&replyTo=${reply.id}` : ''));
  xhr.withCredentials = true;
  xhr.setRequestHeader('Content-Type', file.type);
  xhr.setRequestHeader('X-Filename', file.name || 'media');
  xhr.upload.onprogress = e => {
    if (e.lengthComputable) { const bar = row.querySelector('.upload-bar'); if (bar) bar.style.width = (e.loaded / e.total * 100) + '%'; }
  };
  xhr.onload = () => {
    URL.revokeObjectURL(localUrl);
    if (xhr.status !== 200) {
      row.dataset.failed = 'Failed: ' + (JSON.parse(xhr.responseText || '{}').error || xhr.status); refreshOutgoingStatus();
    } else {
      try { const msg = JSON.parse(xhr.responseText).message;
        const el = row.querySelector('img,video');
        if (el && msg?.media_id) el.src = api('/api/media/' + msg.media_id);
      } catch {}
    }
  };
  xhr.onerror = () => { URL.revokeObjectURL(localUrl); row.dataset.failed = 'Upload failed'; refreshOutgoingStatus(); };
  xhr.send(file);
}
// Attach while keyboard open (iOS): tapping + with the composer raised made
// the Photo Library sheet anchor midway, because iOS dismisses the keyboard
// for the picker while our kb-open shrink/translate was still applied.
// Fix: blur first, force kb-open off (suppressed so resize events during the
// keyboard-close animation can't re-add it), wait for the layout to settle
// at the bottom (~keyboard animation), THEN open the picker so it anchors
// to the settled composer. 340ms is inside the user-activation window.
// Keyboard already closed (desktop / no focus): open immediately, no delay.
let attachPending = false;
function resetAfterPicker() {
  kbSuppressed = false; attachPending = false;
  syncAppHeight(); setTimeout(syncAppHeight, 60); setTimeout(syncAppHeight, 320);
}
function openFilePicker(){ setField('#fileInput',true); $('#fileInput').click(); }
$('#attachBtn').onclick = () => {
  if (attachPending) return;
  const kbOpen = document.documentElement.classList.contains('kb-open') ||
    ['input', 'gifSearch'].includes(document.activeElement?.id);
  if (!kbOpen) { openFilePicker(); return; }
  attachPending = true;
  kbSuppressed = true;
  document.activeElement?.blur();
  document.documentElement.classList.remove('kb-open');
  syncAppHeight();
  setTimeout(() => { syncAppHeight(); openFilePicker(); }, 340);
  // Safety: if no change/cancel/focus ever arrives, don't stay suppressed.
  setTimeout(() => { if (attachPending) resetAfterPicker(); }, 60000);
};
$('#fileInput').addEventListener('change', e => { setField('#fileInput',false); resetAfterPicker(); for (const f of e.target.files) uploadFile(f); e.target.value = ''; });
$('#fileInput').addEventListener('cancel', () => { setField('#fileInput',false); resetAfterPicker(); });
// Picker dismissed without change/cancel (older iOS): returning focus /
// visibility means we're back -- composer must settle at the bottom.
window.addEventListener('focus', () => { if (kbSuppressed) resetAfterPicker(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') stopTyping();
  if (document.visibilityState === 'visible' && kbSuppressed) resetAfterPicker();
  // Tell the server at once: hidden => push notifications immediately
  // (no waiting out the stale-socket window), visible => reachable.
  if (ws?.readyState === 1)
    ws.send(JSON.stringify({ type: 'visibility', visible: document.visibilityState === 'visible' }));
});
window.addEventListener('pagehide', () => {
  stopTyping();
  if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'visibility', visible: false }));
});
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
    const r = await fetch(api(q ? '/api/gif/search?q=' + encodeURIComponent(q) : '/api/gif/trending'), { credentials: 'include' });
    const data = await r.json();
    if (!r.ok) { $('#gifMsg').textContent = data.error || 'GIFs unavailable'; return; }
    $('#gifMsg').textContent = data.gifs.length ? '' : 'No GIFs found';
    for (const g of data.gifs) {
      const img = document.createElement('img');
      img.src = g.preview || g.url; img.alt = g.title; img.loading = 'lazy';
      img.onclick = () => { $('#gifPicker').hidden = true; setField('#gifSearch',false); sendText(g.url, 'gif'); };
      $('#gifGrid').appendChild(img);
    }
  } catch { $('#gifMsg').textContent = 'GIFs unavailable'; }
}
$('#gifBtn').onclick = () => {
  const p = $('#gifPicker'); p.hidden = !p.hidden; setField('#gifSearch',!p.hidden);
  if (!p.hidden) { loadGifs(''); $('#gifSearch').focus(); }
};
$('#gifClose').onclick = () => { $('#gifPicker').hidden = true; setField('#gifSearch',false); };
$('#gifSearch').addEventListener('input', e => {
  clearTimeout(gifTimer);
  gifTimer = setTimeout(() => loadGifs(e.target.value.trim()), 350);
});
function notify(m) {
  // Background alerts come via Web Push (SW suppresses banner when visible);
  // a local Notification here would double-notify on desktop.
}
const swReady = ('serviceWorker' in navigator)
  ? navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' })
      .then(r => { r.update(); return navigator.serviceWorker.ready; }).catch(() => null)
  : Promise.resolve(null); // never stale SW/CSS

// ----- Web Push notifications (iPhone: Home Screen PWA, iOS 16.4+) -----
function urlB64ToBytes(s) {
  const pad = '='.repeat((4 - s.length % 4) % 4);
  const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}
async function postSubscription(sub) {
  const r = await fetch(api('/api/push/subscribe'), { method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sub.toJSON ? sub.toJSON() : sub) });
  return r.ok;
}
async function ensurePushSubscription() {
  const reg = await swReady;
  if (!reg?.pushManager) return false;
  const keyRes = await fetch(api('/api/push/key'), { credentials: 'include' });
  if (!keyRes.ok) return false;
  const { enabled, key } = await keyRes.json();
  if (!enabled || !key) return false;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe(
    { userVisibleOnly: true, applicationServerKey: urlB64ToBytes(key) });
  return postSubscription(sub);
}
async function initPush() {
  const banner = $('#pushBanner'), btn = $('#pushBtn'), text = $('#pushText');
  if (!banner || !('Notification' in window) || !('PushManager' in window)) return;
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
  if (Notification.permission === 'granted') {
    banner.hidden = true;
    ensurePushSubscription().catch(() => {}); // refresh server copy silently
    return;
  }
  if (Notification.permission === 'denied') {
    text.textContent = 'Notifications are blocked in Settings';
    btn.hidden = true; banner.hidden = false;
    return;
  }
  // permission === 'default': needs a tap (iOS requires user gesture + PWA)
  if (isIOS && !standalone) {
    text.textContent = 'Add to Home Screen to enable notifications';
    btn.hidden = true; banner.hidden = false;
    return;
  }
  text.textContent = 'Get notified of new messages';
  btn.hidden = false; banner.hidden = false;
  btn.onclick = async () => {
    btn.disabled = true; btn.textContent = 'Enabling…';
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { text.textContent = 'Notifications are blocked in Settings'; btn.hidden = true; return; }
      if (await ensurePushSubscription()) { banner.hidden = true; return; }
      text.textContent = 'Could not enable notifications — try again';
    } catch { text.textContent = 'Could not enable notifications — try again'; }
    btn.disabled = false; btn.textContent = 'Enable';
  };
}
if ('serviceWorker' in navigator)
  navigator.serviceWorker.addEventListener('message', e => {
    if (e.data?.type === 'push-resubscribe' && e.data.subscription)
      postSubscription(e.data.subscription).catch(() => {});
  });
fetch(api('/api/me'), { credentials: 'include' }).then(async r => { if (r.ok) start(await r.json()); });

// ----- WebRTC 1:1 voice/video calls (signaling over WebSocket) -----
let pc = null, localStream = null, callPeer = null, callId = null, callVideo = false;
let callStartedAt = null, callTimerInt = null, pendingOffer = null, muted = false, camOff = false;
let pendingIce = []; // candidates arriving before accept/remote description
async function flushIce() { const q = pendingIce; pendingIce = [];
  for (const c of q) { try { await pc.addIceCandidate(c); } catch {} } }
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
  await flushIce();
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  callSignal('answer', { sdp: pc.localDescription.toJSON() });
  pendingOffer = null;
}
function cleanupCall() {
  if (callTimerInt) clearInterval(callTimerInt);
  callTimerInt = null; callStartedAt = null; pendingOffer = null; pendingIce = [];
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
    await flushIce();
  } else if (m.kind === 'ice' && m.from === callPeer && m.candidate) {
    if (pc && pc.remoteDescription) { try { await pc.addIceCandidate(m.candidate); } catch {} }
    else if (pendingIce.length < 100) pendingIce.push(m.candidate);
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
