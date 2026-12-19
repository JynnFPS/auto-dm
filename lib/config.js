import { getAccount, updateAccountConfig } from './db.js';

// Starting settings for a newly added account.
export const DEFAULT_CONFIG = {
  link: '',
  // Send {link} as a tappable button inside the DM instead of a raw URL.
  linkButton: { enabled: true, text: 'Get the link' },
  // Send the link through this server first so taps can be counted.
  trackClicks: true,
  // A second DM to people who got the link but didn't tap it.
  tapReminder: { enabled: false, delayHours: 3, message: "Did you get a chance to check it out? 👀 Here it is again 👇 {link}" },
  replyToAll: { enabled: false, message: 'Hey! Thanks for the comment 🙌 Here you go: {link}' },
  rules: [
    {
      id: 'link',
      keywords: ['link', 'send', 'info', 'want', 'pls', 'please'],
      reply: "Hey! Here's the link you asked for: {link}",
      matchMode: 'any',
      postIds: [],
    },
  ],
  flows: {},
  publicReply: {
    enabled: true,
    messages: ['Sent you a DM 📩', 'Check your DMs 👀', 'Just sent it to your DMs!', 'Sent! Check your inbox 📬'],
  },
  storyMention: { enabled: false, reply: 'Thanks so much for the mention! 🙏 {link}' },
  followGate: {
    enabled: false,
    askMessage: "Hey! I'll send it over 🙌 Just follow {account} first, then tap the button below and I'll send the link.",
    notFollowingMessage: "Hmm, I can't see your follow yet 👀 Follow {account}, then tap the button below.",
    buttonText: 'I followed ✅',
  },
  settings: { caseSensitive: false, replyOncePerUser: true, replyOnceWindow: 86400, logReplies: true },
};

export function loadConfig(accountId) {
  const account = getAccount(accountId);
  if (!account) throw new Error(`Unknown account ${accountId}`);
  const saved = JSON.parse(account.config || '{}');
  return {
    ...DEFAULT_CONFIG,
    ...saved,
    followGate: { ...DEFAULT_CONFIG.followGate, ...saved.followGate },
    linkButton: { ...DEFAULT_CONFIG.linkButton, ...saved.linkButton },
    tapReminder: { ...DEFAULT_CONFIG.tapReminder, ...saved.tapReminder },
    settings: { ...DEFAULT_CONFIG.settings, ...saved.settings },
  };
}

