import Database from 'better-sqlite3';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
// Railway names the storage volume it attached; DB_PATH is for setting the place by hand.
const VOLUME = process.env.RAILWAY_VOLUME_MOUNT_PATH;
const DB_PATH = process.env.DB_PATH || (VOLUME ? join(VOLUME, 'data.db') : join(ROOT, 'data.db'));

// Hosted (Railway): the database lives on a volume. The first time, it starts from the copy of this Mac's
// database that move-to-railway.sh uploads as seed/seed.sqlite; after that the seed is ignored and deleted.
mkdirSync(dirname(DB_PATH), { recursive: true });
const SEED = join(ROOT, 'seed', 'seed.sqlite');
if (process.env.DB_PATH && existsSync(SEED)) {
  if (!existsSync(DB_PATH)) { copyFileSync(SEED, DB_PATH); console.log('Database started from the uploaded copy.'); }
  try { rmSync(join(ROOT, 'seed'), { recursive: true, force: true }); } catch {}
}

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS leads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ig_user_id TEXT UNIQUE NOT NULL,
    username TEXT,
    email TEXT,
    first_seen_at TEXT DEFAULT (datetime('now')),
    last_active_at TEXT DEFAULT (datetime('now')),
    source TEXT,
    notes TEXT
  );

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    ig_user_id TEXT,
    username TEXT,
    post_id TEXT,
    comment_text TEXT,
    dm_sent TEXT,
    rule_matched TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ig_user_id TEXT NOT NULL,
    flow_id TEXT NOT NULL,
    current_step INTEGER DEFAULT 0,
    started_at TEXT DEFAULT (datetime('now')),
    last_message_at TEXT DEFAULT (datetime('now')),
    status TEXT DEFAULT 'active'
  );

  CREATE TABLE IF NOT EXISTS scheduled_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ig_user_id TEXT NOT NULL,
    message TEXT NOT NULL,
    send_at TEXT NOT NULL,
    sent INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  );
