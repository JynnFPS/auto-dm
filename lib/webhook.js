import { createHmac, timingSafeEqual } from 'crypto';
import { matchKeywords, matchFlow } from './matcher.js';
import { handleFlowTrigger, handleFlowReply } from './flows.js';
import { sendDM, sendPrivateReply, replyToComment, getUserProfile } from './messenger.js';
import { recentReplies } from './dedup.js';
import { upsertLead, logEvent, getAccount, getActiveConversation, startConversation, endConversation, scheduleTapReminder } from './db.js';
import { loadConfig, fillMessage, linkMessage, withRuleLink } from './config.js';
import { linkFor, learnPublicBase } from './links.js';
import { noteFailure } from './ledger.js';
import { metaSecret, verifyToken, noteMeta } from './settings.js';

const FOLLOW_CHECK = 'FOLLOW_CHECK';
const followButton = config => [{ type: 'postback', title: config.followGate.buttonText || 'I followed ✅', payload: FOLLOW_CHECK }];

export function handleVerification(req, res) {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token && token === verifyToken()) {
    console.log('Webhook verified');
    noteMeta('verified');
    return res.status(200).send(challenge);
  }
  console.warn('Webhook verification failed — bad token');
  if (mode === 'subscribe') noteMeta('wrongToken');
  return res.sendStatus(403);
}

