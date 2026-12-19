import { randomBytes } from 'crypto';
import { createTrackedLink } from './db.js';
import { hostAddress } from './settings.js';

// The server's public address: the one Meta's webhooks last arrived on (so a changed
// tunnel address is picked up), else PUBLIC_URL. Tracked links point here.
let learnedBase = null;

export function learnPublicBase(req) {
  const host = req.get('x-forwarded-host') || req.get('host');
  if (!host || /^(localhost|127\.|\[::1\])/.test(host)) return;
  learnedBase = `https://${host}`;
}

export function publicBase() {
  return (learnedBase || hostAddress()).replace(/\/$/, '') || null;
}

// A short link unique to this person and post, or the plain link when tracking is off or impossible.
// Returns { url, code }; code is null when the link isn't tracked.
export function linkFor(accountId, config, igUserId, postId, ruleId = null, variant = null) {
  const base = publicBase();
  if (!config.link || config.trackClicks === false || !base) return { url: config.link, code: null };
  const code = randomBytes(5).toString('base64url');
  createTrackedLink(code, accountId, igUserId, postId, config.link, ruleId, variant);
  return { url: `${base}/l/${code}`, code };
}

// Link-preview fetchers open links without a person tapping; don't count them.
export function isBot(userAgent = '') {
  return /facebookexternalhit|facebot|instagram.*bot|bot\b|crawler|spider|preview|slurp|whatsapp|telegrambot|discordbot|curl|wget/i.test(userAgent);
}
