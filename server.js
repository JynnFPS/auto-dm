import 'dotenv/config';
import db from './lib/db.js';
import express from 'express';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { handleVerification, handleWebhook } from './lib/webhook.js';
import { startScheduler } from './lib/scheduler.js';
import { startTokenRefresher } from './lib/token.js';
import { loadConfig, saveConfig } from './lib/config.js';
import { graph, refreshButtonSupport, buttonTapsEnabled } from './lib/messenger.js';
import {
  getDashboardStats, getLeads, getRecentEvents, searchLeads, deleteUserData,
  listAccounts, getAccount, removeAccount, getAllAccountsWithTokens, updateAccountUsername,
  getFollowerStats, getFollowGateStats, getPostStats,
  getFunnel, getTrackedLink, recordClick, logEvent, getUsername,
  getReminderStats, getAbResults, listMedia,
} from './lib/db.js';
import { isBot, publicBase } from './lib/links.js';
import { startInsightsPoller, insightsStatus, avatarFor } from './lib/insights.js';
import { mountConnect } from './lib/connect.js';
import { mountLedger, mountKit } from './lib/ledger.js';
import { connectInstagram, problemBody } from './lib/accounts.js';
import { mountSetup, setupStep } from './lib/setup.js';
import { metaSecret, setByHand } from './lib/settings.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: false }));

// --- Public endpoints Meta needs ---
app.get('/webhook', handleVerification);
app.post('/webhook', handleWebhook);
app.get('/privacy', (req, res) => res.sendFile(join(__dirname, 'public', 'privacy.html')));

// One-click Connect for UGC Ledger (public: the app and the person's browser call these). See lib/connect.js.
mountConnect(app);

// The media kit you share with brands (public, only at its own link). See lib/ledger.js.
mountKit(app, join(__dirname, 'public', 'kit.html'));

// Tracked link: count the tap, then send them straight on to the real page.
app.get('/l/:code', (req, res) => {
  const link = getTrackedLink(req.params.code);
  if (!link) return res.status(404).type('text').send('This link has expired.');
  res.set('Cache-Control', 'no-store');
  res.redirect(302, link.url);
  if (isBot(req.get('user-agent'))) return;
  recordClick(link.code);
  logEvent(link.account_id, 'link_clicked', {
    igUserId: link.ig_user_id,
    username: link.ig_user_id ? getUsername(link.account_id, link.ig_user_id) : null,
    postId: link.post_id,
  });
});

// App install files (public so the browser can read them before sign-in).
app.get('/manifest.webmanifest', (req, res) => res.type('application/manifest+json').sendFile(join(__dirname, 'public', 'manifest.webmanifest')));
app.use('/icons', express.static(join(__dirname, 'public', 'icons')));

// Meta calls this when someone asks to delete their data.
app.post('/data-deletion', (req, res) => {
  const payload = parseSignedRequest(req.body.signed_request);
  if (!payload?.user_id) return res.sendStatus(400);

  deleteUserData(String(payload.user_id));
  const code = randomUUID();
  res.json({ url: `${req.protocol}://${req.get('host')}/privacy#deletion`, confirmation_code: code });
});

function parseSignedRequest(signed) {
  const secret = metaSecret();
  if (!signed || !secret) return null;
  const [sig, body] = signed.split('.');
  if (!sig || !body) return null;
  const expected = createHmac('sha256', secret).update(body).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return JSON.parse(Buffer.from(body, 'base64url').toString('utf-8'));
}

// --- Dashboard (password protected) ---
const SESSION_COOKIE = 'autodm_session';

function sessionToken() {
  return createHmac('sha256', process.env.DASHBOARD_PASSWORD).update('dashboard-session').digest('hex');
}