`);

// --- Migration to multiple accounts (schema version 1) ---
function migrate() {
  if (db.pragma('user_version', { simple: true }) >= 1) return;

  const legacyId = process.env.INSTAGRAM_ACCOUNT_ID || null;
  const tokenFile = join(ROOT, 'token.json');
  const legacyToken = existsSync(tokenFile)
    ? JSON.parse(readFileSync(tokenFile, 'utf-8')).token
    : process.env.INSTAGRAM_ACCESS_TOKEN || null;
  const configFile = join(ROOT, 'config.json');
  const legacyConfig = existsSync(configFile) ? readFileSync(configFile, 'utf-8') : '{}';

  db.transaction(() => {
    db.exec(`
      CREATE TABLE accounts (
        ig_id TEXT PRIMARY KEY,
        username TEXT,
        token TEXT NOT NULL,
        config TEXT NOT NULL,
        token_refreshed_at TEXT DEFAULT (datetime('now')),
        created_at TEXT DEFAULT (datetime('now'))
      );

      ALTER TABLE events ADD COLUMN account_id TEXT;
      ALTER TABLE conversations ADD COLUMN account_id TEXT;
      ALTER TABLE conversations ADD COLUMN data TEXT;
      ALTER TABLE scheduled_messages ADD COLUMN account_id TEXT;

      CREATE TABLE leads_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT,
        ig_user_id TEXT NOT NULL,
        username TEXT,
        email TEXT,
        first_seen_at TEXT DEFAULT (datetime('now')),
        last_active_at TEXT DEFAULT (datetime('now')),
        source TEXT,
        notes TEXT,
        UNIQUE (account_id, ig_user_id)
      );
      INSERT INTO leads_new (id, ig_user_id, username, email, first_seen_at, last_active_at, source, notes)
        SELECT id, ig_user_id, username, email, first_seen_at, last_active_at, source, notes FROM leads;
      DROP TABLE leads;
      ALTER TABLE leads_new RENAME TO leads;
    `);

    if (legacyId && legacyToken) {
      db.prepare('INSERT INTO accounts (ig_id, token, config) VALUES (?, ?, ?)').run(legacyId, legacyToken, legacyConfig);
      for (const t of ['leads', 'events', 'conversations', 'scheduled_messages']) {
        db.prepare(`UPDATE ${t} SET account_id = ? WHERE account_id IS NULL`).run(legacyId);
      }
    }

    db.pragma('user_version = 1');
  })();

  if (legacyId) console.log(`Moved account ${legacyId} into the accounts table`);
}

migrate();

db.exec(`
  CREATE TABLE IF NOT EXISTS follower_snapshots (
    account_id TEXT NOT NULL,
    followers INTEGER NOT NULL,
    taken_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS media (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    caption TEXT,
    media_type TEXT,
    thumbnail_url TEXT,
    permalink TEXT,
    posted_at TEXT,
    like_count INTEGER,
    comments_count INTEGER,
    fetched_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS links (
    code TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    ig_user_id TEXT,
    post_id TEXT,
    url TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS link_clicks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL,
    clicked_at TEXT DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_links_account ON links(account_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_clicks_code ON link_clicks(code, clicked_at);
  CREATE INDEX IF NOT EXISTS idx_snapshots_account ON follower_snapshots(account_id, taken_at);
  CREATE INDEX IF NOT EXISTS idx_events_account_created ON events(account_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_leads_account ON leads(account_id, last_active_at);
  CREATE INDEX IF NOT EXISTS idx_scheduled_send ON scheduled_messages(send_at, sent);
`);

// Instagram's own per-post numbers, filled in once the token has the insights permission.
for (const col of ['insights TEXT', 'insights_at TEXT']) {
  try { db.exec(`ALTER TABLE media ADD COLUMN ${col}`); } catch { /* already there */ }
}
// Which rule and which A/B version each link came from; what kind each scheduled message is.
for (const [table, col] of [['links', 'rule_id TEXT'], ['links', 'variant TEXT'],
  ['scheduled_messages', "kind TEXT DEFAULT 'flow'"], ['scheduled_messages', 'data TEXT'], ['scheduled_messages', 'sent_at TEXT']]) {
  try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`); } catch { /* already there */ }
}

// Who was replied to lately, and replies Instagram refused. Kept here, not in memory, so an update or a
// restart doesn't message the same people twice or hide a problem. The first time, the list starts from
// the DMs already logged.
if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'recent_replies'").get()) {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE recent_replies (account_id TEXT NOT NULL, ig_user_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (account_id, ig_user_id));
      INSERT INTO recent_replies (account_id, ig_user_id, at)
        SELECT account_id, ig_user_id, CAST(strftime('%s', MAX(created_at)) AS INTEGER) * 1000 FROM events
        WHERE type IN ('dm_sent', 'flow_started') AND account_id IS NOT NULL AND ig_user_id IS NOT NULL
          AND COALESCE(rule_matched, '') NOT IN ('tap-reminder', 'follow-gate:not-yet') AND created_at >= datetime('now', '-30 days')
        GROUP BY account_id, ig_user_id;
    `);
  })();
}
db.exec(`
  CREATE TABLE IF NOT EXISTS dm_failures (account_id TEXT NOT NULL, at INTEGER NOT NULL, message TEXT);
  CREATE INDEX IF NOT EXISTS idx_failures_account ON dm_failures(account_id, at);
`);

// --- Accounts ---

export function listAccounts() {
  return db.prepare('SELECT ig_id, username, created_at FROM accounts ORDER BY created_at').all();
}

export function getAccount(igId) {
  return db.prepare('SELECT * FROM accounts WHERE ig_id = ?').get(String(igId));
}

export function getAllAccountsWithTokens() {
  return db.prepare('SELECT * FROM accounts').all();
}

export function addAccount(igId, username, token, config) {
  db.prepare(`
    INSERT INTO accounts (ig_id, username, token, config) VALUES (?, ?, ?, ?)
    ON CONFLICT(ig_id) DO UPDATE SET username = excluded.username, token = excluded.token,
      token_refreshed_at = datetime('now')
  `).run(String(igId), username, token, JSON.stringify(config));
}

export function updateAccountUsername(igId, username) {
  db.prepare('UPDATE accounts SET username = ? WHERE ig_id = ?').run(username, igId);
}

export function updateAccountToken(igId, token) {
  db.prepare("UPDATE accounts SET token = ?, token_refreshed_at = datetime('now') WHERE ig_id = ?").run(token, igId);
}

export function updateAccountConfig(igId, config) {
  db.prepare('UPDATE accounts SET config = ? WHERE ig_id = ?').run(JSON.stringify(config), igId);
}

export function removeAccount(igId) {
  db.transaction(() => {
    db.prepare('DELETE FROM link_clicks WHERE code IN (SELECT code FROM links WHERE account_id = ?)').run(igId);
    for (const t of ['leads', 'events', 'conversations', 'scheduled_messages', 'follower_snapshots', 'media', 'links', 'recent_replies', 'dm_failures']) {
      db.prepare(`DELETE FROM ${t} WHERE account_id = ?`).run(igId);
    }
    db.prepare('DELETE FROM accounts WHERE ig_id = ?').run(igId);
  })();
}

// --- Leads ---

export function upsertLead(accountId, igUserId, username, source) {
  db.prepare(`
    INSERT INTO leads (account_id, ig_user_id, username, source)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id, ig_user_id) DO UPDATE SET
      username = COALESCE(excluded.username, leads.username),
      last_active_at = datetime('now')
  `).run(accountId, igUserId, username, source);
}

export function updateLeadEmail(accountId, igUserId, email) {
  db.prepare('UPDATE leads SET email = ? WHERE account_id = ? AND ig_user_id = ?').run(email, accountId, igUserId);
}

export function getLeads(accountId, limit = 100, offset = 0) {
  return db.prepare(`
    SELECT l.*, COUNT(e.id) as total_events
    FROM leads l
    LEFT JOIN events e ON e.account_id = l.account_id AND e.ig_user_id = l.ig_user_id
    WHERE l.account_id = ?
    GROUP BY l.id
    ORDER BY l.last_active_at DESC
    LIMIT ? OFFSET ?
  `).all(accountId, limit, offset);
}

export function searchLeads(accountId, query) {
  return db.prepare(`
    SELECT * FROM leads
    WHERE account_id = ? AND (username LIKE ? OR email LIKE ?)
    ORDER BY last_active_at DESC LIMIT 50
  `).all(accountId, `%${query}%`, `%${query}%`);
}

export function deleteUserData(igUserId) {
  db.prepare('DELETE FROM link_clicks WHERE code IN (SELECT code FROM links WHERE ig_user_id = ?)').run(igUserId);
  for (const t of ['leads', 'events', 'conversations', 'scheduled_messages', 'links', 'recent_replies']) {
    db.prepare(`DELETE FROM ${t} WHERE ig_user_id = ?`).run(igUserId);
  }
}

// --- Events ---

export function logEvent(accountId, type, data) {
  db.prepare(`
    INSERT INTO events (account_id, type, ig_user_id, username, post_id, comment_text, dm_sent, rule_matched)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(accountId, type, data.igUserId, data.username, data.postId, data.commentText, data.dmSent, data.ruleMatched);
}

