const GRAPH_VERSION = process.env.GRAPH_VERSION || 'v27.0';

// Instagram-login tokens (IG...) use graph.instagram.com; Facebook/system-user tokens (EAA...) use graph.facebook.com.
export function graphBase(token) {
  const host = String(token).startsWith('IG') ? 'graph.instagram.com' : 'graph.facebook.com';
  return `https://${host}/${GRAPH_VERSION}`;
}

export async function graph(token, method, path, body) {
  const res = await fetch(`${graphBase(token)}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Graph API ${res.status}: ${data.error?.message || res.statusText}`);
  return data;
}

// Accounts for which Meta delivers taps on in-message buttons (the messaging_postbacks webhook field).
const tapAccounts = new Set();

export async function refreshButtonSupport(account) {
  try {
    const path = String(account.token).startsWith('IG') ? '/me/subscribed_apps' : `/${account.ig_id}/subscribed_apps`;
    const { data = [] } = await graph(account.token, 'GET', path);
    const on = data.some(a => (a.subscribed_fields || []).includes('messaging_postbacks'));
    if (on) tapAccounts.add(account.ig_id); else tapAccounts.delete(account.ig_id);
    return on;
  } catch {
    return tapAccounts.has(account.ig_id);
  }
}

export const buttonTapsEnabled = accountId => tapAccounts.has(accountId);

// buttons: [{ type: 'postback', title, payload }] or [{ type: 'web_url', title, url }].
// Sends them inside the message bubble (like ManyChat). If that can't be used, postback
// buttons become tappable replies under the message and links go in the text.
async function send(account, recipient, text, buttons = []) {
  const post = message => graph(account.token, 'POST', `/${account.ig_id}/messages`, { recipient, message });
  if (!buttons.length) return post({ text });

  const canEmbed = buttons.every(b => b.type === 'web_url' || tapAccounts.has(account.ig_id));
  if (canEmbed) {
    try {
      return await post({
        attachment: {
          type: 'template',
          payload: {
            template_type: 'button',
            text: text.slice(0, 640),
            buttons: buttons.slice(0, 3).map(b => b.type === 'web_url'
              ? { type: 'web_url', url: b.url, title: b.title.slice(0, 20) }
              : { type: 'postback', payload: b.payload, title: b.title.slice(0, 20) }),
          },
        },
      });
    } catch (err) {
      console.warn(`In-message buttons refused (${err.message}); sending the simpler version`);
    }
  }

  const urls = buttons.filter(b => b.type === 'web_url').map(b => b.url);
  const taps = buttons.filter(b => b.type === 'postback');
  const message = { text: urls.length ? `${text}\n\n${urls.join('\n')}` : text };
  if (taps.length) message.quick_replies = taps.map(b => ({ content_type: 'text', title: b.title.slice(0, 20), payload: b.payload }));
  return post(message);
}

// Instagram allows one private reply per comment, within 7 days of it.
export function sendPrivateReply(account, commentId, text, buttons) {
  return send(account, { comment_id: commentId }, text, buttons);
}

// Public reply under the comment, visible to everyone.
export function replyToComment(account, commentId, text) {
  return graph(account.token, 'POST', `/${commentId}/replies`, { message: text });
}

// Only works inside the 24-hour window after the person last messaged you.
export function sendDM(account, igUserId, text, buttons) {
  return send(account, { id: igUserId }, text, buttons);
}

// Needs the person to have messaged the account first (Instagram's consent rule).
export async function getUserProfile(account, igUserId) {
  return graph(account.token, 'GET', `/${igUserId}?fields=username,is_user_follow_business`);
}
