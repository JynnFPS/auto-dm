import { sendDM } from './messenger.js';
import { fillMessage } from './config.js';
import { getActiveConversation, startConversation, advanceConversation, endConversation, updateLeadEmail, scheduleMessage, logEvent } from './db.js';

// `send` delivers the first message: a private reply for comments, a DM otherwise.
export async function handleFlowTrigger(account, igUserId, username, flowId, flow, send) {
  const firstStep = flow.steps[0];
  if (!firstStep) return;

  await send(firstStep.message);
  startConversation(account.ig_id, igUserId, flowId);
  logEvent(account.ig_id, 'flow_started', { igUserId, username, dmSent: firstStep.message, ruleMatched: flowId });
}

export async function handleFlowReply(account, config, igUserId, username, text) {
  const convo = getActiveConversation(account.ig_id, igUserId);
  if (!convo) return false;

  const flow = (config.flows || {})[convo.flow_id];
  if (!flow) return false;

  const currentStep = flow.steps[convo.current_step];
  if (!currentStep?.expectReply) return false;

  if (currentStep.captureAs === 'email') {
    const email = extractEmail(text);
    if (email) updateLeadEmail(account.ig_id, igUserId, email);
  }

  const nextIndex = convo.current_step + 1;
  if (nextIndex >= flow.steps.length) {
    endConversation(convo.id);
    return true;
  }

  const nextStep = flow.steps[nextIndex];
  advanceConversation(convo.id, nextIndex);
  const message = fillMessage(nextStep.message, config);
  await sendDM(account, igUserId, message);
  logEvent(account.ig_id, 'flow_step', { igUserId, username, dmSent: message, ruleMatched: `${convo.flow_id}:step${nextIndex}` });

  if (nextStep.followUp) {
    scheduleMessage(account.ig_id, igUserId, fillMessage(nextStep.followUp.message, config), nextStep.followUp.delay);
  }
  if (!nextStep.expectReply) endConversation(convo.id);
  return true;
}

function extractEmail(text) {
  const match = text.match(/[\w.+-]+@[\w-]+\.[\w.-]+/);
  return match ? match[0] : null;
}
