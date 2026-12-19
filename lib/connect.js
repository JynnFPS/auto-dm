import { listAccounts } from './db.js';
// One-click Connect for UGC Ledger (the Mac app). The app can't hold app secrets (it's open source), so
// this server does the OAuth part:
//   1. The app opens  /connect/<platform>?state=<random>  in the browser. We send it to the platform's
//      permission screen with our redirect address.
//   2. The platform sends the person back to  /connect/<platform>/callback . We trade the code for a token
//      with the secret (kept in Railway's variables), and keep the result for a few minutes under the state.
//   3. The app, which made the state up and is the only one who knows it, picks the result up once from
//      /connect/result?state=<random>  and keeps the token in the Mac's Keychain. We keep nothing after that.
// TikTok tokens are renewed through  POST /connect/tiktok/refresh , since renewing also needs the secret.
//
// Railway variables: META_APP_ID + META_CONFIG_ID (the Meta app and its Instagram "Unified login"
// configuration) with META_APP_SECRET, and TIKTOK_CLIENT_KEY + TIKTOK_CLIENT_SECRET.

const STATE = /^[A-Za-z0-9_-]{32,128}$/;
const KEEP_MS = 10 * 60 * 1000;
const results = new Map();   // state -> { at, done?: tokens, error?: string }

const ig = () => ({ id: process.env.META_APP_ID, config: process.env.META_CONFIG_ID, secret: process.env.META_APP_SECRET });
const GRAPH = 'https://graph.facebook.com/v21.0';
const tt = () => ({ id: process.env.TIKTOK_CLIENT_KEY, secret: process.env.TIKTOK_CLIENT_SECRET });
const PLATFORMS = {
  instagram: { name: 'Instagram', ready: () => !!(ig().id && ig().config && ig().secret) },
  tiktok: { name: 'TikTok', ready: () => !!(tt().id && tt().secret) },
};

