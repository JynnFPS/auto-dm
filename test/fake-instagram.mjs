// Stands in for Instagram in tests: nothing leaves this Mac. Every call is written to FAKE_LOG.
import { appendFileSync, existsSync } from 'fs';
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const real = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(url), method = options.method || 'GET', path = u.pathname.replace(/^\/v[\d.]+/, ''), fields = u.searchParams.get('fields') || '';
  appendFileSync(process.env.FAKE_LOG, JSON.stringify({ method, path, host: u.host, body: options.body ? JSON.parse(options.body) : null }) + '\n');
  const auth = new Headers(options.headers).get('Authorization') || '';
  if (path.endsWith('/subscriptions')) {   // like Meta: checks the address before saying yes (off with .nohook)
    if (existsSync(process.env.FAKE_LOG + '.nohook')) return reply({ error: { message: 'Unsupported post request' } }, 400);
    const b = JSON.parse(options.body), back = await real(`http://127.0.0.1:${process.env.PORT}/webhook?hub.mode=subscribe&hub.challenge=77&hub.verify_token=${b.verify_token}`);
    return (await back.text()) === '77' ? reply({ success: true }) : reply({ error: { message: 'Callback verification failed' } }, 400);
  }
  if (method === 'POST') return reply({ success: true, id: 'x' });
  if (fields === 'name') return auth === `Bearer 123456789012|${'a'.repeat(32)}` ? reply({ name: 'My auto DM' }) : reply({ error: { message: 'Error validating application' } }, 400);
  if (path === '/me/assigned_instagram_accounts') {
    const one = { id: '17840000000000001', username: 'tester' };
    return reply({ data: /NONE/.test(auth) ? [] : /TWO/.test(auth) ? [one, { id: '17840000000000002', username: 'second' }] : [one] });
  }
  if (path === '/debug_token') return reply({ data: { expires_at: 0 } });
  if (path.endsWith('/subscribed_apps')) return reply({ data: [{ subscribed_fields: ['comments', 'messages'] }] });
  if (fields === 'username') return reply({ username: 'tester' });
  if (fields.startsWith('followers_count')) {
    if (existsSync(process.env.FAKE_LOG + '.signedout')) return reply({ error: { message: 'Error validating access token: Session has expired' } }, 400);
    return reply({ followers_count: 100 });
  }
  if (path.endsWith('/media')) return reply({ data: [{ id: 'new1', permalink: 'https://www.instagram.com/reel/NEWEST1/', timestamp: '2026-12-01T00:00:00+0000' }] });
  if (path === '/old1') return reply({ id: 'old1', permalink: 'https://www.instagram.com/reel/OLDPOST/', timestamp: '2026-01-01T00:00:00+0000' });
  if (path.endsWith('/insights')) return reply({ data: [] });
  return reply({ error: { message: 'Unsupported get request' } }, 400);
};