function signatureValid(req) {
  const secret = metaSecret();
  const header = req.get('X-Hub-Signature-256') || '';
  if (!secret || !req.rawBody || !header.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', secret).update(req.rawBody).digest();
  const given = Buffer.from(header.slice(7), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function handleWebhook(req, res) {
  if (!signatureValid(req)) {
    console.warn('Rejected webhook with a bad or missing signature');
    if (req.get('X-Hub-Signature-256')) noteMeta('badSignature');
    return res.sendStatus(403);
  }
  res.sendStatus(200);
  learnPublicBase(req);

  const body = req.body;
  if (body.object !== 'instagram') return;

  for (const entry of body.entry || []) {
    // entry.id is the Instagram account that received the comment or message.
    const account = getAccount(entry.id);
    if (!account) {
      console.warn(`Event for unknown account ${entry.id}; add it on the dashboard`);
      noteMeta('otherAccount');
      continue;
    }

    for (const change of entry.changes || []) {
      if (change.field === 'comments') run(handleComment, account, change.value);
    }

    for (const msg of entry.messaging || []) {
      if (msg.message?.is_echo) continue;
      if (msg.postback) { run(handleDirectMessage, account, { sender: msg.sender, message: { text: msg.postback.title, quick_reply: { payload: msg.postback.payload } } }); continue; }
      if (!msg.message) continue;
      const isStoryMention = msg.message.attachments?.some(a => a.type === 'story_mention');
      run(isStoryMention ? handleStoryMention : handleDirectMessage, account, msg);
    }
  }
}

function run(handler, account, payload) {
  handler(account, payload).catch(err => {
    console.error(`@${account.username || account.ig_id}:`, err.message);
    noteFailure(account.ig_id, err.message);
  });
}

function configFor(account) {
  return { ...loadConfig(account.ig_id), accountUsername: account.username };
}

// Rules locked to chosen reels are checked before general ones, so a reel's own rule wins.
const postRulesFirst = rules => [...(rules || [])].sort((a, b) => (b.postIds?.length ? 1 : 0) - (a.postIds?.length ? 1 : 0));

// With a version B written, each person gets A or B at random (50/50).
function chooseVersion(rule) {
  if (!rule?.replyB?.trim()) return { reply: rule?.reply, variant: null };
  return Math.random() < 0.5 ? { reply: rule.reply, variant: 'A' } : { reply: rule.replyB, variant: 'B' };
}

// Send the DM that carries the link: a short link of this person's own when {link} is in it,
// logged, and with a reminder queued in case they don't tap.
async function deliverLink(account, config, { userId, username, postId, ruleId, variant, reply, commentId, commentText }) {
  let tracked = { code: null };
  let msg;
  if (String(reply || '').includes('{link}') && config.link) {
    tracked = linkFor(account.ig_id, config, userId, postId, ruleId, variant);
    msg = linkMessage(reply, { ...config, link: tracked.url });
  } else {
    msg = linkMessage(reply, config);
  }
  if (commentId) await sendPrivateReply(account, commentId, msg.text, msg.buttons);
  else await sendDM(account, userId, msg.text, msg.buttons);
  logEvent(account.ig_id, 'dm_sent', { igUserId: userId, username, postId, commentText, dmSent: msg.text, ruleMatched: ruleId });
  if (tracked.code && config.tapReminder?.enabled) {
    scheduleTapReminder(account.ig_id, userId, config.tapReminder.delayHours, { code: tracked.code, url: tracked.url, ruleId });
  }
  return msg;
}

function alreadyReplied(account, config, userId) {
  return config.settings.replyOncePerUser && recentReplies.has(account.ig_id, userId, config.settings.replyOnceWindow);
}

async function postPublicReply(account, config, commentId, username) {
  const options = config.publicReply?.enabled ? config.publicReply.messages || [] : [];
  if (!options.length) return;
  const text = options[Math.floor(Math.random() * options.length)];
  try {
    await replyToComment(account, commentId, text);
  } catch (err) {
    console.error(`Failed to post public reply for @${username}:`, err.message);
  }
}

// --- Comments ---

async function handleComment(account, comment) {
  const config = configFor(account);
  const commentId = comment.comment_id || comment.id; // Unified/Facebook login vs Instagram login
  const { text, from, media } = comment;
  const userId = from?.id;
  const username = from?.username || 'unknown';
  const postId = media?.id;

  if (!userId || !text || !commentId) return;
  if (userId === account.ig_id) return; // the account's own replies

  upsertLead(account.ig_id, userId, username, 'comment');
  logEvent(account.ig_id, 'comment', { igUserId: userId, username, postId, commentText: text });

  if (alreadyReplied(account, config, userId)) {
    console.log(`Skipping @${username}: already replied within window`);
    return;
  }

  const flowMatch = matchFlow(text, config.flows || {}, config.settings.caseSensitive);
  if (flowMatch) {
    await handleFlowTrigger(account, userId, username, flowMatch.flowId, flowMatch.flow,
      msg => sendPrivateReply(account, commentId, fillMessage(msg, config)));
    recentReplies.set(account.ig_id, userId);
    await postPublicReply(account, config, commentId, username);
    return;
  }

  const rule = matchKeywords(text, postRulesFirst(config.rules), { caseSensitive: config.settings.caseSensitive, postId });
  const catchAll = config.replyToAll?.enabled ? config.replyToAll.message : null;
  if (!rule && !catchAll) return;

  const { reply, variant } = rule ? chooseVersion(rule) : { reply: catchAll, variant: null };
  const ruleId = rule?.id || 'every-comment';
  const linkConfig = withRuleLink(config, rule);

  if (config.followGate?.enabled) {
    // Ask them to follow first; the link is sent once they reply and we can see they follow.
    const ask = fillMessage(config.followGate.askMessage, config);
    try {
      await sendPrivateReply(account, commentId, ask, followButton(config));
    } catch (err) {
      // If Instagram refuses a button on the first message, still reach them with plain text.
      console.warn(`Button refused on first DM (${err.message}); sending plain text instead`);
      await sendPrivateReply(account, commentId, `${ask}\n\nOnce you've followed, reply "done" and I'll send it.`);
    }
    startConversation(account.ig_id, userId, 'follow-gate', { reply, ruleId, postId, variant, link: rule?.link || '' });
    logEvent(account.ig_id, 'dm_sent', { igUserId: userId, username, postId, commentText: text, dmSent: ask, ruleMatched: 'follow-gate' });
  } else {
    await deliverLink(account, linkConfig, { userId, username, postId, ruleId, variant, reply, commentId, commentText: text });
  }

  recentReplies.set(account.ig_id, userId);
  console.log(`DM sent to @${username} (${config.followGate?.enabled ? 'follow-gate' : ruleId}) from @${account.username}`);
  await postPublicReply(account, config, commentId, username);
}

// --- Follow gate ---

async function continueFollowGate(account, config, convo, senderId) {
  const { reply, ruleId, postId, variant, link } = JSON.parse(convo.data || '{}');
  const profile = await getUserProfile(account, senderId);
  if (profile.username) upsertLead(account.ig_id, senderId, profile.username, 'dm');

  if (profile.is_user_follow_business) {
    endConversation(convo.id);
    logEvent(account.ig_id, 'follow_confirmed', { igUserId: senderId, username: profile.username, postId });
    await deliverLink(account, withRuleLink(config, { link }), { userId: senderId, username: profile.username, postId, ruleId, variant, reply });
    console.log(`@${profile.username} follows; link sent`);
  } else {
    const nudge = fillMessage(config.followGate.notFollowingMessage, config);
    await sendDM(account, senderId, nudge, followButton(config));
    logEvent(account.ig_id, 'dm_sent', { igUserId: senderId, username: profile.username, dmSent: nudge, ruleMatched: 'follow-gate:not-yet' });
  }
}

// --- Story mentions ---

async function handleStoryMention(account, msg) {
  const config = configFor(account);
  const userId = msg.sender?.id;
  if (!userId) return;

  upsertLead(account.ig_id, userId, null, 'story_mention');
  logEvent(account.ig_id, 'story_mention', { igUserId: userId });

  if (!config.storyMention?.enabled || alreadyReplied(account, config, userId)) return;
  await deliverLink(account, config, { userId, ruleId: 'story_mention', reply: config.storyMention.reply });
  recentReplies.set(account.ig_id, userId);
}

// --- Direct messages ---

async function handleDirectMessage(account, msg) {
  const config = configFor(account);
  const senderId = msg.sender?.id;
  const text = msg.message?.text || '';
  if (!senderId || senderId === account.ig_id) return;

  upsertLead(account.ig_id, senderId, null, 'dm');
  logEvent(account.ig_id, 'dm_received', { igUserId: senderId, commentText: text });

  // 1. Someone in the follow-first step: any reply (or the button) triggers a follow check.
  const convo = getActiveConversation(account.ig_id, senderId);
  if (convo?.flow_id === 'follow-gate') {
    if (config.followGate?.enabled) return continueFollowGate(account, config, convo, senderId);
    endConversation(convo.id); // gate was switched off: just send what they were promised
    const { reply, ruleId, postId, variant, link } = JSON.parse(convo.data || '{}');
    await deliverLink(account, withRuleLink(config, { link }), { userId: senderId, postId, ruleId, variant, reply });
    return;
  }

  // 2. Someone partway through a multi-step flow.
  if (await handleFlowReply(account, config, senderId, null, text)) return;

  if (!text) return;

  // 3. Keyword rules only answer DMs when the rule says so, and only once per window,
  //    so a chat that happens to mention a keyword doesn't get the link again.
  const dmRules = postRulesFirst(config.rules).filter(r => r.answerDms);
  const rule = matchKeywords(text, dmRules, { caseSensitive: config.settings.caseSensitive });
  if (!rule || alreadyReplied(account, config, senderId)) return;

  const { reply, variant } = chooseVersion(rule);
  await deliverLink(account, withRuleLink(config, rule), { userId: senderId, ruleId: rule.id, variant, reply });
  recentReplies.set(account.ig_id, senderId);
}
