let activityChart = null;
let hoursChart = null;
let lastStats = null;
let range = Number(localStorage.getItem('range')) || 7;
let currentAccount = localStorage.getItem('account') || '';
let currentView = 'overview';

const $ = id => document.getElementById(id);

function el(tag, props = {}, children = []) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

// Every account-specific request carries ?account=
function api(path, options) {
  const sep = path.includes('?') ? '&' : '?';
  return fetch(`${path}${sep}account=${encodeURIComponent(currentAccount)}`, options);
}

// --- Navigation ---
function showView(view) {
  currentView = view;
  document.querySelectorAll('.nav-link').forEach(l => {
    const on = l.dataset.view === view;
    l.classList.toggle('active', on);
    if (on) l.setAttribute('aria-current', 'page'); else l.removeAttribute('aria-current');
  });
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  $(`view-${view}`).classList.add('active');
  window.scrollTo(0, 0);
  const sheet = document.querySelector('.sheet'); if (sheet) sheet.scrollTop = 0;

  if (view === 'overview') loadDashboard();
  if (view === 'automations') loadAutomations();
  if (view === 'leads') loadLeads();
  if (view === 'activity') loadActivityLog();
}

document.querySelectorAll('.nav-link, [data-goto]').forEach(link => {
  link.addEventListener('click', e => {
    e.preventDefault();
    if (!currentAccount) return showView('add-account');
    showView(link.dataset.view || link.dataset.goto);
  });
});

// --- Accounts ---
// The account menu is drawn by the app (not the system's <select>), so it looks
// the same everywhere. It follows the ARIA listbox pattern for keyboard and screen readers.
let accounts = [];
let activeIndex = -1;
const pickerBtn = $('account-button');
const pickerMenu = $('account-menu');
const pickerList = $('account-list');

const accountName = a => (a.username ? `@${a.username}` : a.ig_id);
const tickIcon = () => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', 'tick');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = '<path d="m3.5 8.5 3 3 6-7"/>';
  return svg;
};

async function loadAccounts(selectId) {
  accounts = await (await fetch('/api/accounts')).json();
  if (selectId) currentAccount = selectId;
  if (!accounts.some(a => a.ig_id === currentAccount)) currentAccount = accounts[0]?.ig_id || '';
  localStorage.setItem('account', currentAccount);
  renderPicker();
  return accounts;
}

function renderPicker() {
  const current = accounts.find(a => a.ig_id === currentAccount);
  $('account-current').textContent = current ? accountName(current) : 'No account yet';
  $('account-avatar').textContent = current ? (current.username || '#')[0] : '';

  pickerList.replaceChildren(...accounts.map((a, i) => {
    const li = el('li', { className: 'picker-option', id: `acct-${a.ig_id}`, role: 'option' }, [
      el('span', { className: 'avatar', textContent: (a.username || '#')[0] }),
      el('span', { className: 'name', textContent: accountName(a) }),
      tickIcon(),
    ]);
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', String(a.ig_id === currentAccount));
    li.addEventListener('click', () => chooseAccount(a.ig_id));
    li.addEventListener('mousemove', () => setActive(i));
    return li;
  }));
}

function setActive(i) {
  const options = pickerList.querySelectorAll('.picker-option');
  if (!options.length) return;
  activeIndex = (i + options.length) % options.length;
  options.forEach((o, n) => o.classList.toggle('is-active', n === activeIndex));
  const active = options[activeIndex];
  pickerList.setAttribute('aria-activedescendant', active.id);
  active.scrollIntoView({ block: 'nearest' });
}

function openPicker() {
  pickerMenu.hidden = false;
  pickerBtn.setAttribute('aria-expanded', 'true');
  setActive(Math.max(0, accounts.findIndex(a => a.ig_id === currentAccount)));
  pickerList.focus();
}

function closePicker(returnFocus = true) {
  if (pickerMenu.hidden) return;
  pickerMenu.hidden = true;
  pickerBtn.setAttribute('aria-expanded', 'false');
  if (returnFocus) pickerBtn.focus();
}

function chooseAccount(id) {
  closePicker();
  if (id === currentAccount) return;
  currentAccount = id;
  localStorage.setItem('account', currentAccount);
  renderPicker();
  showView(currentView === 'add-account' ? 'overview' : currentView);
}

