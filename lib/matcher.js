// Match a comment/DM text against keyword rules, with optional post filtering

export function matchKeywords(text, rules, { caseSensitive = false, postId = null } = {}) {
  const normalizedText = caseSensitive ? text : text.toLowerCase();

  for (const rule of rules) {
    // If rule is locked to specific posts, skip if this post doesn't match
    if (rule.postIds?.length > 0 && postId && !rule.postIds.includes(postId)) {
      continue;
    }

    const keywords = rule.keywords.map(k => caseSensitive ? k : k.toLowerCase());

    const matched = rule.matchMode === 'all'
      ? keywords.every(k => normalizedText.includes(k))
      : keywords.some(k => normalizedText.includes(k));

    if (matched) return rule;
  }

  return null;
}

export function matchFlow(text, flows, caseSensitive = false) {
  const normalizedText = caseSensitive ? text : text.toLowerCase();

  for (const [flowId, flow] of Object.entries(flows)) {
    const triggers = flow.trigger.map(t => caseSensitive ? t : t.toLowerCase());
    if (triggers.some(t => normalizedText.includes(t))) {
      return { flowId, flow };
    }
  }

  return null;
}
