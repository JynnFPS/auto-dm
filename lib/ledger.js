// For UGC Ledger (the Mac app): what the DMs did per video, whether they're still going out, and the small
// summary behind the phone page. Everything here sits behind the dashboard password (see server.js).
import db, { listAccounts, getPostStats, getFollowerStats, getFunnel } from './db.js';
import { loadConfig } from './config.js';
import { signInProblem } from './insights.js';
import { setupStep } from './setup.js';
import { setByHand } from './settings.js';

db.exec("CREATE TABLE IF NOT EXISTS phone_summary (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')))");

// The media kit a brand can open without a password. At most one, at an address only its link gives away.
db.exec("CREATE TABLE IF NOT EXISTS media_kit (id INTEGER PRIMARY KEY CHECK (id = 1), slug TEXT NOT NULL, json TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')))");
const KIT_FIELDS = ['name', 'bio', 'contact', 'at', 'stats', 'videos', 'brands', 'accounts'];

// Comment replies Instagram refused in the last day, per account.
export function noteFailure(accountId, message) {
  db.prepare('DELETE FROM dm_failures WHERE at < ?').run(Date.now() - 864e5);
  db.prepare('INSERT INTO dm_failures (account_id, at, message) VALUES (?, ?, ?)').run(accountId, Date.now(), String(message).slice(0, 200));
}

// A message that promises {link} while no link is saved: it can't be sent until one is.
function needsLink(accountId) {
  const c = loadConfig(accountId);
  const promises = (text, link) => String(text || '').includes('{link}') && !link;
  return (c.rules || []).some(r => promises(r.reply, r.link || c.link) || promises(r.replyB, r.link || c.link))
    || !!(c.replyToAll?.enabled && promises(c.replyToAll.message, c.link));
}

function health(accountId) {
  const last = type => (db.prepare("SELECT CAST(strftime('%s', MAX(created_at)) AS INTEGER) t FROM events WHERE account_id = ? AND type = ?").get(accountId, type).t || 0) * 1000;
  // A usual day: the seven days before today, so a quiet spell doesn't lower its own bar.
  const week = db.prepare("SELECT COUNT(*) c FROM events WHERE account_id = ? AND type = 'comment' AND created_at >= datetime('now', '-8 days') AND created_at < datetime('now', '-1 day')").get(accountId).c;
  const failed = db.prepare('SELECT at, message FROM dm_failures WHERE account_id = ? AND at >= ? ORDER BY at').all(accountId, Date.now() - 864e5);
  return {
    lastComment: last('comment'), lastDm: last('dm_sent'), perDay: week / 7,
    failed24: failed.length, lastFail: failed.at(-1)?.at || 0, lastError: failed.at(-1)?.message || '',
    signedOut: signInProblem(accountId), needsLink: needsLink(accountId),
  };
}

const followers = accountId => db.prepare('SELECT followers f FROM follower_snapshots WHERE account_id = ? ORDER BY taken_at DESC LIMIT 1').get(accountId)?.f ?? null;

// Before the password check: the media kit page and its numbers, only at the exact link.
export function mountKit(app, page) {
  const kit = slug => /^[a-z0-9]{16,40}$/.test(slug) ? db.prepare('SELECT json FROM media_kit WHERE slug = ?').get(slug) : null;
  app.get('/kit/:slug', (req, res) => {
    res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
    if (!kit(req.params.slug)) return res.status(404).type('text').send("This media kit isn't shared any more.");
    res.sendFile(page);
  });
  app.get('/kit/:slug/data', (req, res) => {
    const row = kit(req.params.slug);
    if (!row) return res.sendStatus(404);
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }).json(JSON.parse(row.json));
  });
}

// The last 7 days: followers gained, people sent a DM, people who tapped a link.
function week(id) {
  const f = getFollowerStats(id, 7), n = getFunnel(id, 7);
  return { followers: f && { change: f.change, since: f.since }, dmed: n.dmed, tapped: n.clicked };
}

export function mountLedger(app) {
  // What people wrote in the last 60 days, without who wrote it, for finding the questions they ask.
  app.get('/api/ledger/comments', (req, res) => res.json({
    comments: db.prepare(`SELECT comment_text text, COUNT(*) n FROM events
      WHERE type = 'comment' AND LENGTH(TRIM(comment_text)) >= 8 AND created_at >= datetime('now', '-60 days')
      GROUP BY LOWER(TRIM(comment_text)) ORDER BY MAX(created_at) DESC LIMIT 1500`).all().map(c => ({ text: c.text.slice(0, 300), n: c.n })),
  }));

  // {kit: {slug, …}} shares or refreshes the media kit; {kit: null} takes it down.
  app.put('/api/ledger/kit', (req, res) => {
    const k = req.body?.kit;
    if (k === null) { db.prepare('DELETE FROM media_kit').run(); return res.sendStatus(204); }
    if (!k || typeof k !== 'object' || !/^[a-z0-9]{16,40}$/.test(k.slug || '')) return res.status(400).json({ error: 'Not a media kit' });
    const clean = Object.fromEntries(KIT_FIELDS.filter(f => k[f] != null).map(f => [f, k[f]]));
    db.prepare("INSERT INTO media_kit (id, slug, json) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET slug = excluded.slug, json = excluded.json, updated_at = datetime('now')").run(k.slug, JSON.stringify(clean));
    res.sendStatus(204);
  });

  app.get('/api/ledger', (req, res) => res.json({
    setup: setupStep(), shares: !setByHand(),
    accounts: listAccounts().map(a => ({
      ig_id: a.ig_id, username: a.username, followers: followers(a.ig_id), week: week(a.ig_id), health: health(a.ig_id),
      posts: getPostStats(a.ig_id, 365, 500).filter(p => p.permalink)
        .map(p => ({ permalink: p.permalink, comments: p.comments, dms: p.dms, follows: p.follows, clicks: p.clicks })),
    })),
  }));

  app.get('/api/ledger/phone', (req, res) => {
    const row = db.prepare('SELECT json FROM phone_summary WHERE id = 1').get();
    res.set('Cache-Control', 'no-store').json(row ? JSON.parse(row.json) : null);
  });

  // The app sends a fresh summary after each sync. {summary: null} removes it.
  app.put('/api/ledger/phone', (req, res) => {
    const s = req.body?.summary;
    if (s === null) { db.prepare('DELETE FROM phone_summary').run(); return res.sendStatus(204); }
    if (!s || typeof s !== 'object' || s.v !== 1) return res.status(400).json({ error: 'Not a summary' });
    db.prepare("INSERT INTO phone_summary (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = datetime('now')").run(JSON.stringify(s));
    res.sendStatus(204);
  });
}