pickerBtn.addEventListener('click', () => (pickerMenu.hidden ? openPicker() : closePicker()));
pickerBtn.addEventListener('keydown', e => {
  if (['ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); openPicker(); }
});

pickerList.addEventListener('keydown', e => {
  if (e.key === 'ArrowDown') { e.preventDefault(); setActive(activeIndex + 1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(activeIndex - 1); }
  else if (e.key === 'Home') { e.preventDefault(); setActive(0); }
  else if (e.key === 'End') { e.preventDefault(); setActive(accounts.length - 1); }
  else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (accounts[activeIndex]) chooseAccount(accounts[activeIndex].ig_id); }
  else if (e.key === 'Escape') { e.preventDefault(); closePicker(); }
  else if (e.key === 'Tab') { closePicker(false); }
  else if (/^[a-z0-9]$/i.test(e.key)) {
    // Type a letter to jump to the next account starting with it.
    const start = activeIndex + 1;
    for (let n = 0; n < accounts.length; n++) {
      const i = (start + n) % accounts.length;
      if ((accounts[i].username || accounts[i].ig_id).toLowerCase().startsWith(e.key.toLowerCase())) { setActive(i); break; }
    }
  }
});

document.addEventListener('pointerdown', e => {
  if (!$('account-picker').contains(e.target)) closePicker(false);
});

$('add-account-link').addEventListener('click', () => { closePicker(false); showView('add-account'); });

$('add-account-form').addEventListener('submit', async e => {
  e.preventDefault();
  const status = $('add-status');
  const button = e.submitter;
  status.className = 'save-status';
  status.textContent = 'Checking with Meta…';
  button.disabled = true;
  try {
    const res = await fetch('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ igId: $('new-ig-id').value.trim(), token: $('new-token').value.trim() }),
    });
    const data = await res.json();
    if (!res.ok) {
      status.className = 'save-status err';
      status.textContent = data.error;
      if (data.needId) { $('new-ig-field').hidden = false; $('new-ig-id').focus(); }
      return;
    }
    e.target.reset();
    await loadAccounts(data.ig_id);
    status.textContent = '';
    showView('automations');
  } catch {
    status.className = 'save-status err';
    status.textContent = 'Could not reach the server';
  } finally {
    button.disabled = false;
  }
});

// --- Overview ---
document.querySelectorAll('.seg-btn[data-range]').forEach(btn => {
  btn.classList.toggle('active', Number(btn.dataset.range) === range);
  btn.addEventListener('click', () => {
    range = Number(btn.dataset.range);
    localStorage.setItem('range', range);
    document.querySelectorAll('.seg-btn[data-range]').forEach(b => b.classList.toggle('active', b === btn));
    loadDashboard();
  });
});

async function loadDashboard() {
  if (!currentAccount) return;
  try {
    const stats = await (await api(`/api/stats?days=${range}`)).json();
    lastStats = stats;
    document.querySelectorAll('.range-label').forEach(n => { n.textContent = `Last ${range} days`; });
    renderStats(stats);
    renderActivityChart(stats.dailyActivity);
    renderHoursChart(stats.hourlyActivity);
    renderRules(stats.topKeywords);
    renderFlow(stats.funnel, stats.reminders);
    renderFunnel(stats.followGate);
    renderPosts(stats.posts, stats.insights);
    loadRecentEvents();
  } catch (err) {
    console.error('Failed to load dashboard:', err);
  }
}

function note(target, count, words) {
  target.replaceChildren(count > 0 ? el('span', { className: 'up', textContent: `+${count}` }) : '0', ` ${words}`);
}

function renderStats(stats) {
  $('stat-dms-sent').textContent = formatNumber(stats.dmsSent);
  note($('stat-dms-today'), stats.dmsSentToday, 'today');
  $('stat-comments').textContent = formatNumber(stats.commentsReceived);
  note($('stat-comments-today'), stats.commentsToday, 'today');
  $('stat-total-leads').textContent = formatNumber(stats.totalLeads);
  note($('stat-leads-week'), stats.leadsThisWeek, 'this week');

  const f = stats.followers;
  const change = $('stat-followers-change');
  if (!f) {
    $('stat-followers').textContent = '–';
    change.textContent = 'Reading from Instagram…';
  } else {
    $('stat-followers').textContent = formatNumber(f.current);
    const sinceRange = (Date.now() - new Date(f.since + 'Z')) / 86400000 >= range - 0.05;
    const label = sinceRange ? `in ${range} days` : `since ${formatDate(f.since)}`;
    const sign = f.change > 0 ? '+' : f.change < 0 ? '−' : '';
    change.replaceChildren(
      f.change > 0 ? el('span', { className: 'up', textContent: `${sign}${Math.abs(f.change)}` }) : `${sign}${Math.abs(f.change)}`,
      ` ${label}`,
    );
    change.title = 'Instagram only shares the current total, so the app records it every 30 minutes.';
  }
}

const SVG = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}) => {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if ((k === 'fill' || k === 'stroke') && /^(var|color-mix)\(/.test(v)) n.style[k] = v;
    else n.setAttribute(k, v);
  }
  return n;
};

// A stepped funnel: one row per stage (count, name, bar sized against the first stage), and between rows
// what share carried on and how many dropped off. Drawn at its final size: no animation.
function renderSteps(box, stages, foot) {
  const top = Math.max(1, stages[0].count || 0);
  const list = el('ol', { className: 'fs-list' });
  stages.forEach((s, i) => {
    const prev = stages[i - 1];
    if (prev && prev.count != null && s.count != null) {
      const lost = Math.max(0, prev.count - s.count);
      list.append(el('li', { className: 'fs-gap', 'aria-hidden': 'true' }, [
        el('b', { textContent: pct(s.count, prev.count) }),
        el('span', { textContent: lost ? `carried on · ${formatNumber(lost)} dropped off` : 'carried on' }),
      ]));
    }
    const bar = el('div', { className: 'fs-bar' + (s.count == null ? ' fs-bar-off' : '') });
    if (s.count != null) bar.style.setProperty('--w', `${Math.max(s.count ? 1.5 : 0, (s.count / top) * 100)}%`);
    list.append(el('li', { className: `fs fs-${Math.min(i, 3)}` }, [
      el('span', { className: 'fs-count', textContent: s.count == null ? '–' : formatNumber(s.count) }),
      el('span', { className: 'fs-name', textContent: s.name }),
      el('div', { className: 'fs-track' }, [bar]),
      s.hint ? el('span', { className: 'fs-hint', textContent: s.hint }) : null,
    ].filter(Boolean)));
  });
  box.replaceChildren(list, ...(foot ? [el('p', { className: 'flow-note', textContent: foot })] : []));
}