function sameText(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

function readCookie(req, name) {
  const match = (req.get('Cookie') || '').split(/;\s*/).find(c => c.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : '';
}

function requirePassword(req, res, next) {
  if (!process.env.DASHBOARD_PASSWORD) return res.status(503).sendFile(join(__dirname, 'public', 'no-password.html'));
  if (sameText(readCookie(req, SESSION_COOKIE), sessionToken())) return next();
  if (req.originalUrl.startsWith('/api')) return res.sendStatus(401);
  res.redirect(req.path === '/phone' ? '/login?next=phone' : '/login');
}

app.set('trust proxy', 1);
app.get('/login', (req, res) => res.sendFile(join(__dirname, 'public', 'login.html')));

// Ten wrong passwords in 15 minutes from one address locks that address out for the rest of them.
const wrong = new Map();
app.post('/login', (req, res) => {
  const password = process.env.DASHBOARD_PASSWORD;
  const phone = req.body.next === 'phone';
  const now = Date.now();
  for (const [ip, w] of wrong) if (now > w.until) wrong.delete(ip);
  const seen = wrong.get(req.ip);
  if (seen && seen.count >= 10) return res.status(429).type('text').send('Too many wrong passwords. Try again in 15 minutes.');
  if (!password || !sameText(req.body.password || '', password)) {
    wrong.set(req.ip, { count: (seen?.count || 0) + 1, until: seen?.until || now + 15 * 60 * 1000 });
    return res.redirect(`/login?error=1${phone ? '&next=phone' : ''}`);
  }
  wrong.delete(req.ip);
  res.cookie(SESSION_COOKIE, sessionToken(), {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure,
    maxAge: 30 * 24 * 60 * 60 * 1000,
  });
  res.redirect(phone ? '/phone' : '/dashboard/');
});

app.post('/logout', (req, res) => {
  res.clearCookie(SESSION_COOKIE);
  res.redirect('/login');
});

// Until the Meta app and an Instagram account are in, the dashboard has nothing to show: go to setup.
app.get(['/dashboard', '/dashboard/'], requirePassword, (req, res, next) => (['app', 'account'].includes(setupStep()) ? res.redirect('/setup') : next()));
app.get('/setup', requirePassword, (req, res) => (setByHand() ? res.redirect('/dashboard/') : res.sendFile(join(__dirname, 'public', 'setup.html'))));
app.use('/dashboard', requirePassword, express.static(join(__dirname, 'dashboard')));
app.use('/api', requirePassword);
app.get('/phone', requirePassword, (req, res) => res.sendFile(join(__dirname, 'public', 'phone.html')));
mountLedger(app);
mountSetup(app);

// --- Accounts ---
app.get('/api/accounts', (req, res) => res.json(listAccounts()));

// Add an Instagram account: checks the token, subscribes it to webhooks, gives it starter settings.
app.post('/api/accounts', async (req, res) => {
  try {
    const r = await connectInstagram(req.body?.token, req.body?.igId);
    if (r.choose) return res.status(400).json({ error: 'This token opens several accounts. Type the ID of the one to add.', needId: true, choose: r.choose });
    res.json(r);
  } catch (err) { res.status(400).json(problemBody(err)); }
});

app.delete('/api/accounts/:id', (req, res) => {
  if (!getAccount(req.params.id)) return res.sendStatus(404);
  removeAccount(req.params.id);
  res.sendStatus(204);
});

// Everything below is for one account, chosen with ?account=<id>.
function withAccount(req, res, next) {
  const account = getAccount(req.query.account);
  if (!account) return res.status(404).json({ error: 'Unknown account' });
  req.accountId = account.ig_id;
  next();
}

// Recent posts, for choosing which reels a rule answers on.
app.get('/api/media', withAccount, (req, res) => res.json(listMedia(req.accountId)));

// A/B results per rule over the last 30 days.
app.get('/api/ab', withAccount, (req, res) => res.json(getAbResults(req.accountId, 30)));

app.get('/api/stats', withAccount, (req, res) => {
  const days = [7, 14, 30].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
  res.json({
    ...getDashboardStats(req.accountId),
    followers: getFollowerStats(req.accountId, days),
    followGate: getFollowGateStats(req.accountId, days),
    funnel: getFunnel(req.accountId, days),
    insights: insightsStatus(req.accountId),
    reminders: getReminderStats(req.accountId, days),
    posts: getPostStats(req.accountId, days),
  });
});

app.get('/api/leads', withAccount, (req, res) => {
  const { q, limit = 100, offset = 0 } = req.query;
  res.json(q ? searchLeads(req.accountId, q) : getLeads(req.accountId, Number(limit), Number(offset)));
});

app.get('/api/events', withAccount, (req, res) => res.json(getRecentEvents(req.accountId, Number(req.query.limit) || 50)));

app.get('/api/config', withAccount, (req, res) => res.json({
  ...loadConfig(req.accountId),
  accountUsername: getAccount(req.accountId).username,
  accountAvatar: avatarFor(req.accountId),
  buttonTaps: buttonTapsEnabled(req.accountId),
  publicBase: publicBase(),
}));

app.put('/api/config', withAccount, (req, res) => {
  const result = saveConfig(req.accountId, req.body || {});
  if (!result.ok) return res.status(400).json({ errors: result.errors });
  res.json(result.config);
});

app.get('/', (req, res) => res.redirect('/dashboard'));

const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Dashboard: http://localhost:${PORT}/dashboard`);
  if (!process.env.DASHBOARD_PASSWORD) console.warn('No DASHBOARD_PASSWORD yet: set one to open the dashboard');
  else if (setupStep() !== 'done') console.log('Setup is not finished: open /setup');
});

// Use in-message buttons only where Meta delivers the taps.
for (const account of getAllAccountsWithTokens()) {
  refreshButtonSupport(account).then(on => {
    if (!on) console.log(`@${account.username || account.ig_id}: button taps not subscribed; follow button shows under the message`);
  });
}

// Fill in usernames for accounts that were moved over without one.
for (const account of getAllAccountsWithTokens().filter(a => !a.username)) {
  graph(account.token, 'GET', `/${account.ig_id}?fields=username`)
    .then(p => updateAccountUsername(account.ig_id, p.username))
    .catch(err => console.error(`Could not look up username for ${account.ig_id}:`, err.message));
}

startScheduler();
startTokenRefresher();
startInsightsPoller();

// Railway (and Ctrl+C) stop the server with a signal when a new version goes live. Finish open requests,
// close the database cleanly and exit 0, so a planned restart isn't reported as a crash.
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal}: shutting down`);
    server.close(() => { try { db.close(); } catch {} process.exit(0); });
    setTimeout(() => { try { db.close(); } catch {} process.exit(0); }, 8000).unref();
  });
}