export function getRecentEvents(accountId, limit = 50) {
  return db.prepare('SELECT * FROM events WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(accountId, limit);
}

export function getDashboardStats(accountId) {
  const one = (sql) => db.prepare(sql).get(accountId).c;
  return {
    totalLeads: one('SELECT COUNT(*) as c FROM leads WHERE account_id = ?'),
    leadsToday: one("SELECT COUNT(*) as c FROM leads WHERE account_id = ? AND first_seen_at >= date('now')"),
    leadsThisWeek: one("SELECT COUNT(*) as c FROM leads WHERE account_id = ? AND first_seen_at >= date('now', '-7 days')"),
    dmsSent: one("SELECT COUNT(*) as c FROM events WHERE account_id = ? AND type = 'dm_sent'"),
    dmsSentToday: one("SELECT COUNT(*) as c FROM events WHERE account_id = ? AND type = 'dm_sent' AND created_at >= date('now')"),
    commentsReceived: one("SELECT COUNT(*) as c FROM events WHERE account_id = ? AND type = 'comment'"),
    commentsToday: one("SELECT COUNT(*) as c FROM events WHERE account_id = ? AND type = 'comment' AND created_at >= date('now')"),
    storyMentions: one("SELECT COUNT(*) as c FROM events WHERE account_id = ? AND type = 'story_mention'"),
    topKeywords: db.prepare(`
      SELECT rule_matched, COUNT(*) as count FROM events
      WHERE account_id = ? AND rule_matched IS NOT NULL
      GROUP BY rule_matched ORDER BY count DESC LIMIT 10
    `).all(accountId),
    dailyActivity: db.prepare(`
      SELECT DATE(created_at) as date,
        SUM(CASE WHEN type = 'comment' THEN 1 ELSE 0 END) as comments,
        SUM(CASE WHEN type = 'dm_sent' THEN 1 ELSE 0 END) as dms,
        SUM(CASE WHEN type = 'story_mention' THEN 1 ELSE 0 END) as stories
      FROM events
      WHERE account_id = ? AND created_at >= date('now', '-30 days')
      GROUP BY DATE(created_at) ORDER BY date ASC
    `).all(accountId),
    hourlyActivity: db.prepare(`
      SELECT CAST(strftime('%H', created_at) AS INTEGER) as hour, COUNT(*) as count
      FROM events
      WHERE account_id = ? AND created_at >= date('now', '-7 days')
      GROUP BY hour ORDER BY hour
    `).all(accountId),
  };
}

// --- Followers and posts (read from Instagram, stored so they can be compared over time) ---

export function recordFollowers(accountId, followers) {
  db.prepare('INSERT INTO follower_snapshots (account_id, followers) VALUES (?, ?)').run(accountId, followers);
}

export function getFollowerStats(accountId, days) {
  const latest = db.prepare('SELECT followers, taken_at FROM follower_snapshots WHERE account_id = ? ORDER BY taken_at DESC LIMIT 1').get(accountId);
  if (!latest) return null;
  // Compare with the last reading before the range began; if tracking started later, with the first reading.
  const base = db.prepare(`
    SELECT followers, taken_at FROM follower_snapshots
    WHERE account_id = ? AND taken_at <= datetime('now', '-' || ? || ' days')
    ORDER BY taken_at DESC LIMIT 1
  `).get(accountId, days)
    || db.prepare('SELECT followers, taken_at FROM follower_snapshots WHERE account_id = ? ORDER BY taken_at ASC LIMIT 1').get(accountId);
  return { current: latest.followers, change: latest.followers - base.followers, since: base.taken_at, updated: latest.taken_at };
}

export function upsertMedia(accountId, m) {
  db.prepare(`
    INSERT INTO media (id, account_id, caption, media_type, thumbnail_url, permalink, posted_at, like_count, comments_count, fetched_at)
    VALUES (@id, @accountId, @caption, @media_type, @thumb, @permalink, @timestamp, @like_count, @comments_count, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET caption = excluded.caption, thumbnail_url = excluded.thumbnail_url,
      permalink = excluded.permalink, like_count = excluded.like_count, comments_count = excluded.comments_count,
      fetched_at = excluded.fetched_at
  `).run({
    id: m.id,
    accountId,
    caption: m.caption || '',
    media_type: m.media_type || null,
    thumb: m.thumbnail_url || m.media_url || null,
    permalink: m.permalink || null,
    timestamp: m.timestamp || null,
    like_count: m.like_count ?? null,
    comments_count: m.comments_count ?? null,
  });
}

// Posts people commented on that aren't among the newest ones we fetch: their details are still missing.
export function postsWithoutDetails(accountId, limit = 50) {
  return db.prepare(`SELECT e.post_id id FROM events e LEFT JOIN media m ON m.id = e.post_id
    WHERE e.account_id = ? AND e.type = 'comment' AND e.post_id IS NOT NULL AND m.id IS NULL AND e.created_at >= datetime('now', '-365 days')
    GROUP BY e.post_id ORDER BY MAX(e.created_at) DESC LIMIT ?`).all(accountId, limit).map(r => r.id);
}

export function saveMediaInsights(mediaId, insights) {
  db.prepare("UPDATE media SET insights = ?, insights_at = datetime('now') WHERE id = ?").run(JSON.stringify(insights), mediaId);
}

// --- Tracked links: each DM gets its own short link so a tap can be counted ---

export function createTrackedLink(code, accountId, igUserId, postId, url, ruleId = null, variant = null) {
  db.prepare('INSERT INTO links (code, account_id, ig_user_id, post_id, url, rule_id, variant) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(code, accountId, igUserId || null, postId || null, url, ruleId, variant);
}

export function linkWasClicked(code) {
  return !!db.prepare('SELECT 1 FROM link_clicks WHERE code = ? LIMIT 1').get(code);
}

// When this person last messaged the account (DM or button tap); Instagram only allows
// sending them more within 24 hours of that.
export function lastMessageFrom(accountId, igUserId) {
  return db.prepare(`SELECT MAX(created_at) t FROM events WHERE account_id = ? AND ig_user_id = ? AND type = 'dm_received'`)
    .get(accountId, igUserId).t;
}

export function scheduleTapReminder(accountId, igUserId, delayHours, data) {
  // One waiting reminder per person: a newer link replaces the older reminder.
  db.prepare(`UPDATE scheduled_messages SET sent = 2, sent_at = datetime('now')
    WHERE account_id = ? AND ig_user_id = ? AND kind = 'tap-reminder' AND sent = 0`).run(accountId, igUserId);
  db.prepare(`INSERT INTO scheduled_messages (account_id, ig_user_id, message, send_at, kind, data)
    VALUES (?, ?, '', datetime('now', '+' || ? || ' minutes'), 'tap-reminder', ?)`)
    .run(accountId, igUserId, Math.round(delayHours * 60), JSON.stringify(data));
}

// sent: 1 = sent, 2 = skipped (they tapped already, or Instagram's 24-hour window closed)
export function markMessageSkipped(id, reason) {
  db.prepare("UPDATE scheduled_messages SET sent = 2, sent_at = datetime('now'), data = json_set(COALESCE(data, '{}'), '$.skipped', ?) WHERE id = ?").run(reason, id);
}

export function getReminderStats(accountId, days) {
  const since = `-${days} days`;
  const rows = db.prepare(`SELECT sent, sent_at, data FROM scheduled_messages
    WHERE account_id = ? AND kind = 'tap-reminder' AND created_at >= datetime('now', ?)`).all(accountId, since);
  let sent = 0, tappedAfter = 0, skippedTapped = 0, skippedWindow = 0, waiting = 0;
  for (const r of rows) {
    const d = JSON.parse(r.data || '{}');
    if (r.sent === 0) waiting++;
    else if (r.sent === 2 && d.skipped === 'tapped') skippedTapped++;
    else if (r.sent === 2 && d.skipped === 'window') skippedWindow++;
    else if (r.sent === 1) {
      sent++;
      if (db.prepare('SELECT 1 FROM link_clicks WHERE code = ? AND clicked_at >= ?').get(d.code, r.sent_at)) tappedAfter++;
    }
  }
  return { sent, tappedAfter, skippedTapped, skippedWindow, waiting };
}

// A/B results per rule: people sent each version, and how many of them tapped.
export function getAbResults(accountId, days) {
  return db.prepare(`
    SELECT l.rule_id, l.variant, COUNT(DISTINCT COALESCE(l.ig_user_id, l.code)) sent,
      COUNT(DISTINCT CASE WHEN k.code IS NOT NULL THEN COALESCE(l.ig_user_id, l.code) END) tapped
    FROM links l LEFT JOIN link_clicks k ON k.code = l.code
    WHERE l.account_id = ? AND l.variant IS NOT NULL AND l.created_at >= datetime('now', ?)
    GROUP BY l.rule_id, l.variant
  `).all(accountId, `-${days} days`);
}

export function listMedia(accountId) {
  return db.prepare(`SELECT id, caption, media_type, thumbnail_url, permalink, posted_at FROM media
    WHERE account_id = ? ORDER BY posted_at DESC LIMIT 50`).all(accountId);
}

export function getTrackedLink(code) {
  return db.prepare('SELECT * FROM links WHERE code = ?').get(code);
}

export function recordClick(code) {
  db.prepare('INSERT INTO link_clicks (code) VALUES (?)').run(code);
}

export function getUsername(accountId, igUserId) {
  return db.prepare('SELECT username FROM leads WHERE account_id = ? AND ig_user_id = ?').get(accountId, igUserId)?.username || null;
}

// The whole path, counted in people: commented → got a DM → (followed) → tapped the link.
export function getFunnel(accountId, days) {
  const since = `-${days} days`;
  const count = sql => db.prepare(sql).get(accountId, since).c;
  return {
    commented: count("SELECT COUNT(DISTINCT ig_user_id) c FROM events WHERE account_id = ? AND type = 'comment' AND created_at >= datetime('now', ?)"),
    dmed: count("SELECT COUNT(DISTINCT ig_user_id) c FROM events WHERE account_id = ? AND type = 'dm_sent' AND post_id IS NOT NULL AND created_at >= datetime('now', ?)"),
    followed: count("SELECT COUNT(DISTINCT ig_user_id) c FROM conversations WHERE account_id = ? AND flow_id = 'follow-gate' AND status = 'completed' AND started_at >= datetime('now', ?)"),
    clicked: count(`SELECT COUNT(DISTINCT COALESCE(l.ig_user_id, l.code)) c FROM link_clicks k JOIN links l ON l.code = k.code
      WHERE l.account_id = ? AND k.clicked_at >= datetime('now', ?)`),
    totalClicks: count(`SELECT COUNT(*) c FROM link_clicks k JOIN links l ON l.code = k.code
      WHERE l.account_id = ? AND k.clicked_at >= datetime('now', ?)`),
    linksSent: count("SELECT COUNT(*) c FROM links WHERE account_id = ? AND created_at >= datetime('now', ?)"),
    trackingSince: db.prepare('SELECT MIN(created_at) t FROM links WHERE account_id = ?').get(accountId).t,
  };
}

// Follow-first results. A completed follow-first conversation means the app saw them following and sent the link.
export function getFollowGateStats(accountId, days) {
  const since = `-${days} days`;
  const asked = db.prepare(`
    SELECT COUNT(DISTINCT ig_user_id) c FROM events
    WHERE account_id = ? AND type = 'dm_sent' AND rule_matched = 'follow-gate' AND created_at >= datetime('now', ?)
  `).get(accountId, since).c;
  const confirmed = db.prepare(`
    SELECT ig_user_id FROM conversations
    WHERE account_id = ? AND flow_id = 'follow-gate' AND status = 'completed' AND started_at >= datetime('now', ?)
  `).all(accountId, since).map(r => r.ig_user_id);
  const nudged = db.prepare(`
    SELECT DISTINCT ig_user_id FROM events
    WHERE account_id = ? AND type = 'dm_sent' AND rule_matched = 'follow-gate:not-yet' AND created_at >= datetime('now', ?)
  `).all(accountId, since).map(r => r.ig_user_id);
  const tapped = new Set([...confirmed, ...nudged]).size;
  const followedAfterNudge = confirmed.filter(id => nudged.includes(id)).length;
  return { asked, tapped, confirmed: new Set(confirmed).size, nudged: nudged.length, followedAfterNudge };
}

// Per post: comments seen, DMs sent and follows gained through follow-first.
export function getPostStats(accountId, days, limit = 6) {
  return db.prepare(`
    WITH c AS (
      SELECT post_id, COUNT(*) comments FROM events
      WHERE account_id = @a AND type = 'comment' AND post_id IS NOT NULL AND created_at >= datetime('now', @since)
      GROUP BY post_id
    ),
    d AS (
      SELECT post_id, COUNT(DISTINCT ig_user_id) dms FROM events
      WHERE account_id = @a AND type = 'dm_sent' AND post_id IS NOT NULL AND created_at >= datetime('now', @since)
      GROUP BY post_id
    ),
    f AS (
      SELECT e.post_id, COUNT(DISTINCT cv.ig_user_id) follows
      FROM conversations cv
      JOIN events e ON e.account_id = cv.account_id AND e.ig_user_id = cv.ig_user_id
        AND e.type = 'dm_sent' AND e.rule_matched = 'follow-gate'
        AND e.created_at BETWEEN datetime(cv.started_at, '-1 minute') AND datetime(cv.started_at, '+2 minutes')
      WHERE cv.account_id = @a AND cv.flow_id = 'follow-gate' AND cv.status = 'completed'
        AND cv.started_at >= datetime('now', @since) AND e.post_id IS NOT NULL
      GROUP BY e.post_id
    ),
    k AS (
      SELECT l.post_id, COUNT(DISTINCT COALESCE(l.ig_user_id, l.code)) clicks
      FROM link_clicks lc JOIN links l ON l.code = lc.code
      WHERE l.account_id = @a AND l.post_id IS NOT NULL AND lc.clicked_at >= datetime('now', @since)
      GROUP BY l.post_id
    )
    SELECT c.post_id, c.comments, COALESCE(d.dms, 0) dms, COALESCE(f.follows, 0) follows, COALESCE(k.clicks, 0) clicks,
      m.caption, m.media_type, m.thumbnail_url, m.permalink, m.posted_at, m.like_count, m.comments_count, m.insights
    FROM c
    LEFT JOIN d ON d.post_id = c.post_id
    LEFT JOIN f ON f.post_id = c.post_id
    LEFT JOIN k ON k.post_id = c.post_id
    LEFT JOIN media m ON m.id = c.post_id
    ORDER BY follows DESC, dms DESC, c.comments DESC
    LIMIT @limit
  `).all({ a: accountId, since: `-${days} days`, limit });
}

// --- Conversations ---

export function getActiveConversation(accountId, igUserId) {
  return db.prepare(`
    SELECT * FROM conversations
    WHERE account_id = ? AND ig_user_id = ? AND status = 'active'
    ORDER BY started_at DESC LIMIT 1
  `).get(accountId, igUserId);
}

export function startConversation(accountId, igUserId, flowId, data = null) {
  // One active conversation per person per account.
  db.prepare("UPDATE conversations SET status = 'replaced' WHERE account_id = ? AND ig_user_id = ? AND status = 'active'").run(accountId, igUserId);
  return db.prepare('INSERT INTO conversations (account_id, ig_user_id, flow_id, data) VALUES (?, ?, ?, ?)')
    .run(accountId, igUserId, flowId, data ? JSON.stringify(data) : null);
}

export function advanceConversation(id, step) {
  db.prepare("UPDATE conversations SET current_step = ?, last_message_at = datetime('now') WHERE id = ?").run(step, id);
}

export function endConversation(id) {
  db.prepare("UPDATE conversations SET status = 'completed' WHERE id = ?").run(id);
}

// --- Scheduled Messages ---

export function scheduleMessage(accountId, igUserId, message, delaySeconds) {
  db.prepare(`
    INSERT INTO scheduled_messages (account_id, ig_user_id, message, send_at)
    VALUES (?, ?, ?, datetime('now', '+' || ? || ' seconds'))
  `).run(accountId, igUserId, message, delaySeconds);
}

export function getDueMessages() {
  return db.prepare("SELECT * FROM scheduled_messages WHERE sent = 0 AND send_at <= datetime('now')").all();
}

export function markMessageSent(id) {
  db.prepare("UPDATE scheduled_messages SET sent = 1, sent_at = datetime('now') WHERE id = ?").run(id);
}

export default db;