// A message plus its buttons. With the link button on, {link} comes out of the text
// and becomes a "Get the link" button inside the DM.
export function linkMessage(template, config) {
  const lb = config.linkButton;
  if (!lb?.enabled || !String(template).includes('{link}') || !config.link) {
    return { text: fillMessage(template, config), buttons: [] };
  }
  const stripped = String(template)
    .replaceAll('{link}', '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+$/gm, '')
    .replace(/[\s:]+$/u, '')
    .trim();
  return {
    text: fillMessage(stripped || 'Here you go 👇', config),
    buttons: [{ type: 'web_url', title: (lb.text || 'Get the link').slice(0, 20), url: config.link }],
  };
}

// Swap {link} for the saved link and {account} for @username.
// The config to use for one rule: its own link when it has one.
export function withRuleLink(config, rule) {
  return rule?.link ? { ...config, link: rule.link } : config;
}

export function fillMessage(text, config) {
  const message = String(text || '');
  if (message.includes('{link}') && !config.link) {
    throw new Error('Message uses {link} but no link is saved on the Automations page');
  }
  return message
    .replaceAll('{link}', config.link)
    .replaceAll('{account}', config.accountUsername ? `@${config.accountUsername}` : 'this account');
}

const isText = v => typeof v === 'string';
const isTextList = v => Array.isArray(v) && v.every(isText);

export function saveConfig(accountId, next) {
  const current = loadConfig(accountId);
  const errors = [];

  if (next.link !== undefined && !isText(next.link)) errors.push('link must be text');
  if (!Array.isArray(next.rules)) errors.push('rules must be a list');
  for (const [i, r] of (next.rules || []).entries()) {
    if (!isText(r.id) || !r.id.trim()) errors.push(`rule ${i + 1} needs a name`);
    if (!isTextList(r.keywords) || !r.keywords.length) errors.push(`rule ${i + 1} needs at least one keyword`);
    if (!isText(r.reply) || !r.reply.trim()) errors.push(`rule ${i + 1} needs a DM message`);
    if (r.replyB !== undefined && !isText(r.replyB)) errors.push(`rule ${i + 1}: version B must be text`);
    if (r.postIds !== undefined && !isTextList(r.postIds)) errors.push(`rule ${i + 1}: posts list is invalid`);
    if (r.link !== undefined && !isText(r.link)) errors.push(`rule ${i + 1}: link must be text`);
    else if (r.link?.trim() && !/^https?:\/\/\S+$/i.test(r.link.trim())) errors.push(`rule ${i + 1}: its link must start with https://`);
  }
  if (next.replyToAll && (typeof next.replyToAll.enabled !== 'boolean' || !isText(next.replyToAll.message))) {
    errors.push('reply-to-all settings are invalid');
  }
  if (next.publicReply && (typeof next.publicReply.enabled !== 'boolean' || !isTextList(next.publicReply.messages))) {
    errors.push('public reply settings are invalid');
  }
  if (next.storyMention && (typeof next.storyMention.enabled !== 'boolean' || !isText(next.storyMention.reply))) {
    errors.push('story mention settings are invalid');
  }
  const fg = next.followGate;
  if (fg && (typeof fg.enabled !== 'boolean' || !isText(fg.askMessage) || !isText(fg.notFollowingMessage) || !isText(fg.buttonText))) {
    errors.push('follow-first settings are invalid');
  } else if (fg?.enabled && (!fg.askMessage.trim() || !fg.notFollowingMessage.trim() || !fg.buttonText.trim())) {
    errors.push('follow-first needs all three messages filled in');
  }
  const lb = next.linkButton;
  if (lb && (typeof lb.enabled !== 'boolean' || !isText(lb.text))) errors.push('link button settings are invalid');
  else if (lb?.enabled && !lb.text.trim()) errors.push('the link button needs some text');
  if (isText(next.link) && next.link.trim() && !/^https?:\/\/\S+$/i.test(next.link.trim())) {
    errors.push('your link must start with https://');
  }
  const tr = next.tapReminder;
  if (tr && (typeof tr.enabled !== 'boolean' || !isText(tr.message) || !Number.isFinite(Number(tr.delayHours)))) {
    errors.push('reminder settings are invalid');
  } else if (tr?.enabled) {
    if (Number(tr.delayHours) < 0.5 || Number(tr.delayHours) > 23) errors.push('the reminder must go out between 30 minutes and 23 hours later');
    if (!tr.message.includes('{link}')) errors.push('the reminder message needs {link} in it');
  }
  if (errors.length) return { ok: false, errors };

  const merged = {
    ...current,
    link: next.link ?? current.link,
    rules: next.rules.map(r => ({
      id: r.id.trim(),
      keywords: r.keywords.map(k => k.trim()).filter(Boolean),
      reply: r.reply,
      matchMode: 'any',
      postIds: Array.isArray(r.postIds) ? r.postIds : [],
      answerDms: r.answerDms === true,
      link: isText(r.link) ? r.link.trim() : '',
      replyB: isText(r.replyB) ? r.replyB : '',
    })),
    followGate: fg ? { ...fg, buttonText: fg.buttonText.trim().slice(0, 20) } : current.followGate,
    linkButton: lb ? { enabled: lb.enabled, text: lb.text.trim().slice(0, 20) } : current.linkButton,
    trackClicks: typeof next.trackClicks === 'boolean' ? next.trackClicks : current.trackClicks,
    tapReminder: tr ? { enabled: tr.enabled, delayHours: Number(tr.delayHours), message: tr.message } : current.tapReminder,
    replyToAll: next.replyToAll ?? current.replyToAll,
    publicReply: next.publicReply ?? current.publicReply,
    storyMention: next.storyMention ?? current.storyMention,
  };

  updateAccountConfig(accountId, merged);
  return { ok: true, config: merged };
}
