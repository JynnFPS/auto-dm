// Adding an Instagram account with a token from Meta: from the setup page, the dashboard or UGC Ledger.
import { graph, refreshButtonSupport } from './messenger.js';
import { addAccount, getAccount } from './db.js';
import { DEFAULT_CONFIG } from './config.js';
import { refreshAccountInsights } from './insights.js';

export class Problem extends Error {}

// The Instagram accounts a token can open, so nobody has to look up an ID.
async function accountsFor(token) {
  try {
    const { data = [] } = await graph(token, 'GET', '/me/assigned_instagram_accounts?fields=id,username&limit=100');
    return data.filter(a => a.id).map(a => ({ id: String(a.id), username: a.username || '' }));
  } catch (err) {
    console.log('Could not list the accounts for that token:', err.message);
    return [];
  }
}

// {ig_id, username} when it's on; {choose: [...]} when the token opens several and none was named.
export async function connectInstagram(rawToken, rawId) {
  const token = String(rawToken || '').replace(/\s+/g, '');
  let igId = String(rawId || '').trim();
  if (!token) throw new Problem('Paste the access token from Meta.');
  if (!/^[\w|.-]{5,1000}$/.test(token)) throw new Problem("That doesn't look like an access token. Copy it again from Meta; it usually starts with EAA.");

  let username;
  if (token.startsWith('IG')) {
    const me = await graph(token, 'GET', '/me?fields=user_id,username');
    igId = String(me.user_id);
    username = me.username;
  } else {
    if (!igId) {
      const found = await accountsFor(token);
      if (found.length > 1) return { choose: found };
      if (!found.length) throw Object.assign(new Problem("Meta didn't say which account this token is for. Type the account ID too: it's the number under the username, next to Generate token."), { needId: true });
      igId = found[0].id;
    }
    if (!/^\d+$/.test(igId)) throw Object.assign(new Problem('Paste the Instagram account ID (the number under the username on Meta).'), { needId: true });
    username = (await graph(token, 'GET', `/${igId}?fields=username`)).username;
  }
  const subscribe = token.startsWith('IG') ? '/me/subscribed_apps' : `/${igId}/subscribed_apps`;
  await graph(token, 'POST', `${subscribe}?subscribed_fields=comments,messages,mentions`);

  const existing = getAccount(igId);
  addAccount(igId, username, token, existing ? JSON.parse(existing.config) : DEFAULT_CONFIG);
  refreshButtonSupport({ ig_id: igId, token });
  refreshAccountInsights({ ig_id: igId, token, username });
  return { ig_id: igId, username };
}

// For res: the person's mistake and Meta's refusal both come back as a sentence they can act on.
export function problemBody(err) {
  return err instanceof Problem ? { error: err.message, needId: err.needId } : { error: `Meta rejected that: ${err.message}` };
}