function base(req) {
  return (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
}
const redirectFor = (req, p) => `${base(req)}/connect/${p}/callback`;

function sweep() {
  const now = Date.now();
  for (const [k, v] of results) if (now - v.at > KEEP_MS) results.delete(k);
}

async function form(url, fields) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error_description || j.error_message || j.error?.message || (typeof j.error === 'string' ? j.error : '') || `HTTP ${r.status}`);
  return j;
}
async function get(url, params, bearer) {
  const u = new URL(url); for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
  const r = await fetch(u, { headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error?.code && j.error.code !== 'ok') throw new Error(j.error?.message || `HTTP ${r.status}`);
  return j;
}

// Unified login hands back a code for graph.facebook.com. The token is either an Instagram one (IG…, read on
// graph.instagram.com) or a Facebook one (EAA…, read on graph.facebook.com through the linked Instagram account).
async function finishInstagram(req, code) {
  const { id, secret } = ig();
  const r = await get(`${GRAPH}/oauth/access_token`, { client_id: id, client_secret: secret, redirect_uri: redirectFor(req, 'instagram'), code });
  const token = r.access_token;
  if (String(token).startsWith('IG')) {
    let access = token, expires = r.expires_in || 3600;
    try { const long = await get('https://graph.instagram.com/access_token', { grant_type: 'ig_exchange_token', client_secret: secret, access_token: token }); access = long.access_token; expires = long.expires_in || 5184000; } catch {}
    const me = await get('https://graph.instagram.com/me', { fields: 'user_id,username', access_token: access });
    return { access, expires_in: expires, user_id: String(me.user_id || me.id || ''), name: me.username || '', host: 'graph.instagram.com' };
  }
  let access = token, expires = r.expires_in || 3600;
  try { const long = await get(`${GRAPH}/oauth/access_token`, { grant_type: 'fb_exchange_token', client_id: id, client_secret: secret, fb_exchange_token: token }); access = long.access_token; expires = long.expires_in || 5184000; } catch {}
  // Unified login's token belongs to the business portfolio, and this is Meta's list of the accounts shared with it.
  // The token's own record and the linked Pages are the fallbacks.
  const found = new Map();   // id -> username
  const look = async (igId) => {
    if (found.has(String(igId))) return;
    try { const a = await lookupInstagram(access, igId); found.set(a.id, a.name); } catch (e) { console.log('Instagram connect: lookup failed for one account:', e.message); }
  };
  try {
    const r2 = await get(`${GRAPH}/me/assigned_instagram_accounts`, { fields: 'id,username', limit: 100, access_token: access });
    for (const a of r2.data || []) if (a.id) found.set(String(a.id), a.username || '');
    console.log(`Instagram connect: ${found.size} shared account(s)`);
  } catch (e) { console.log('Instagram connect: shared accounts lookup failed:', e.message); }
  try {
    const dbg = await get(`${GRAPH}/debug_token`, { input_token: access, access_token: `${id}|${secret}` });
    const scopes = dbg.data?.granular_scopes || [];
    console.log('Instagram connect: scopes', scopes.map((g) => `${g.scope}(${(g.target_ids || []).length})`).join(', '));
    // 0 means it never expires (the login configuration decides). Otherwise it's the real end date.
    const at = dbg.data?.expires_at;
    if (at === 0) expires = 10 * 365 * 86400;
    else if (at > Date.now() / 1000) expires = Math.floor(at - Date.now() / 1000);
    if (!found.size) for (const igId of new Set(scopes.filter((g) => /^instagram/.test(g.scope)).flatMap((g) => g.target_ids || []))) await look(igId);
  } catch (e) { console.log('Instagram connect: debug_token failed:', e.message); }
  if (!found.size) {
    try {
      const pages = await get(`${GRAPH}/me/accounts`, { fields: 'instagram_business_account{id,username}', access_token: access });
      for (const x of pages.data || []) if (x.instagram_business_account) found.set(String(x.instagram_business_account.id), x.instagram_business_account.username || '');
    } catch (e) { console.log('Instagram connect: page lookup failed:', e.message); }
  }
  const done = { access, expires_in: expires, host: 'graph.facebook.com' };
  if (found.size === 1) { const [[user_id, name]] = found; return { ...done, user_id, name }; }
  // Several accounts, or Meta didn't name any (a permission with no list covers every account approved).
  // Never guess: the person picks one, from the accounts this sign-in can open or by its ID.
  if (!found.size) {
    const known = [process.env.INSTAGRAM_ACCOUNT_ID, ...listAccounts().map((x) => x.ig_id)].filter(Boolean);
    for (const igId of new Set(known.map(String))) await look(igId);
  }
  return { choose: { ...done, accounts: [...found].map(([id, name]) => ({ id, name })) } };
}

async function lookupInstagram(access, igId) {
  const a = await get(`${GRAPH}/${igId}`, { fields: 'id,username', access_token: access });
  if (!a.id || !a.username) throw new Error('not an Instagram account');
  return { id: String(a.id), name: a.username };
}

async function finishTikTok(req, code) {
  const { id, secret } = tt();
  const r = await form('https://open.tiktokapis.com/v2/oauth/token/', {
    client_key: id, client_secret: secret, code, grant_type: 'authorization_code', redirect_uri: redirectFor(req, 'tiktok'),
  });
  const u = await get('https://open.tiktokapis.com/v2/user/info/', { fields: 'open_id,display_name' }, r.access_token);
  return { access: r.access_token, refresh: r.refresh_token, expires_in: r.expires_in || 86400, user_id: r.open_id || '', name: u.data?.user?.display_name || '' };
}

function page(res, title, body, status = 200, css = '', after = '') {
  res.status(status).type('html').set('Cache-Control', 'no-store').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title><style>:root{color-scheme:light dark}body{font:15px/1.5 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;margin:0;min-height:100svh;display:grid;place-items:center;background:light-dark(#F2F3F5,#0A0B0D);color:light-dark(#1B1C20,#EDEEF0)}
main{width:min(380px,100% - 56px);padding:28px}h1{font-size:20px;margin:0 0 8px;letter-spacing:-.01em}p{margin:0;color:light-dark(#6B6F79,#8A8F98)}${css}</style>
<main><h1>${title}</h1><p>${body}</p>${after}</main>`);
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const CHOOSE_CSS = `form{margin:20px 0 0}label{display:block}.acc{display:flex;gap:10px;align-items:center;padding:10px 0;overflow-wrap:anywhere}
input[type=radio]{margin:0;width:16px;height:16px;flex:none;accent-color:light-dark(#1B1C20,#EDEEF0)}.id{margin:12px 0 6px}small{display:block;margin:6px 0 0;font-size:13px;color:light-dark(#6B6F79,#8A8F98)}
input[type=text]{box-sizing:border-box;width:100%;font:inherit;padding:9px 11px;border-radius:8px;border:1px solid light-dark(#8A8F98,#6B6F79);background:light-dark(#fff,#15171A);color:inherit}
button{margin:20px 0 0;font:inherit;font-weight:600;white-space:nowrap;padding:9px 16px;border:0;border-radius:8px;cursor:pointer;background:light-dark(#1B1C20,#EDEEF0);color:light-dark(#fff,#0A0B0D)}
:focus-visible{outline:2px solid #3B82F6;outline-offset:2px}.err{margin:16px 0 0;color:light-dark(#B42318,#F97066)}`;
function choosePage(res, state, slot, error = '', typed = '') {
  const rows = slot.choose.accounts.map((a) => `<label class="acc"><input type="radio" name="account" value="${esc(a.id)}">@${esc(a.name || a.id)}</label>`).join('');
  return page(res, 'Which Instagram account?', 'Pick the account to connect to UGC Ledger.', error ? 400 : 200, CHOOSE_CSS, `${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
<form method="post" action="/connect/instagram/choose"><input type="hidden" name="state" value="${esc(state)}">${rows}
${rows ? '<label class="acc"><input type="radio" name="account" value="other" id="other">A different account</label>' : '<input type="hidden" name="account" value="other">'}
<label class="id" for="ig">Instagram account ID</label><input type="text" id="ig" name="ig_id" inputmode="numeric" autocomplete="off" value="${esc(typed)}" onfocus="const o=document.getElementById('other');if(o)o.checked=true">
<small>In Meta Business Suite: Settings, Instagram accounts, then click the account.</small>
<button>Connect account</button></form>`);
}

export function mountConnect(app) {
  // Which platforms this server can connect (the app shows Connect for these without asking for keys).
  app.get('/connect/platforms', (req, res) => {
    res.set('Cache-Control', 'no-store').json(Object.fromEntries(Object.entries(PLATFORMS).map(([k, v]) => [k, v.ready()])));
  });

  app.get('/connect/result', (req, res) => {
    sweep();
    const state = String(req.query.state || '');
    res.set('Cache-Control', 'no-store');
    if (!STATE.test(state)) return res.status(400).json({ error: 'bad state' });
    const r = results.get(state);
    if (!r) return res.status(404).json({ error: 'unknown' });
    if (!r.done && !r.error) return res.status(202).json({ pending: true });
    results.delete(state);   // handed over once
    return r.error ? res.json({ error: r.error }) : res.json(r.done);
  });

  app.post('/connect/tiktok/refresh', async (req, res) => {
    const refresh = String(req.body?.refresh_token || '');
    if (!refresh || refresh.length > 400 || !PLATFORMS.tiktok.ready()) return res.status(400).json({ error: 'bad request' });
    try {
      const { id, secret } = tt();
      const r = await form('https://open.tiktokapis.com/v2/oauth/token/', { client_key: id, client_secret: secret, grant_type: 'refresh_token', refresh_token: refresh });
      res.json({ access: r.access_token, refresh: r.refresh_token, expires_in: r.expires_in || 86400, user_id: r.open_id || '' });
    } catch (e) {
      res.status(401).json({ error: e.message });
    }
  });

  app.get('/connect/:platform', (req, res) => {
    const p = req.params.platform, info = PLATFORMS[p], state = String(req.query.state || '');
    if (!info) return res.sendStatus(404);
    if (!STATE.test(state)) return page(res, 'Start from UGC Ledger', 'Open this from Connect in UGC Ledger.', 400);
    if (!info.ready()) return page(res, `${info.name} isn't set up here yet`, `This server doesn't have the ${info.name} app keys yet.`, 503);
    sweep();
    results.set(state, { at: Date.now() });
    const u = p === 'instagram' ? new URL('https://www.facebook.com/dialog/oauth') : new URL('https://www.tiktok.com/v2/auth/authorize/');
    // No prompt=login: it forces a new Facebook login, and Meta then showed "Feature Unavailable" to the app's own admin.
    const q = p === 'instagram'
      ? { client_id: ig().id, config_id: ig().config, display: 'popup', override_default_response_type: 'true', redirect_uri: redirectFor(req, p), response_type: 'code', state }
      : { client_key: tt().id, redirect_uri: redirectFor(req, p), response_type: 'code', scope: 'user.info.basic,video.list', state, disable_auto_auth: '1' };
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    res.redirect(302, u.toString());
  });

  app.get('/connect/:platform/callback', async (req, res) => {
    const p = req.params.platform, info = PLATFORMS[p], state = String(req.query.state || '');
    if (!info) return res.sendStatus(404);
    const slot = STATE.test(state) ? results.get(state) : null;
    if (!slot) return page(res, 'This sign-in expired', 'Go back to UGC Ledger and press Connect again.', 400);
    if (req.query.error) {
      slot.error = `Sign-in was declined: ${String(req.query.error_description || req.query.error).slice(0, 200)}`;
      return page(res, 'Not connected', 'You declined, so nothing was connected. You can close this tab.');
    }
    try {
      const r = p === 'instagram' ? await finishInstagram(req, String(req.query.code || '')) : await finishTikTok(req, String(req.query.code || ''));
      if (r.choose) { slot.choose = r.choose; return choosePage(res, state, slot); }
      slot.done = r;
      return page(res, `Connected${slot.done.name ? ` @${esc(slot.done.name)}` : ''}`, 'You can close this tab and go back to UGC Ledger. Your videos are on their way.');
    } catch (e) {
      slot.error = `${info.name} sign-in failed: ${e.message}`.slice(0, 300);
      console.error(slot.error);
      return page(res, 'Something went wrong', `${esc(slot.error)}. Go back to UGC Ledger and try again.`, 502);
    }
  });

  // The account picked on the chooser. The token stays here, under the state, until then.
  app.post('/connect/instagram/choose', async (req, res) => {
    sweep();
    const state = String(req.body?.state || ''), slot = STATE.test(state) ? results.get(state) : null;
    if (!slot?.choose) return page(res, 'This sign-in expired', 'Go back to UGC Ledger and press Connect again.', 400);
    const typed = String(req.body.ig_id || '').trim(), picked = String(req.body.account || '');
    if (!picked) return choosePage(res, state, slot, 'Pick an account first.', typed);
    const { accounts, ...done } = slot.choose;
    let acc = accounts.find((a) => a.id === picked);
    if (!acc) {
      if (!/^\d{5,25}$/.test(typed)) return choosePage(res, state, slot, 'Type the account ID. It is numbers only.', typed);
      try { acc = await lookupInstagram(done.access, typed); } catch (e) {
        console.log('Instagram connect: chosen account lookup failed:', e.message);
        return choosePage(res, state, slot, "Meta wouldn't open that account. Check the ID, and that the account is Professional and in your business portfolio.", typed);
      }
    }
    slot.done = { ...done, user_id: acc.id, name: acc.name };
    delete slot.choose;
    return page(res, `Connected @${esc(acc.name)}`, 'You can close this tab and go back to UGC Ledger. Your videos are on their way.');
  });
}