// Conversion: commented → got the DM → (followed) → tapped the link, in people, not messages.
function renderFlow(f, reminders) {
  const box = $('flow');
  $('flow-meta').textContent = `Last ${range} days · people, not messages`;
  if (!f || !f.commented) {
    $('flow-headline').textContent = '';
    box.replaceChildren(el('p', { className: 'empty', textContent: `No comments in the last ${range} days.` }));
    return;
  }
  const tracking = !!f.trackingSince;
  const stages = [
    { name: 'Commented', count: f.commented },
    { name: 'Got the DM', count: f.dmed },
    ...(f.followed ? [{ name: 'Followed you', count: f.followed }] : []),
    { name: 'Tapped the link', count: tracking ? f.clicked : null, hint: tracking ? '' : 'Counted from the next DM on' },
  ];

  const head = $('flow-headline');
  if (tracking) {
    head.replaceChildren(el('b', { textContent: pct(f.clicked, f.commented) }),
      `of people who commented tapped your link (${f.clicked} of ${f.commented}).`);
  } else {
    head.replaceChildren(el('b', { textContent: pct(f.dmed, f.commented) }),
      `of people who commented got the DM. Link taps start counting with the next DM.`);
  }

  const note = tracking
    ? `${f.totalClicks} taps in all, from ${f.linksSent} links sent. Taps by link-preview bots aren't counted.`
    : 'Each DM now gets its own short link, so taps are counted from the next DM on.';
  const r = reminders || {};
  const remindNote = r.sent || r.skippedTapped || r.waiting
    ? ` Reminders: ${r.sent} sent, ${r.tappedAfter} tapped after one${r.skippedTapped ? `, ${r.skippedTapped} not needed (already tapped)` : ''}${r.waiting ? `, ${r.waiting} waiting` : ''}.`
    : '';
  renderSteps(box, stages, note + remindNote);
}

const pct = (part, whole) => (whole ? `${Math.round((part / whole) * 100)}%` : '–');

function renderFunnel(g) {
  const box = $('funnel');
  if (!g || !g.asked) {
    const link = el('a', { href: '#', textContent: 'Automations' });
    link.addEventListener('click', e => { e.preventDefault(); showView('automations'); });
    box.replaceChildren(el('p', { className: 'funnel-off' }, [
      `No one was asked to follow in the last ${range} days. Turn on "Ask them to follow first" in `, link, '.',
    ]));
    return;
  }
  renderSteps(box, [
    { name: 'Asked to follow', count: g.asked },
    { name: 'Tapped "I followed"', count: g.tapped },
    { name: 'Following, got the link', count: g.confirmed },
  ], g.nudged
    ? `${g.nudged} tapped before following and got a nudge. ${g.followedAfterNudge} of them followed after it.`
    : 'Nobody has tapped the button before following yet.');
}

function renderPosts(posts, insights) {
  $('posts-meta').textContent = insights === 'on'
    ? 'Views from Instagram. Follows count people who followed to get the link.'
    : 'Follows count people who followed to get the link';
  const box = $('top-posts');
  if (!posts?.length) {
    box.replaceChildren(el('p', { className: 'empty', textContent: `No comments on your posts in the last ${range} days.` }));
    return;
  }
  const num = (v, cls = '') => el('td', { className: `num ${cls} ${v ? '' : 'zero'}`.trim(), textContent: v ?? '–' });
  const head = el('tr', {}, [
    el('th', { textContent: 'Post' }),
    insights === 'on' ? el('th', { className: 'num hide-narrow', textContent: 'Views' }) : null,
    el('th', { className: 'num hide-narrow', textContent: 'Likes' }),
    el('th', { className: 'num hide-phone', textContent: 'Comments' }),
    el('th', { className: 'num', textContent: 'DMs sent' }),
    el('th', { className: 'num', textContent: 'Follows' }),
    el('th', { className: 'num', textContent: 'Link taps' }),
  ].filter(Boolean));
  const rows = posts.map(p => {
    const caption = (p.caption || '').split('\n')[0].trim() || (p.media_type === 'VIDEO' ? 'Untitled reel' : 'Untitled post');
    const thumb = p.thumbnail_url
      ? el('img', { className: 'post-thumb', src: p.thumbnail_url, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer' })
      : el('span', { className: 'post-thumb' });
    thumb.addEventListener?.('error', () => thumb.replaceWith(el('span', { className: 'post-thumb' })));
    const title = p.permalink
      ? el('a', { className: 'post-caption', href: p.permalink, target: '_blank', rel: 'noopener', textContent: caption })
      : el('span', { className: 'post-caption', textContent: caption });
    const ig = p.insights ? JSON.parse(p.insights) : {};
    const kind = p.media_type === 'VIDEO' ? 'Reel' : p.media_type === 'CAROUSEL_ALBUM' ? 'Carousel' : p.media_type ? 'Photo' : 'Post';
    return el('tr', {}, [
      el('td', {}, [el('div', { className: 'post-cell' }, [thumb, el('div', { className: 'post-text' }, [
        title,
        el('p', { className: 'post-meta', textContent: p.posted_at ? `${kind} · ${formatDate(p.posted_at.replace(/\+0000$/, '').replace('T', ' '))}` : kind }),
      ])])]),
      insights === 'on' ? num(ig.views ?? ig.reach ?? null, 'hide-narrow') : null,
      num(p.like_count, 'hide-narrow'),
      num(p.comments, 'hide-phone'),
      num(p.dms, ''),
      el('td', { className: `num big ${p.follows ? '' : 'zero'}`.trim(), textContent: p.follows }),
      num(p.clicks, ''),
    ].filter(Boolean));
  });
  box.replaceChildren(el('table', { className: 'posts' }, [el('thead', {}, [head]), el('tbody', {}, rows)]));
}

// The server only returns days that had activity; fill in the quiet ones.
function fillDays(data, days) {
  const byDate = Object.fromEntries(data.map(d => [d.date, d]));
  const out = [];
  const today = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i));
    const key = d.toISOString().slice(0, 10);
    out.push(byDate[key] || { date: key, dms: 0, comments: 0, stories: 0 });
  }
  return out;
}

