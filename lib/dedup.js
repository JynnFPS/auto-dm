import db from './db.js';

// Who was replied to recently, per account, so nobody gets spammed. In the database, so it survives restarts.
const get = db.prepare('SELECT at FROM recent_replies WHERE account_id = ? AND ig_user_id = ?');
const put = db.prepare('INSERT INTO recent_replies (account_id, ig_user_id, at) VALUES (?, ?, ?) ON CONFLICT(account_id, ig_user_id) DO UPDATE SET at = excluded.at');
const sweep = db.prepare('DELETE FROM recent_replies WHERE at < ?');
sweep.run(Date.now() - 30 * 86400 * 1000);

export const recentReplies = {
  has(accountId, userId, windowSeconds = 86400) {
    const row = get.get(String(accountId), String(userId));
    return !!row && Date.now() - row.at <= windowSeconds * 1000;
  },

  set(accountId, userId) {
    put.run(String(accountId), String(userId), Date.now());
  },
};
