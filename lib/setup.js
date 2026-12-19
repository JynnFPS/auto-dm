// The setup page (/setup): takes someone with no coding experience from an empty server to a working
// auto-DM, checking each step with Meta as they go. Behind the dashboard password (see server.js).
import db, { listAccounts, getAccount } from './db.js';
import { graph } from './messenger.js';
import { loadConfig, saveConfig } from './config.js';
import { connectInstagram, problemBody } from './accounts.js';
import { getSetting, setSetting, setByHand, metaAppId, metaSecret, verifyToken, hostAddress, metaNote } from './settings.js';

const FIELDS = 'comments,messages,mentions';

// Without a volume the settings and leads are wiped by every update.
const storageKept = () => !process.env.RAILWAY_ENVIRONMENT_ID || !!(process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.DB_PATH);
const address = req => hostAddress() || `${req.protocol}://${req.get('host')}`;

// The first step that isn't finished: app → account → webhook → link → test → done.
export function setupStep() {
  if (setByHand()) return 'done';
  const account = listAccounts()[0];
  if (!metaSecret()) return 'app';
  if (!account) return 'account';
  if (!metaNote('verified') || !getSetting('webhookOn')) return 'webhook';
  if (!loadConfig(account.ig_id).link) return 'link';
  return getSetting('tested') ? 'done' : 'test';
}

// What the test comment did, newest first, since the link was saved.
function testResult(accountId) {
  const since = Number(getSetting('testFrom')) || 0;
  const last = types => db.prepare(`SELECT comment_text text, username, CAST(strftime('%s', created_at) AS INTEGER) * 1000 at FROM events
    WHERE account_id = ? AND type IN (${types.map(() => '?').join(',')}) AND CAST(strftime('%s', created_at) AS INTEGER) * 1000 >= ? ORDER BY id DESC LIMIT 1`).get(accountId, ...types, since - 1000);
  const failed = db.prepare('SELECT message FROM dm_failures WHERE account_id = ? AND at >= ? ORDER BY at DESC LIMIT 1').get(accountId, since);
  return { comment: last(['comment']) || null, dm: last(['dm_sent', 'flow_started']) || null, failed: failed?.message || '' };
}

export function mountSetup(app) {
  app.get('/api/setup', (req, res) => {
    const account = listAccounts()[0], step = setupStep(), here = address(req);
    if (step === 'test' && testResult(account.ig_id).dm) setSetting('tested', Date.now());
    const config = account && loadConfig(account.ig_id);
    res.set('Cache-Control', 'no-store').json({
      step: setupStep(), setByHand: setByHand(), storage: storageKept(), address: here, https: here.startsWith('https://'),
      app: { id: metaAppId(), name: getSetting('metaAppName') },
      webhook: { url: `${here}/webhook`, token: verifyToken(), auto: getSetting('webhookOn') === 'auto', verified: metaNote('verified'), wrongToken: metaNote('wrongToken'), badSignature: metaNote('badSignature'), otherAccount: metaNote('otherAccount') },
      accounts: listAccounts().map(a => ({ id: a.ig_id, username: a.username })),
      link: config?.link || '', keywords: config?.rules?.[0]?.keywords || [], everyone: !!config?.replyToAll?.enabled,
      test: account ? testResult(account.ig_id) : null,
    });
  });

  // The Meta app's ID and secret. Checked with Meta before they're kept, then the webhook is set up with them.
  app.put('/api/setup/app', async (req, res) => {
    if (setByHand()) return res.status(409).json({ error: "The Meta app is set in this server's variables." });
    const id = String(req.body?.id || '').trim(), secret = String(req.body?.secret || '').trim();
    if (!/^\d{8,20}$/.test(id)) return res.status(400).json({ error: 'The App ID is a long number, at the top of Basic settings.', field: 'id' });
    if (!/^[0-9a-f]{32}$/i.test(secret)) return res.status(400).json({ error: 'The App secret is 32 letters and numbers. Press Show next to it on Meta, then copy it.', field: 'secret' });
    let name;
    try { name = (await graph(`${id}|${secret}`, 'GET', `/${id}?fields=name`)).name; } catch (err) {
      console.log('Setup: app check failed:', err.message);
      return res.status(400).json({ error: "Meta didn't accept that ID and secret together. Copy both again from the same app's Basic settings.", field: 'secret' });
    }
    setSetting('metaAppId', id); setSetting('metaSecret', secret); setSetting('metaAppName', name || '');
    res.json({ name, auto: await webhookOn(req) });
  });

  app.post('/api/setup/webhook', async (req, res) => res.json({ auto: await webhookOn(req) }));
  // Done by hand on Meta's page: only believed once Meta has really checked this address.
  app.post('/api/setup/webhook/done', (req, res) => {
    if (!metaNote('verified')) return res.status(400).json({ error: "Meta hasn't checked this server yet. Press Verify and save on Meta's page first." });
    if (!getSetting('webhookOn')) setSetting('webhookOn', 'hand');
    res.sendStatus(204);
  });

  app.post('/api/setup/account', async (req, res) => {
    try { res.json(await connectInstagram(req.body?.token, req.body?.igId)); } catch (err) { res.status(400).json(problemBody(err)); }
  });

  app.put('/api/setup/link', (req, res) => {
    const account = listAccounts()[0], link = String(req.body?.link || '').trim();
    if (!account) return res.status(400).json({ error: 'Connect your Instagram first.' });
    if (!/^https?:\/\/[^\s.]+\.\S+$/i.test(link)) return res.status(400).json({ error: 'Paste a full link, starting with https://' });
    const r = saveConfig(account.ig_id, { ...loadConfig(account.ig_id), link });
    if (!r.ok) return res.status(400).json({ error: r.errors[0] });
    setSetting('testFrom', Date.now());
    res.sendStatus(204);
  });

  app.post('/api/setup/finish', (req, res) => { setSetting('tested', Date.now()); res.sendStatus(204); });

  // UGC Ledger reads an account's views with the same token, so it's pasted once. Only on servers set up
  // here: one with its own one-click Connect (set by hand) never hands a token out this way.
  app.get('/api/ledger/share/:id', async (req, res) => {
    const a = getAccount(req.params.id);
    if (setByHand() || !a) return res.sendStatus(404);
    let expires = a.token.startsWith('IG') ? 50 * 86400 : 10 * 365 * 86400;
    if (!a.token.startsWith('IG')) {
      try {
        const { data } = await graph(`${metaAppId()}|${metaSecret()}`, 'GET', `/debug_token?input_token=${encodeURIComponent(a.token)}`);
        if (data?.expires_at > 0) expires = Math.max(0, Math.floor(data.expires_at - Date.now() / 1000));
      } catch { /* Meta wouldn't say; a dead token shows up on the next sync anyway */ }
    }
    res.set('Cache-Control', 'no-store').json({ access: a.token, expires_in: expires, user_id: a.ig_id, name: a.username || '' });
  });

  // Meta checks the address while answering this, so "verified" is set by the time it returns.
  async function webhookOn(req) {
    const here = address(req);
    if (!here.startsWith('https://')) return false;
    try {
      const r = await graph(`${metaAppId()}|${metaSecret()}`, 'POST', `/${metaAppId()}/subscriptions`, { object: 'instagram', callback_url: `${here}/webhook`, verify_token: verifyToken(), fields: FIELDS, include_values: true });
      if (r.success === false || !metaNote('verified')) return false;
      setSetting('webhookOn', 'auto');
      return true;
    } catch (err) {
      console.log('Setup: Meta did not take the webhook automatically:', err.message);
      return false;
    }
  }
}