function renderActivityChart(raw) {
  const data = fillDays(raw, range);
  const t = theme();
  if (activityChart) activityChart.destroy();

  const line = (label, values, color, dash) => ({
    label,
    data: values,
    borderColor: color,
    borderWidth: 1.75,
    borderDash: dash || [],
    pointRadius: 0,
    pointHoverRadius: 4,
    pointHoverBackgroundColor: color,
    cubicInterpolationMode: 'monotone',
    fill: false,
  });

  activityChart = new Chart($('chart-activity'), {
    type: 'line',
    data: {
      labels: data.map(d => new Date(d.date + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })),
      datasets: [
        line('DMs sent', data.map(d => d.dms), t.violet),
        line('Comments', data.map(d => d.comments), t.pencil, [4, 4]),
      ],
    },
    options: chartOptions({ maxTicks: range > 14 ? 8 : range }),
  });
}

function renderHoursChart(data) {
  const t = theme();
  if (hoursChart) hoursChart.destroy();

  // Stored in UTC; show the viewer's own hours.
  const shift = -new Date().getTimezoneOffset() / 60;
  const counts = Array(24).fill(0);
  for (const d of data) counts[((Math.round(d.hour + shift) % 24) + 24) % 24] += d.count;
  const max = Math.max(...counts, 1);

  hoursChart = new Chart($('chart-hours'), {
    type: 'bar',
    data: {
      labels: counts.map((_, h) => (h % 12 || 12) + (h < 12 ? 'a' : 'p')),
      datasets: [{
        label: 'Events',
        data: counts,
        backgroundColor: counts.map(c => (c === max && c > 0 ? t.violet : t.barMuted)),
        borderRadius: 2,
        borderSkipped: false,
        barPercentage: 0.7,
        categoryPercentage: 1,
      }],
    },
    options: chartOptions({ maxTicks: 6, bars: true }),
  });
}

function ruleLabel(id) {
  return {
    'follow-gate': 'Asked to follow',
    'follow-gate:not-yet': 'Not following yet',
    'every-comment': 'Everyone else',
    story_mention: 'Story mention',
  }[id] || id;
}

function renderRules(rules) {
  const box = $('keywords-list');
  if (!rules.length) {
    box.replaceChildren(el('p', { className: 'empty', textContent: 'Nothing yet.' }));
    return;
  }
  const max = rules[0].count;
  box.replaceChildren(...rules.map(r => {
    const fill = el('div', { className: 'bar-fill' });
    fill.style.width = `${(r.count / max) * 100}%`;
    return el('div', { className: 'bar-row' }, [
      el('span', { className: 'bar-name', textContent: ruleLabel(r.rule_matched) }),
      el('span', { className: 'bar-count', textContent: r.count }),
      el('div', { className: 'bar-track' }, [fill]),
    ]);
  }));
}

// --- Latest and Activity ---
function who(e) {
  return e.username ? `@${e.username}` : 'Someone';
}

// Plain sentence for an event, built as nodes so names stay bold and text stays escaped.
function describe(e) {
  const name = el('b', { textContent: who(e) });
  switch (e.type) {
    case 'comment': return [name, ' commented'];
    case 'dm_received': return [name, ' sent you a DM'];
    case 'story_mention': return [name, ' mentioned you in their story'];
    case 'follow_confirmed': return [name, ' followed you and got the link'];
    case 'link_clicked': return [e.username ? name : 'Someone', ' tapped your link'];
    case 'flow_started': return ['Started a flow with ', name];
    case 'flow_step': return ['Flow message sent to ', name];
    case 'dm_sent':
      if (e.rule_matched === 'follow-gate') return ['Asked ', name, ' to follow first'];
      if (e.rule_matched === 'follow-gate:not-yet') return [name, ' tapped the button but isn\'t following yet'];
      if (e.rule_matched === 'tap-reminder') return ['Reminded ', name, " (hadn't tapped the link)"];
      return ['Sent the DM to ', name];
    default: return [e.type, ' from ', name];
  }
}

function tag(type) {
  const labels = { comment: 'Comment', dm_sent: 'DM sent', dm_received: 'DM in', story_mention: 'Story', follow_confirmed: 'Followed', link_clicked: 'Link tap', flow_started: 'Flow', flow_step: 'Flow' };
  return el('span', { className: `tag tag-${type}`, textContent: labels[type] || type });
}

async function loadRecentEvents() {
  const box = $('recent-events');
  try {
    const events = await (await api('/api/events?limit=8')).json();
    if (!events.length) return box.replaceChildren(el('p', { className: 'empty', textContent: 'Nothing yet. Comments show up here as they come in.' }));
    box.replaceChildren(...events.map(e => el('div', { className: 'entry' }, [
      tag(e.type),
      el('p', { className: 'entry-title' }, describe(e)),
      el('time', { className: 'entry-time', dateTime: e.created_at, textContent: timeAgo(e.created_at) }),
    ])));
  } catch (err) {
    console.error('Failed to load events:', err);
  }
}

async function loadActivityLog() {
  const box = $('activity-log');
  try {
    const events = await (await api('/api/events?limit=100')).json();
    if (!events.length) return box.replaceChildren(el('p', { className: 'empty', textContent: 'No activity yet.' }));
    box.replaceChildren(...events.map(e => el('div', { className: 'entry' }, [
      el('time', { className: 'entry-time', dateTime: e.created_at, textContent: `${formatDate(e.created_at)} ${formatTime(e.created_at)}` }),
      tag(e.type),
      el('div', { className: 'entry-main' }, [
        el('p', { className: 'entry-title' }, describe(e)),
        ...(e.comment_text || e.dm_sent ? [el('p', { className: 'entry-detail', textContent: e.comment_text || e.dm_sent })] : []),
      ]),
    ])));
  } catch (err) {
    console.error('Failed to load activity log:', err);
  }
}

