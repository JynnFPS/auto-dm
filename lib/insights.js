import { graph } from './messenger.js';
import { getAllAccountsWithTokens, recordFollowers, upsertMedia, saveMediaInsights, postsWithoutDetails } from './db.js';

const EVERY = 30 * 60 * 1000;
const insightsState = new Map(); // account id -> 'on' | 'no-permission'
const avatars = new Map(); // account id -> profile picture URL (Instagram's links last days; refreshed every 30 min)

export const avatarFor = accountId => avatars.get(accountId) || null;

// Meta no longer accepting an account's sign-in. Two checks in a row (they're 30 minutes apart), so one
// bad answer from Meta isn't reported. '' means it's fine.
const signIn = new Map(); // account id -> { bad, error }
const SIGNED_OUT = /access token|session|expired|access blocked|permission|on behalf of/i;
export const signInProblem = accountId => { const s = signIn.get(accountId); return s && s.bad >= 2 ? s.error : ''; };

const gone = new Set(); // posts Instagram wouldn't open (deleted): not asked about again until a restart

export const insightsStatus = accountId => insightsState.get(accountId) || 'unknown';

function readMetrics(data = []) {
  const out = {};
  for (const m of data) out[m.name] = m.total_value?.value ?? m.values?.[0]?.value ?? null;
  return out;
}

// Instagram's own numbers per post. Needs the instagram_manage_insights permission on the token.
async function fetchPostInsights(account, media) {
  const tries = ['reach,views,saved,shares,follows,profile_visits,total_interactions', 'reach,views,saved,shares,total_interactions', 'reach,saved,shares'];
  for (const metrics of tries) {
    try {
      const { data } = await graph(account.token, 'GET', `/${media.id}/insights?metric=${metrics}`);
      return readMetrics(data);
    } catch (err) {
      if (/permission|\(#10\)|\(#200\)/i.test(err.message)) throw err;
      // Otherwise a metric isn't offered for this kind of post; try a smaller set.
    }
  }
  return null;
}

// Instagram only gives the current follower total, so we store a reading every
// 30 minutes to show change over time. Post details give the Overview its thumbnails.
export async function refreshAccountInsights(account) {
  try {
    const profile = await graph(account.token, 'GET', `/${account.ig_id}?fields=followers_count,profile_picture_url`);
    signIn.delete(account.ig_id);
    if (profile.profile_picture_url) avatars.set(account.ig_id, profile.profile_picture_url);
    if (Number.isFinite(profile.followers_count)) recordFollowers(account.ig_id, profile.followers_count);
  } catch (err) {
    if (SIGNED_OUT.test(err.message)) signIn.set(account.ig_id, { bad: (signIn.get(account.ig_id)?.bad || 0) + 1, error: err.message.slice(0, 200) });
    console.error(`@${account.username || account.ig_id}: could not read follower count:`, err.message);
  }

  try {
    const fields = 'id,caption,media_type,thumbnail_url,media_url,permalink,timestamp,like_count,comments_count';
    const { data = [] } = await graph(account.token, 'GET', `/${account.ig_id}/media?fields=${fields}&limit=50`);
    for (const m of data) upsertMedia(account.ig_id, m);

    // Older posts still getting comments: UGC Ledger matches them to your videos by their address.
    for (const id of postsWithoutDetails(account.ig_id).filter(id => !gone.has(id)).slice(0, 10)) {
      try { upsertMedia(account.ig_id, await graph(account.token, 'GET', `/${id}?fields=${fields}`)); } catch { gone.add(id); }
    }

    // Insights for the 25 newest posts; stops quietly if the token lacks the permission.
    for (const m of data.slice(0, 25)) {
      try {
        const insights = await fetchPostInsights(account, m);
        if (insights) saveMediaInsights(m.id, insights);
        insightsState.set(account.ig_id, 'on');
      } catch (err) {
        if (insightsState.get(account.ig_id) !== 'no-permission') {
          console.log(`@${account.username || account.ig_id}: per-post insights need the instagram_manage_insights permission on the token`);
        }
        insightsState.set(account.ig_id, 'no-permission');
        break;
      }
    }
  } catch (err) {
    console.error(`@${account.username || account.ig_id}: could not read posts:`, err.message);
  }
}

export function startInsightsPoller() {
  const run = () => getAllAccountsWithTokens().forEach(refreshAccountInsights);
  run();
  setInterval(run, EVERY);
}
