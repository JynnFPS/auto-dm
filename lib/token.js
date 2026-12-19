import { getAllAccountsWithTokens, updateAccountToken } from './db.js';

const REFRESH_AFTER_MS = 45 * 24 * 60 * 60 * 1000;

// Instagram-login tokens (IG...) last 60 days and need refreshing; system-user tokens (EAA...) never expire.
async function refreshDue() {
  for (const account of getAllAccountsWithTokens()) {
    if (!account.token.startsWith('IG')) continue;
    const age = Date.now() - new Date(account.token_refreshed_at + 'Z').getTime();
    if (age < REFRESH_AFTER_MS) continue;

    const url = `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(account.token)}`;
    try {
      const res = await fetch(url);
      const data = await res.json();
      if (!res.ok || !data.access_token) throw new Error(data.error?.message || res.statusText);
      updateAccountToken(account.ig_id, data.access_token);
      console.log(`Token refreshed for @${account.username || account.ig_id}`);
    } catch (err) {
      console.error(`Token refresh failed for @${account.username || account.ig_id}:`, err.message);
    }
  }
}

export function startTokenRefresher() {
  refreshDue();
  setInterval(refreshDue, 24 * 60 * 60 * 1000);
}