// --- Leads ---
async function loadLeads(query) {
  try {
    const url = query ? `/api/leads?q=${encodeURIComponent(query)}` : '/api/leads';
    const leads = await (await api(url)).json();
    const sources = { comment: 'Comment', dm: 'DM', story_mention: 'Story mention' };
    $('leads-empty').hidden = leads.length > 0;
    $('leads-body').replaceChildren(...leads.map(l => el('tr', {}, [
      el('td', { className: 'user', textContent: l.username ? `@${l.username}` : '–' }),
      el('td', { className: l.email ? '' : 'dim', textContent: l.email || '–' }),
      el('td', { textContent: sources[l.source] || l.source || '–' }),
      el('td', { className: 'num', textContent: l.total_events || 0 }),
      el('td', { className: 'date', textContent: formatDate(l.first_seen_at) }),
      el('td', { className: 'date', textContent: timeAgo(l.last_active_at) }),
    ])));
  } catch (err) {
    console.error('Failed to load leads:', err);
  }
}

let searchTimeout;
$('lead-search').addEventListener('input', e => {
  clearTimeout(searchTimeout);
  searchTimeout = setTimeout(() => loadLeads(e.target.value), 250);
});

// --- Chart styling ---
function theme() {
  const css = getComputedStyle(document.body);
  const read = (name, fallback) => {
    const probe = el('span');
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value || fallback;
  };
  return {
    violet: read('--violet', '#6B4EE6'),
    pencil: read('--pencil', '#9E9C96'),
    graphite: read('--graphite', '#6B6964'),
    ink: read('--ink', '#1A1917'),
    rule: read('--rule', 'rgba(26,25,23,.08)'),
    raised: read('--raised', '#fff'),
    barMuted: read('--rule-strong', 'rgba(26,25,23,.14)'),
    font: css.fontFamily,
  };
}

function chartOptions({ maxTicks = 7, bars = false } = {}) {
  const t = theme();
  const ticks = { color: t.pencil, font: { family: t.font, size: 11 }, maxTicksLimit: maxTicks, maxRotation: 0, autoSkipPadding: 12 };
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: { duration: 300 },
    interaction: { intersect: false, mode: 'index' },
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: t.raised,
        borderColor: t.rule,
        borderWidth: 1,
        titleColor: t.ink,
        bodyColor: t.graphite,
        padding: 10,
        cornerRadius: 6,
        boxWidth: 8,
        boxHeight: 8,
        titleFont: { family: t.font, weight: 600, size: 12 },
        bodyFont: { family: t.font, size: 12 },
      },
    },
    scales: {
      x: { grid: { display: false }, border: { color: t.rule }, ticks },
      y: {
        beginAtZero: true,
        grid: { color: t.rule, drawTicks: false },
        border: { display: false },
        ticks: { ...ticks, maxTicksLimit: bars ? 3 : 4, precision: 0, padding: 8 },
      },
    },
  };
}

// --- Formatting ---
function formatNumber(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 10_000) return (n / 1000).toFixed(1) + 'K';
  return Number(n).toLocaleString('en-US');
}

