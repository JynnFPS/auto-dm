// Settings the setup page saves (the Meta app's ID and secret, the webhook's verify token), kept in the
// database on this server's own storage. A variable set by hand on the host always wins; when the app
// secret is set that way, the setup page stays out of the way.
import { randomBytes } from 'crypto';
import db from './db.js';

db.exec('CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');

export const getSetting = key => db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key)?.value || '';
export const setSetting = (key, value) => db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));

export const setByHand = () => !!process.env.META_APP_SECRET;
export const metaAppId = () => process.env.META_APP_ID || getSetting('metaAppId');
export const metaSecret = () => process.env.META_APP_SECRET || getSetting('metaSecret');

export function verifyToken() {
  if (process.env.VERIFY_TOKEN) return process.env.VERIFY_TOKEN;
  if (!getSetting('verifyToken')) setSetting('verifyToken', randomBytes(12).toString('hex'));
  return getSetting('verifyToken');
}

// Railway says the server's own address; PUBLIC_URL is for other hosts.
export const hostAddress = () => (process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '')).replace(/\/+$/, '');

// What Meta has tried on this server, so the setup page can say what's wrong instead of "it doesn't work".
export const noteMeta = what => setSetting(`meta.${what}`, Date.now());
export const metaNote = what => Number(getSetting(`meta.${what}`)) || 0;
