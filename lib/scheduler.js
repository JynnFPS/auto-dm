import { getDueMessages, markMessageSent, markMessageSkipped, getAccount, linkWasClicked, lastMessageFrom, logEvent } from './db.js';
import { sendDM } from './messenger.js';
import { loadConfig, linkMessage } from './config.js';

// Instagram lets a business message someone only within 24 hours of their last message.
// Keep a margin so a reminder never lands right on the edge.
const WINDOW_HOURS = 23.5;

export function startScheduler() {
  setInterval(processDueMessages, 30_000);
  console.log('Scheduler started — checking for follow-ups every 30s');
}

async function processDueMessages() {
  for (const msg of getDueMessages()) {
    const account = getAccount(msg.account_id);
    if (!account) {
      markMessageSent(msg.id); // account was removed
      continue;
    }
    try {
      if (msg.kind === 'tap-reminder') await sendTapReminder(account, msg);
      else {
        await sendDM(account, msg.ig_user_id, msg.message);
        markMessageSent(msg.id);
        console.log(`Scheduled follow-up sent to ${msg.ig_user_id} from @${account.username || account.ig_id}`);
      }
    } catch (err) {
      console.error(`Failed to send scheduled message ${msg.id}:`, err.message);
      // Don't retry a reminder forever: Instagram refusing it usually means the window closed.
      if (msg.kind === 'tap-reminder') markMessageSkipped(msg.id, 'failed');
    }
  }
}

async function sendTapReminder(account, msg) {
  const data = JSON.parse(msg.data || '{}');
  const config = loadConfig(account.ig_id);

  if (!config.tapReminder?.enabled) return markMessageSkipped(msg.id, 'off');
  if (linkWasClicked(data.code)) return markMessageSkipped(msg.id, 'tapped');

  const last = lastMessageFrom(account.ig_id, msg.ig_user_id);
  const hoursSince = last ? (Date.now() - new Date(last + 'Z')) / 3_600_000 : Infinity;
  if (hoursSince > WINDOW_HOURS) return markMessageSkipped(msg.id, 'window');

  // Same short link as before, so a tap still counts toward the original post and version.
  const { text, buttons } = linkMessage(config.tapReminder.message, {
    ...config, link: data.url, accountUsername: account.username,
  });
  await sendDM(account, msg.ig_user_id, text, buttons);
  markMessageSent(msg.id);
  logEvent(account.ig_id, 'dm_sent', { igUserId: msg.ig_user_id, dmSent: text, ruleMatched: 'tap-reminder' });
  console.log(`Reminder sent to ${msg.ig_user_id} (hadn't tapped) from @${account.username || account.ig_id}`);
}