function timeAgo(dateStr) {
  if (!dateStr) return '–';
  const mins = Math.floor((Date.now() - new Date(dateStr + 'Z').getTime()) / 60000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return formatDate(dateStr);
}

function formatDate(dateStr) {
  if (!dateStr) return '–';
  return new Date(dateStr + 'Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function formatTime(dateStr) {
  if (!dateStr) return '';
  return new Date(dateStr + 'Z').toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

// --- Automations ---
let loadedConfig = {};

let mediaList = [];
let abResults = [];

// A small toggle button that opens one of a rule's optional settings.
function ruleExtra(label, panel, hasValue) {
  const chip = el('button', { type: 'button', className: 'rule-chip', ariaExpanded: 'false' }, [
    el('span', { className: 'chip-label', textContent: label() }),
    el('span', { className: 'chev', textContent: '▾', ariaHidden: 'true' }),
  ]);
  chip.setAttribute('aria-expanded', 'false');
  panel.hidden = true;
  const refresh = () => {
    chip.querySelector('.chip-label').textContent = label();
    chip.classList.toggle('has-value', hasValue());
  };
  chip.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    chip.setAttribute('aria-expanded', String(!panel.hidden));
  });
  panel.addEventListener('input', refresh);
  panel.addEventListener('change', refresh);
  refresh();
  return { chip, refresh };
}

function reelPicker(card, selected) {
  const panel = el('div', { className: 'rule-panel' });
  const ids = new Set(selected);
  const save = () => {
    card.dataset.postIds = JSON.stringify([...ids]);
    panel.dispatchEvent(new Event('change', { bubbles: true }));
  };
  if (!mediaList.length) {
    panel.append(el('p', { className: 'hint', textContent: 'Your posts load from Instagram a minute after the server starts. Come back shortly.' }));
    return panel;
  }
  const count = el('span');
  const updateCount = () => { count.textContent = ids.size ? `Only on ${ids.size} selected` : 'On every post'; };
  const grid = el('div', { className: 'reel-grid' }, mediaList.map(m => {
    const box = el('input', { type: 'checkbox', checked: ids.has(m.id) });
    const caption = (m.caption || '').split('\n')[0].trim() || 'Untitled';
    box.setAttribute('aria-label', `${caption} (${formatDate(String(m.posted_at || '').replace(/\+0000$/, '').replace('T', ' '))})`);
    box.addEventListener('change', () => { box.checked ? ids.add(m.id) : ids.delete(m.id); updateCount(); save(); });
    const pic = m.thumbnail_url
      ? el('img', { src: m.thumbnail_url, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer' })
      : el('span', { className: 'reel-blank' });
    return el('label', { className: 'reel-tile', title: caption }, [
      box, pic, el('span', { className: 'reel-tick', ariaHidden: 'true', textContent: '✓' }),
      el('span', { className: 'reel-date', textContent: m.posted_at ? formatDate(m.posted_at.replace(/\+0000$/, '').replace('T', ' ')) : '' }),
    ]);
  }));
  const clear = el('button', { type: 'button', textContent: 'Use on every post' });
  clear.addEventListener('click', () => { ids.clear(); grid.querySelectorAll('input').forEach(i => { i.checked = false; }); updateCount(); save(); });
  updateCount();
  panel.append(
    el('p', { className: 'hint', textContent: 'Pick reels and this rule only answers comments on them. Rules for picked reels are checked before rules for every post.' }),
    grid,
    el('div', { className: 'reel-actions' }, [count, clear]),
  );
  return panel;
}

function abSummary(ruleId) {
  const rows = abResults.filter(r => r.rule_id === ruleId);
  const box = el('div', { className: 'ab-box' });
  if (!rows.length) {
    box.append(el('p', { className: 'ab-note', textContent: 'Results show here after a few people get each version. Needs "Count link taps" on.' }));
    return box;
  }
  const rate = r => (r.sent ? r.tapped / r.sent : 0);
  const a = rows.find(r => r.variant === 'A') || { variant: 'A', sent: 0, tapped: 0 };
  const b = rows.find(r => r.variant === 'B') || { variant: 'B', sent: 0, tapped: 0 };
  const enough = a.sent >= 10 && b.sent >= 10;
  const winner = enough && rate(a) !== rate(b) ? (rate(a) > rate(b) ? 'A' : 'B') : null;
  const grid = el('div', { className: 'ab-result' });
  for (const r of [a, b]) {
    const fill = el('div', { className: `ab-fill ${winner === r.variant ? 'ab-win' : ''}` });
    fill.style.width = `${Math.round(rate(r) * 100)}%`;
    grid.append(
      el('span', { className: 'ab-name', textContent: `Version ${r.variant}` }),
      el('div', { className: 'ab-track' }, [fill]),
      el('span', { className: 'ab-num', textContent: `${pct(r.tapped, r.sent)} tapped · ${r.tapped}/${r.sent}` }),
    );
  }
  box.append(grid, el('p', {
    className: 'ab-note',
    textContent: winner
      ? `Version ${winner} is ahead so far (last 30 days).`
      : enough ? 'Tied so far (last 30 days).' : 'Too early to call: wait until each version reaches 10 people.',
  }));
  return box;
}

function ruleCard(rule = { id: '', keywords: [], reply: '' }) {
  const name = el('input', { className: 'input rule-name', value: rule.id, placeholder: 'study' });
  const keywords = el('input', { className: 'input rule-keywords', value: rule.keywords.join(', '), placeholder: 'study, notes, guide' });
  const reply = el('textarea', { className: 'input rule-reply', rows: 2, value: rule.reply, placeholder: 'Here you go! {link}' });
  const remove = el('button', { className: 'rule-remove', type: 'button', textContent: 'Remove' });
  const dms = el('input', { type: 'checkbox', className: 'rule-dms', checked: !!rule.answerDms });

  const uid = Math.random().toString(36).slice(2, 8);
  name.id = `rn-${uid}`;
  keywords.id = `rk-${uid}`;
  reply.id = `rr-${uid}`;

  const ownLink = el('input', { className: 'input rule-link', type: 'url', value: rule.link || '', placeholder: 'https://… (leave empty to use your main link)' });
  ownLink.id = `rl-${uid}`;
  const replyB = el('textarea', { className: 'input rule-reply-b', rows: 2, value: rule.replyB || '', placeholder: 'A different way to say it. {link}' });
  replyB.id = `rb-${uid}`;

  const card = el('div', { className: 'rule-card' });
  card.dataset.postIds = JSON.stringify(rule.postIds || []);

  const reelPanel = reelPicker(card, rule.postIds || []);
  const reels = ruleExtra(() => {
    const n = JSON.parse(card.dataset.postIds || '[]').length;
    return n ? `Only on ${n} reel${n === 1 ? '' : 's'}` : 'On every post';
  }, reelPanel, () => JSON.parse(card.dataset.postIds || '[]').length > 0);

  const linkPanel = el('div', { className: 'rule-panel' }, [
    el('label', { className: 'field-label', htmlFor: ownLink.id, textContent: 'Link for this rule' }),
    el('p', { className: 'hint', textContent: '{link} in this rule sends this instead of your main link. Handy when each reel gives away something different.' }),
    ownLink,
  ]);
  const link = ruleExtra(() => (ownLink.value.trim() ? 'Own link' : 'Main link'), linkPanel, () => !!ownLink.value.trim());

  const abPanel = el('div', { className: 'rule-panel' }, [
    el('label', { className: 'field-label', htmlFor: replyB.id, textContent: 'Version B' }),
    el('p', { className: 'hint', textContent: 'Each person gets this DM or the one above, 50/50. Below you see which gets more link taps.' }),
    replyB,
    abSummary(rule.id),
  ]);
  const ab = ruleExtra(() => (replyB.value.trim() ? 'A/B test on' : 'A/B test'), abPanel, () => !!replyB.value.trim());

  card.append(
    el('div', { className: 'rule-fields' }, [
      el('div', {}, [el('label', { className: 'field-label', htmlFor: name.id, textContent: 'Rule name' }), name]),
      el('div', {}, [el('label', { className: 'field-label gap-sm', htmlFor: keywords.id, textContent: 'Comment contains any of' }), keywords]),
    ]),
    el('label', { className: 'field-label gap', htmlFor: reply.id, textContent: 'Send this DM' }), reply,
    el('div', { className: 'rule-extras' }, [reels.chip, link.chip, ab.chip]),
    reelPanel, linkPanel, abPanel,
    el('div', { className: 'rule-foot' }, [
      el('label', { className: 'check' }, [dms, 'Also reply when these words come up in a DM']),
      remove,
    ]),
  );
  remove.addEventListener('click', () => { card.remove(); showEmptyRules(); markDirty(); renderPreview(); });
  return card;
}

function showEmptyRules() {
  const list = $('rules-list');
  const empty = list.querySelector('.rule-empty');
  if (!list.querySelector('.rule-card') && !empty) list.append(el('p', { className: 'rule-empty', textContent: 'No keyword rules yet.' }));
  if (list.querySelector('.rule-card') && empty) empty.remove();
}

function setStatus(text, kind = '') {
  const s = $('save-status');
  s.textContent = text;
  s.className = `save-status ${kind}`;
}

function markDirty() { setStatus('Unsaved changes'); }

function setRemindDelay(hours) {
  const buttons = [...document.querySelectorAll('#cfg-remind-delay .seg-btn')];
  const pick = buttons.find(b => Number(b.dataset.hours) === Number(hours))
    || buttons.reduce((best, b) => (Math.abs(b.dataset.hours - hours) < Math.abs(best.dataset.hours - hours) ? b : best));
  buttons.forEach(b => { b.classList.toggle('active', b === pick); b.setAttribute('aria-checked', String(b === pick)); });
}

document.querySelectorAll('#cfg-remind-delay .seg-btn').forEach(btn => {
  btn.addEventListener('click', () => { setRemindDelay(btn.dataset.hours); markDirty(); });
});

function syncReminder() {
  const tracking = $('cfg-track-enabled').checked;
  $('cfg-remind-enabled').disabled = !tracking;
  $('reminder-row').classList.toggle('is-off', !tracking);
  $('remind-fields').hidden = !(tracking && $('cfg-remind-enabled').checked);
}
['cfg-track-enabled', 'cfg-remind-enabled'].forEach(id => $(id).addEventListener('change', syncReminder));

async function loadAutomations() {
  const [cfg, media, ab] = await Promise.all([
    api('/api/config').then(r => r.json()),
    api('/api/media').then(r => r.json()).catch(() => []),
    api('/api/ab').then(r => r.json()).catch(() => []),
  ]);
  loadedConfig = cfg;
  mediaList = media;
  abResults = ab;

  $('cfg-link').value = cfg.link || '';
  $('cfg-linkbtn-enabled').checked = !!cfg.linkButton?.enabled;
  $('cfg-linkbtn-text').value = cfg.linkButton?.text || '';
  $('cfg-track-enabled').checked = cfg.trackClicks !== false;
  $('cfg-remind-enabled').checked = !!cfg.tapReminder?.enabled;
  $('cfg-remind-message').value = cfg.tapReminder?.message || '';
  setRemindDelay(cfg.tapReminder?.delayHours || 3);
  syncReminder();
  if (!cfg.publicBase) $('track-hint').textContent = 'Each DM gets its own short link through this server, so you can see who tapped it. It starts once the first comment comes in, when the server learns its public address.';
  $('cfg-follow-enabled').checked = !!cfg.followGate?.enabled;
  $('cfg-follow-ask').value = cfg.followGate?.askMessage || '';
  $('cfg-follow-nudge').value = cfg.followGate?.notFollowingMessage || '';
  $('cfg-follow-button').value = cfg.followGate?.buttonText || '';
  $('cfg-all-enabled').checked = !!cfg.replyToAll?.enabled;
  $('cfg-all-message').value = cfg.replyToAll?.message || '';
  $('cfg-public-enabled').checked = !!cfg.publicReply?.enabled;
  $('cfg-public-messages').value = (cfg.publicReply?.messages || []).join('\n');
  $('cfg-story-enabled').checked = !!cfg.storyMention?.enabled;
  $('cfg-story-message').value = cfg.storyMention?.reply || '';

  $('rules-list').replaceChildren(...(cfg.rules || []).map(ruleCard));
  showEmptyRules();
  setStatus('');
  renderPreview();
}

function collectAutomations() {
  return {
    link: $('cfg-link').value.trim(),
    linkButton: { enabled: $('cfg-linkbtn-enabled').checked, text: $('cfg-linkbtn-text').value },
    trackClicks: $('cfg-track-enabled').checked,
    tapReminder: {
      enabled: $('cfg-remind-enabled').checked,
      delayHours: Number(document.querySelector('#cfg-remind-delay .seg-btn.active')?.dataset.hours || 3),
      message: $('cfg-remind-message').value,
    },
    replyToAll: { enabled: $('cfg-all-enabled').checked, message: $('cfg-all-message').value },
    rules: [...document.querySelectorAll('.rule-card')].map(card => ({
      id: card.querySelector('.rule-name').value,
      keywords: card.querySelector('.rule-keywords').value.split(',').map(k => k.trim()).filter(Boolean),
      reply: card.querySelector('.rule-reply').value,
      postIds: JSON.parse(card.dataset.postIds || '[]'),
      answerDms: card.querySelector('.rule-dms').checked,
      link: card.querySelector('.rule-link').value.trim(),
      replyB: card.querySelector('.rule-reply-b').value,
    })),
    followGate: {
      enabled: $('cfg-follow-enabled').checked,
      askMessage: $('cfg-follow-ask').value,
      notFollowingMessage: $('cfg-follow-nudge').value,
      buttonText: $('cfg-follow-button').value,
    },
    publicReply: {
      enabled: $('cfg-public-enabled').checked,
      messages: $('cfg-public-messages').value.split('\n').map(l => l.trim()).filter(Boolean),
    },
    storyMention: { enabled: $('cfg-story-enabled').checked, reply: $('cfg-story-message').value },
  };
}

$('add-rule').addEventListener('click', () => {
  const card = ruleCard();
  $('rules-list').append(card);
  showEmptyRules();
  card.querySelector('.rule-name').focus();
  markDirty();
  renderPreview();
});

$('view-automations').addEventListener('input', () => { markDirty(); renderPreview(); });
$('view-automations').addEventListener('change', renderPreview);

$('save-btn').addEventListener('click', async () => {
  const btn = $('save-btn');
  btn.disabled = true;
  setStatus('Saving…');
  try {
    const res = await api('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(collectAutomations()),
    });
    const data = await res.json();
    if (!res.ok) setStatus(data.errors.join(' · '), 'err');
    else setStatus('Saved. Live on the next comment.', 'ok');
  } catch {
    setStatus('Could not reach the server', 'err');
  } finally {
    btn.disabled = false;
  }
});

// --- Live preview of what a commenter sees ---
function previewMessage(template, cfg) {
  const you = loadedConfig.accountUsername ? `@${loadedConfig.accountUsername}` : 'this account';
  let text = String(template || '').replaceAll('{account}', you);
  const useButton = cfg.linkButton.enabled && text.includes('{link}');
  if (useButton) {
    text = text.replaceAll('{link}', '').replace(/[ \t]{2,}/g, ' ').replace(/[\s:]+$/u, '').trim() || 'Here you go 👇';
  } else {
    text = text.replaceAll('{link}', cfg.link || 'https://…');
  }
  return { text, button: useButton ? cfg.linkButton.text || 'Get the link' : null };
}

// The account's profile picture, or its first letter until Instagram has sent the picture.
function fillAvatar(node) {
  const url = loadedConfig.accountAvatar;
  if (node.dataset.src === (url || '')) return;
  node.dataset.src = url || '';
  if (!url) {
    node.replaceChildren((loadedConfig.accountUsername || '').slice(0, 1).toUpperCase());
    return;
  }
  const img = el('img', { src: url, alt: '', referrerPolicy: 'no-referrer' });
  img.addEventListener('error', () => { node.dataset.src = ''; node.replaceChildren((loadedConfig.accountUsername || '').slice(0, 1).toUpperCase()); });
  node.replaceChildren(img);
}

function bubble({ text, button }, side = 'them') {
  if (side === 'me') return el('div', { className: 'bubble bubble-me', textContent: text });
  const b = el('div', { className: 'bubble bubble-them' }, [el('div', { className: 'bubble-text', textContent: text })]);
  if (button) b.append(el('span', { className: 'bubble-btn', textContent: button }));
  // Like Instagram: the sender's picture sits beside their message.
  const pic = el('span', { className: 'ig-avatar ig-avatar-you bubble-avatar', ariaHidden: 'true' });
  fillAvatar(pic);
  return el('div', { className: 'bubble-row' }, [pic, b]);
}

function markStep(input, on) {
  const step = input.closest('.step');
  step.classList.toggle('is-on', on);
  step.classList.toggle('is-off', !on);
}

function renderPreview() {
  if (!$('pv-thread')) return;
  const cfg = collectAutomations();
  const you = loadedConfig.accountUsername || 'you';
  document.querySelectorAll('.pv-you').forEach(n => { n.textContent = you; });
  document.querySelectorAll('.preview .ig-avatar-you').forEach(fillAvatar);

  // The rail fills in for steps that are switched on.
  markStep($('cfg-link'), !!cfg.link);
  $('rules-list').closest('.step').classList.add('is-on');
  $('cfg-all-message').classList.toggle('is-off', !cfg.replyToAll.enabled);
  markStep($('cfg-follow-enabled'), cfg.followGate.enabled);
  markStep($('cfg-public-enabled'), cfg.publicReply.enabled);
  markStep($('cfg-story-enabled'), cfg.storyMention.enabled);
  $('cfg-link').closest('.step').classList.remove('is-off');

  const rule = cfg.rules.find(r => r.keywords.length && r.reply.trim());
  const replyTemplate = rule?.reply || (cfg.replyToAll.enabled ? cfg.replyToAll.message : '');
  $('pv-comment').textContent = rule ? rule.keywords[0] : 'love this!';

  const pub = cfg.publicReply.enabled && cfg.publicReply.messages[0];
  $('pv-public').hidden = !pub || !replyTemplate;
  $('pv-public-text').textContent = pub || '';

  const thread = $('pv-thread');
  const note = $('pv-note');
  if (!replyTemplate) {
    thread.replaceChildren(el('p', { className: 'thread-gap', textContent: 'No DM. Add a keyword rule or turn on "Everyone else".' }));
    note.textContent = '';
    return;
  }

  const link = previewMessage(replyTemplate, cfg);
  const follow = cfg.followGate;
  if (follow.enabled) {
    const btn = follow.buttonText || 'I followed ✅';
    thread.replaceChildren(
      bubble({ text: previewMessage(follow.askMessage, cfg).text, button: btn }),
      bubble({ text: btn }, 'me'),
      el('p', { className: 'thread-gap', textContent: 'If they follow you' }),
      bubble(link),
      el('p', { className: 'thread-gap', textContent: 'If they don\'t yet' }),
      bubble({ text: previewMessage(follow.notFollowingMessage, cfg).text, button: btn }),
    );
  } else {
    thread.replaceChildren(bubble(link));
  }

  note.textContent = follow.enabled && !loadedConfig.buttonTaps
    ? 'Button taps aren\'t turned on in Meta yet, so the follow button shows just under the message instead of inside it.'
    : '';
}

// --- Init ---
// UGC Ledger can open one account's setup: /dashboard/?account=<id>&view=automations
const asked = new URLSearchParams(location.search);
if (location.search) history.replaceState(null, '', location.pathname);
loadAccounts(asked.get('account') || undefined).then(accounts => showView(!accounts.length ? 'add-account' : asked.get('view') === 'automations' ? 'automations' : 'overview'));

// Redraw charts when the system switches light/dark, and refresh the overview every 30 seconds.
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (lastStats) { renderActivityChart(lastStats.dailyActivity); renderHoursChart(lastStats.hourlyActivity); } });
setInterval(() => { if (currentView === 'overview') loadDashboard(); }, 30_000);
