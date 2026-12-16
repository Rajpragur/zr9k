'use strict';
/* Runtime config for split deploy (Vercel frontend + AWS backend).
   - Local dev / all-on-AWS: leave apiBase/wsBase empty = same origin.
   - Production zr9k.in on Vercel: auto-detected below, talks directly
     to api.zr9k.in on AWS Mumbai (no Vercel proxy hop for WS/uploads).
   - Vercel preview URL (*.vercel.app): set apiBase/wsBase explicitly here
     before deploying the preview, e.g.
       apiBase: 'https://api.zr9k.in', wsBase: 'wss://api.zr9k.in'
     and add that preview origin to FRONTEND_ORIGIN on the backend
     (plus COOKIE_SAMESITE=None there, see DEPLOY.md). */
window.RAJ_CHAT_CONFIG = {
  apiBase: '',
  wsBase: '',
};
if (location.hostname === 'zr9k.in' || location.hostname === 'www.zr9k.in') {
  window.RAJ_CHAT_CONFIG.apiBase = 'https://api.zr9k.in';
  window.RAJ_CHAT_CONFIG.wsBase = 'wss://api.zr9k.in';
}
