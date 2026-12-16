'use strict';
/* Runtime config for split deploy (Vercel frontend + AWS backend).
   - Local dev / all-on-AWS: leave apiBase/wsBase empty = same origin.
   - Production qx7m.chat on Vercel: auto-detected below, talks directly
     to api.qx7m.chat on AWS Mumbai (no Vercel proxy hop for WS/uploads).
   - Vercel preview URL (*.vercel.app): set apiBase/wsBase explicitly here
     before deploying the preview, e.g.
       apiBase: 'https://api.qx7m.chat', wsBase: 'wss://api.qx7m.chat'
     and add that preview origin to FRONTEND_ORIGIN on the backend
     (plus COOKIE_SAMESITE=None there, see DEPLOY.md). */
window.RAJ_CHAT_CONFIG = {
  apiBase: '',
  wsBase: '',
};
if (location.hostname === 'qx7m.chat' || location.hostname === 'www.qx7m.chat') {
  window.RAJ_CHAT_CONFIG.apiBase = 'https://api.qx7m.chat';
  window.RAJ_CHAT_CONFIG.wsBase = 'wss://api.qx7m.chat';
}
