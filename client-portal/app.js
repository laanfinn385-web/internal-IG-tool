// Client-facing portal — a separate static deployment from internal-ig-tool.
// No login: the secret token in the URL (/p/<slug>-<token>) is the only
// credential, resolved entirely server-side by the main app's token-scoped
// /api/client-portal/:token/* routes (see server.js). Ported from
// "Outreach Tool redesign prototype/Client Portal.dc.html" — same copy,
// layout and colors, read-only (no editing controls, unlike the admin side).

// The main app's own production domain — this is where every
// /api/client-portal/:token/* call actually goes. One-line change if that
// domain ever changes, same pattern as CLIENT_PORTAL_BASE_URL on the admin
// side (public/client-portal-admin.js).
const API_BASE = 'https://internal-ig-tool.vercel.app';

// crypto.randomBytes(24).toString('base64url') is always exactly 32 chars
// (24 bytes -> 32 base64 chars, no padding) — pulling a fixed-length
// suffix off the end of the path segment avoids any ambiguity from the
// human-readable slug prefix (which may itself contain dashes) or from
// base64url's own '-'/'_' characters.
const TOKEN_LENGTH = 32;

function getPortalToken() {
  const segments = window.location.pathname.split('/').filter(Boolean);
  const last = segments[segments.length - 1] || '';
  return last.length >= TOKEN_LENGTH ? last.slice(-TOKEN_LENGTH) : '';
}

function $(sel) { return document.querySelector(sel); }
function $all(sel) { return Array.from(document.querySelectorAll(sel)); }
function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function fetchJson(path, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${API_BASE}${path}`, { signal: controller.signal });
    let data = null;
    try { data = await res.json(); } catch (_) { /* empty or non-JSON body */ }
    if (!res.ok) throw new Error((data && data.error) || `Server error (${res.status})`);
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Request timed out.');
    if (e instanceof TypeError) throw new Error('Network error.');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

const state = {
  token: getPortalToken(),
  page: 'home',
  homePeriod: 'week',
  outreachPeriod: 'week',
  peopleFilter: 'all',
  peopleQuery: '',
  peopleShown: 24,
  profile: null,
  milestones: [],
  outreach: null,
  scripts: [],
  // Checked-but-not-yet-started queue selection on the Scripting hub, and
  // the active brain-dump wizard session (null when not writing) — see
  // startSession() below.
  scriptingPick: [],
  session: null,
  soundOff: false,
  // Set from profile.clientPortalLanguage once it loads (see init()); t()
  // and dateLocale() (i18n.js) both read this directly.
  lang: 'en'
};

const CP_HEALTH = [
  { label: 'All systems running', bg: 'var(--purple)', icon: 'M20 6 9 17l-5-5' },
  { label: 'Needs your input', bg: '#9A3A0A', icon: 'M12 8v5M12 16.5v.01' },
  { label: 'Paused', bg: 'var(--muted)', icon: 'M10 6v12M14 6v12' }
];
const CP_PERIOD_DELTA_LABEL = { week: 'vs last week', month: 'vs last month', all: 'since the start' };
const CP_PERSON_STATUS_COLOR = { sent: { bg: 'var(--bg)', fg: 'var(--muted)' }, convo: { bg: '#E6DCEF', fg: 'var(--purple)' }, call: { bg: 'var(--purple)', fg: '#fff' } };
const CP_PERSON_STATUS_LABEL = { sent: 'Messaged', convo: 'In conversation', call: 'Call booked' };
const CP_PERSON_TONES = ['#E8E2DA', '#E9DACB', '#EFDDD0', '#DED6CD', '#E6DCD2', '#F0E3D6'];

init();

async function init() {
  if (!state.token) return showNotFound();
  try {
    const [homeData, outreachData, scriptsData] = await Promise.all([
      fetchJson(`/api/client-portal/${state.token}/home`),
      fetchJson(`/api/client-portal/${state.token}/outreach`),
      fetchJson(`/api/client-portal/${state.token}/scripts`)
    ]);
    state.profile = homeData.profile;
    state.milestones = homeData.milestones;
    state.outreach = outreachData;
    state.scripts = scriptsData.scripts;
  } catch (e) {
    return showNotFound();
  }
  state.lang = state.profile.clientPortalLanguage === 'nl' ? 'nl' : 'en';
  document.documentElement.lang = state.lang;
  document.title = t('Client Portal');
  applyStaticI18n();
  $('#cp-app').classList.remove('hidden');
  setupSidebar();
  setupNav();
  setupHomeControls();
  setupOutreachControls();
  setupOutreachVideoCard();
  setupScriptingControls();
  setupSessionControls();
  renderAll();
}

// Finn's own walkthrough recordings — one per client-portal language (each
// has a voiceover in that language), so a portal only ever shows the
// version its client can actually follow. Set up once here (not in
// renderOutreach, which re-runs on every period-tab click) so clicking
// play isn't undone by the next re-render.
const CP_OUTREACH_WALKTHROUGH_VIDEO_ID_NL = 'S4l6YMosYNo';
const CP_OUTREACH_WALKTHROUGH_VIDEO_ID_EN = 'EHGyrg0g84E';

function setupOutreachVideoCard() {
  const card = $('#cp-outreach-video-card');
  const videoId = state.lang === 'nl' ? CP_OUTREACH_WALKTHROUGH_VIDEO_ID_NL : CP_OUTREACH_WALKTHROUGH_VIDEO_ID_EN;
  card.style.backgroundImage = `url(https://img.youtube.com/vi/${videoId}/hqdefault.jpg)`;
  card.style.backgroundSize = 'cover';
  card.style.backgroundPosition = 'center';
  card.style.cursor = 'pointer';
  $('#cp-outreach-video-sub').textContent = state.lang === 'nl' ? 'Bekijk de uitlegvideo' : 'Watch the walkthrough video';
  card.addEventListener('click', () => {
    card.style.backgroundImage = '';
    card.style.cursor = 'default';
    card.style.overflow = 'hidden';
    card.innerHTML = `<iframe width="100%" height="100%" style="border:0;" src="https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&rel=0" title="${escapeHtml(t('How your outreach works'))}" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>`;
  }, { once: true });
}

// Sends a mutating request (POST/PATCH) to a token-scoped client-portal
// route. Mirrors fetchJson's error handling but isn't a GET, so it isn't
// built around that function's own signature.
async function sendJson(method, path, body) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  let data = null;
  try { data = await res.json(); } catch (_) { /* empty or non-JSON body */ }
  if (!res.ok) throw new Error((data && data.error) || `Server error (${res.status})`);
  return data;
}

function showNotFound() {
  $('#cp-not-found').classList.remove('hidden');
}

function setupSidebar() {
  const p = state.profile;
  const firstName = p.clientFirstName || p.name;
  const initial = (firstName[0] || '?').toUpperCase();
  if (p.pictureUrl) {
    const imgHtml = `<img src="${escapeHtml(p.pictureUrl)}" alt="">`;
    $('#cp-sidebar-initial').innerHTML = imgHtml;
    $('#cp-mobile-avatar').innerHTML = imgHtml;
  } else {
    $('#cp-sidebar-initial').textContent = initial;
    $('#cp-mobile-avatar').textContent = initial;
  }
  $('#cp-sidebar-name').textContent = firstName + (p.clientLastName ? ` ${p.clientLastName}` : '');

  // Outreach-only clients (no scripting plan) don't get a Scripts tab at
  // all — defaults to shown (clientScriptsEnabled undefined counts as on)
  // so this never silently hides it for an existing client workspace.
  $all('.cp-nav-btn[data-page="scripting"]').forEach(b => b.classList.toggle('hidden', p.clientScriptsEnabled === false));

  if (p.clientRellaUrl) {
    $('#cp-nav-rella').href = p.clientRellaUrl;
    $('#cp-nav-rella').classList.remove('hidden');
    $('#cp-nav-rella-mobile').href = p.clientRellaUrl;
    $('#cp-nav-rella-mobile').classList.remove('hidden');
  }
  if (p.clientLandingUrl) {
    const url = /^https?:\/\//i.test(p.clientLandingUrl) ? p.clientLandingUrl : `https://${p.clientLandingUrl}`;
    $('#cp-nav-landing').href = url;
    $('#cp-nav-landing').classList.remove('hidden');
    $('#cp-nav-landing-mobile').href = url;
    $('#cp-nav-landing-mobile').classList.remove('hidden');
  }

  let collapsed = false;
  try { collapsed = localStorage.getItem('cp.sidebarCollapsed') === '1'; } catch (e) {}
  applySidebarCollapsed(collapsed);
  $('#cp-sidebar-toggle').addEventListener('click', () => {
    applySidebarCollapsed(!$('#cp-sidebar').classList.contains('collapsed'));
  });
}

function applySidebarCollapsed(collapsed) {
  $('#cp-sidebar').classList.toggle('collapsed', collapsed);
  $('#cp-sidebar-chev').innerHTML = collapsed
    ? '<path d="m9 18 6-6-6-6"></path>'
    : '<path d="m15 18-6-6 6-6"></path>';
  try { localStorage.setItem('cp.sidebarCollapsed', collapsed ? '1' : '0'); } catch (e) {}
}

function setupNav() {
  // Delegated on body (not scoped to #cp-nav) so the same handler drives
  // both the desktop sidebar nav and the mobile bottom tab bar — they
  // share the .cp-nav-btn[data-page] markup contract.
  document.body.addEventListener('click', (e) => {
    const btn = e.target.closest('.cp-nav-btn[data-page]');
    if (!btn) return;
    goTo(btn.dataset.page);
  });
  $('#cp-see-outreach-btn').addEventListener('click', () => goTo('outreach'));
}

function goTo(page) {
  // Mirrors the hidden nav tab — belt-and-suspenders in case state.page
  // ever gets set to 'scripting'/'session' some other way (e.g. a stale
  // saved page) for a client whose scripting plan is off.
  if ((page === 'scripting' || page === 'session') && state.profile.clientScriptsEnabled === false) {
    page = 'home';
  }
  state.page = page;
  renderAll();
}

function renderAll() {
  // The session wizard is reached only from inside Scripting, so its own
  // nav tab stays highlighted while a session is open — there's no
  // separate "Session" nav item for it to steal the active state from.
  const navPage = state.page === 'session' ? 'scripting' : state.page;
  $all('.cp-nav-btn[data-page]').forEach(b => b.classList.toggle('active', b.dataset.page === navPage));
  $('#cp-view-home').classList.toggle('hidden', state.page !== 'home');
  $('#cp-view-outreach').classList.toggle('hidden', state.page !== 'outreach');
  $('#cp-view-scripting').classList.toggle('hidden', state.page !== 'scripting');
  $('#cp-view-session').classList.toggle('hidden', state.page !== 'session');
  if (state.page === 'home') renderHome();
  else if (state.page === 'outreach') renderOutreach();
  else if (state.page === 'scripting') renderScripting();
  else if (state.page === 'session') renderSession();
}

// ---------- HOME ----------

function setupHomeControls() {
  $('#cp-home-period-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.range-tab');
    if (!btn) return;
    state.homePeriod = btn.dataset.period;
    $all('#cp-home-period-tabs .range-tab').forEach(b => b.classList.toggle('active', b === btn));
    renderMiniStats();
  });
}

function renderHome() {
  const p = state.profile;
  const h = new Date().getHours();
  const greet = h < 5 ? t('Good evening') : h < 12 ? t('Good morning') : h < 18 ? t('Good afternoon') : t('Good evening');
  const firstName = p.clientFirstName || p.name;
  $('#cp-home-date').textContent = new Date().toLocaleDateString(dateLocale(), { weekday: 'long', day: 'numeric', month: 'long' });
  $('#cp-greeting').textContent = `${greet}, ${firstName}.`;
  $('#cp-status-line').textContent = p.clientStatusLine || t("Everything is on track. Here's what we've been working on.");

  const health = CP_HEALTH[p.clientHealth || 0];
  $('#cp-health-dot').style.background = health.bg;
  $('#cp-health-dot').innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${health.icon}"></path></svg>`;
  $('#cp-health-label').textContent = t(health.label);

  const done = state.milestones.filter(m => m.status === 'done').length;
  $('#cp-milestones-title').textContent = state.lang === 'nl'
    ? `${done} van ${state.milestones.length} klaar deze maand`
    : `${done} of ${state.milestones.length} done this month`;
  $('#cp-milestones-month').textContent = new Date().toLocaleDateString(dateLocale(), { month: 'long' });
  $('#cp-ms-bar').innerHTML = state.milestones.map(m =>
    `<span style="background:${m.status === 'done' ? 'var(--purple)' : m.status === 'active' ? '#B9A3CC' : 'var(--border)'};"></span>`
  ).join('');
  $('#cp-milestones-list').innerHTML = state.milestones.map((m, i) => renderMilestoneRow(m, i)).join('');

  $all('#cp-home-period-tabs .range-tab').forEach(b => b.classList.toggle('active', b.dataset.period === state.homePeriod));
  renderMiniStats();

  const rellaCard = $('#cp-home-rella-card');
  if (p.clientRellaUrl) { rellaCard.href = p.clientRellaUrl; rellaCard.classList.remove('hidden'); }
  else rellaCard.classList.add('hidden');
  $('#cp-home-rella-note').textContent = '';

  const landingCard = $('#cp-home-landing-card');
  if (p.clientLandingUrl) {
    const url = /^https?:\/\//i.test(p.clientLandingUrl) ? p.clientLandingUrl : `https://${p.clientLandingUrl}`;
    landingCard.href = url;
    landingCard.classList.remove('hidden');
    $('#cp-home-landing-url').textContent = p.clientLandingUrl;
  } else {
    landingCard.classList.add('hidden');
  }
}

function renderMilestoneRow(m, i) {
  const isLast = i === state.milestones.length - 1;
  const dotBg = m.status === 'done' ? 'var(--purple)' : '#fff';
  const dotBorder = m.status === 'next' ? 'var(--border)' : 'var(--purple)';
  const lineC = m.status === 'done' ? 'var(--purple)' : 'var(--border)';
  const fg = m.status === 'next' ? 'var(--muted)' : 'var(--text)';
  const tagBg = m.status === 'active' ? 'var(--purple)' : 'var(--bg)';
  const tagFg = m.status === 'active' ? '#fff' : 'var(--muted)';
  const icon = m.status === 'done'
    ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"></path></svg>'
    : (m.status === 'active' ? '<span style="width:8px;height:8px;border-radius:50%;background:var(--purple);"></span>' : '');
  return `
    <div class="cp-milestone-row">
      <div class="cp-ms-dot-col">
        <span class="cp-ms-dot" style="background:${dotBg};border:1.5px solid ${dotBorder};">${icon}</span>
        ${!isLast ? `<span class="cp-ms-line" style="background:${lineC};"></span>` : ''}
      </div>
      <div class="cp-ms-body">
        <div class="cp-ms-text">
          <span class="title" style="color:${fg};">${escapeHtml(m.title)}</span>
          <span class="sub">${escapeHtml(m.sub)}</span>
        </div>
        <span class="cp-ms-tag" style="background:${tagBg};color:${tagFg};">${escapeHtml(m.tag)}</span>
      </div>
    </div>`;
}

function renderMiniStats() {
  if (!state.outreach) { $('#cp-mini-stats').innerHTML = ''; return; }
  const periodData = state.outreach.periods[state.homePeriod];
  const f = periodData.funnel;
  const d = t(CP_PERIOD_DELTA_LABEL[state.homePeriod]);
  const pctReplied = (pct) => state.lang === 'nl' ? `${pct}% reageerde` : `${pct}% replied`;
  const pctBookedConvo = (pct) => state.lang === 'nl' ? `${pct}% van de gesprekken boekte een call` : `${pct}% of conversations booked a call`;
  const rows = [
    { label: t('Reach-outs'), desc: t('People we messaged for you'), value: f.totalSends.toLocaleString(dateLocale()), showRate: false, bg: '#fff', fg: 'var(--text)' },
    { label: t('Conversations'), desc: t('People who replied and are talking'), value: `${f.replies}`, showRate: true, rate: f.replyRate != null ? pctReplied(f.replyRate) : '—', bg: '#fff', fg: 'var(--text)' },
    { label: t('Intakes booked'), desc: t('Calls on your calendar'), value: `${f.appointmentsSet}`, showRate: true, rate: f.asr != null ? pctBookedConvo(f.asr) : '—', bg: 'var(--text)', fg: '#fff' }
  ];
  $('#cp-mini-stats').innerHTML = rows.map(r => `
    <div>
      ${r.showRate ? `<div class="cp-mini-stat-rate"><span class="sep"></span><span style="font-size:0.82rem;color:var(--muted);">${escapeHtml(r.rate)}</span></div>` : ''}
      <div class="cp-mini-stat-row" style="background:${r.bg};color:${r.fg};">
        <div class="cp-mini-stat-main">
          <span class="label">${escapeHtml(r.label)}</span>
          <span class="desc" style="color:${r.bg === 'var(--text)' ? '#BDB6AE' : 'var(--muted)'};">${escapeHtml(r.desc)}</span>
        </div>
        <div class="cp-mini-stat-num">
          <span class="value">${escapeHtml(r.value)}</span>
          <span class="delta" style="color:${r.bg === 'var(--text)' ? '#BDB6AE' : 'var(--muted)'};">${escapeHtml(d)}</span>
        </div>
      </div>
    </div>`).join('');
}

// ---------- OUTREACH ----------

function setupOutreachControls() {
  $('#cp-outreach-period-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.range-tab');
    if (!btn) return;
    state.outreachPeriod = btn.dataset.period;
    $all('#cp-outreach-period-tabs .range-tab').forEach(b => b.classList.toggle('active', b === btn));
    state.peopleShown = 24;
    renderOutreach();
  });
  $('#cp-people-search').addEventListener('input', (e) => {
    state.peopleQuery = e.target.value;
    state.peopleShown = 24;
    renderOutreachPeople();
  });
  $('#cp-people-filter-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.range-tab');
    if (!btn) return;
    state.peopleFilter = btn.dataset.filter;
    $all('#cp-people-filter-tabs .range-tab').forEach(b => b.classList.toggle('active', b === btn));
    state.peopleShown = 24;
    renderOutreachPeople();
  });
  $('#cp-people-more-btn').addEventListener('click', () => {
    state.peopleShown += 24;
    renderOutreachPeople();
  });
}

function renderOutreach() {
  if (!state.outreach) return;
  $all('#cp-outreach-period-tabs .range-tab').forEach(b => b.classList.toggle('active', b.dataset.period === state.outreachPeriod));
  const o = state.outreach;
  const periodData = o.periods[state.outreachPeriod];
  const f = periodData.funnel;
  const locale = dateLocale();
  const plabelMap = { week: 'This week', month: 'This month', all: 'Since the start' };
  const plabelLowerMap = { week: 'this week', month: 'this month', all: 'since the start' };
  const plabel = t(plabelMap[state.outreachPeriod]);
  $('#cp-outreach-period-label').textContent = plabel;
  const pctReachouts = (pct) => state.lang === 'nl' ? `${pct}% van de benaderingen` : `${pct}% of reach-outs`;
  const pctReplied = (pct) => state.lang === 'nl' ? `${pct}% reageerde` : `${pct}% replied`;

  $('#cp-outreach-core').innerHTML = [
    { label: t('Calls booked'), value: f.appointmentsSet, note: f.asr != null ? pctReachouts(f.asr) : '—', bg: 'var(--purple)', fg: '#fff', sub: '#E6DCEF' },
    { label: t('Conversations'), value: f.replies, note: f.replyRate != null ? pctReplied(f.replyRate) : '—', bg: '#fff', fg: 'var(--text)', sub: 'var(--muted)' },
    { label: t('People reached out to'), value: f.totalSends, note: t(plabelLowerMap[state.outreachPeriod]), bg: '#fff', fg: 'var(--text)', sub: 'var(--muted)' }
  ].map(k => `
    <div class="cp-outreach-core-tile" style="background:${k.bg};color:${k.fg};">
      <span class="label">${escapeHtml(k.label)}</span>
      <div style="display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;">
        <span class="value">${k.value}</span>
        <span class="note" style="color:${k.sub};">${escapeHtml(String(k.note))}</span>
      </div>
    </div>`).join('');

  $('#cp-funnel-title').textContent = f.prr != null
    ? (state.lang === 'nl' ? `${f.prr}% van de mensen die we benaderen boekt een call` : `${f.prr}% of people we message book a call`)
    : t("We’ll see conversion rates once sends start.");
  const funnelSteps = [
    { label: t('Reached out'), value: f.totalSends, desc: t('People we sent a first message to'), w: '100%', bar: 'var(--text)', showRate: false },
    { label: t('Started a conversation'), value: f.replies, desc: t('Replied and are talking with us'), w: `${f.totalSends > 0 ? (f.replies / f.totalSends * 100) : 0}%`, bar: '#8A5BB0', showRate: true, rate: f.replyRate, rateLabel: t('replied') },
    { label: t('Booked a call'), value: f.appointmentsSet, desc: t('Calls on your calendar'), w: `${Math.max(2, f.totalSends > 0 ? (f.appointmentsSet / f.totalSends * 100) : 0)}%`, bar: 'var(--purple)', showRate: true, rate: f.asr, rateLabel: t('booked') }
  ];
  $('#cp-funnel').innerHTML = funnelSteps.map(s => `
    <div class="cp-funnel-item">
      ${s.showRate ? `<div class="cp-funnel-rate"><span class="pct">${s.rate != null ? s.rate + '%' : '—'}</span><span class="lbl">${escapeHtml(s.rateLabel)}</span><span class="arrow">→</span></div>` : ''}
      <div class="cp-funnel-box">
        <span class="label">${escapeHtml(s.label)}</span>
        <span class="value">${s.value.toLocaleString(locale)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:${s.w};background:${s.bar};"></div></div>
        <span class="desc">${escapeHtml(s.desc)}</span>
      </div>
    </div>`).join('');

  $('#cp-people-title').textContent = state.lang === 'nl'
    ? `${o.people.length.toLocaleString(locale)} meest recent`
    : `${o.people.length.toLocaleString(locale)} most recent`;
  renderOutreachPeople();

  $('#cp-total-leads-value').textContent = (o.totalLeadsTarget || 0).toLocaleString(locale);
  const reachedPct = o.totalLeadsTarget > 0 ? Math.min(100, Math.max(8, o.reached / o.totalLeadsTarget * 100)) : 100;
  $('#cp-progress-fill').style.width = `${reachedPct}%`;
  $('#cp-progress-fill').textContent = state.lang === 'nl' ? `${o.reached.toLocaleString(locale)} benaderd` : `${o.reached.toLocaleString(locale)} reached`;
  $('#cp-progress-rest').textContent = state.lang === 'nl' ? `Nog ${o.left.toLocaleString(locale)} te gaan` : `${o.left.toLocaleString(locale)} to go`;
  $('#cp-pace-note').textContent = o.perWeek > 0
    ? (state.lang === 'nl'
        ? `Met zo’n ${o.perWeek} per week bereiken we iedereen in ongeveer ${o.weeksRemaining} weken.`
        : `At around ${o.perWeek} a week, we'll reach everyone in about ${o.weeksRemaining} weeks.`)
    : t('Not enough sends yet to estimate a pace.');
  $('#cp-proj-title').textContent = state.lang === 'nl'
    ? `Met je huidige conversie zouden de ${o.left.toLocaleString(locale)} leads die nog komen zo’n ${o.expectedCalls.toLocaleString(locale)} calls moeten opleveren.`
    : `With your current conversion rates, the ${o.left.toLocaleString(locale)} leads still to come should bring in around ${o.expectedCalls.toLocaleString(locale)} calls.`;
  $('#cp-proj-row').innerHTML = [
    { v: o.left.toLocaleString(locale), l: t('Leads still to come'), bg: '#141413', fg: '#fff', sub: '#BDB6AE', arrow: false },
    { v: `≈ ${o.expectedConversations.toLocaleString(locale)}`, l: t('Expected conversations'), bg: '#141413', fg: '#fff', sub: '#BDB6AE', arrow: true, rate: periodData.total > 0 ? Math.round(f.replies / Math.max(1, f.totalSends) * 1000) / 10 + '%' : '—' },
    { v: `≈ ${o.expectedCalls.toLocaleString(locale)}`, l: t('Expected calls'), bg: 'var(--bg)', fg: 'var(--text)', sub: 'var(--muted)', arrow: true, rate: f.asr != null ? f.asr + '%' : '—' }
  ].map(p => `
    <div class="cp-proj-item">
      ${p.arrow ? `<div class="cp-proj-arrow"><span>${escapeHtml(p.rate)}</span><span class="big">→</span></div>` : ''}
      <div class="cp-proj-tile" style="background:${p.bg};color:${p.fg};">
        <span class="value">${escapeHtml(p.v)}</span>
        <span class="label" style="color:${p.sub};">${escapeHtml(p.l)}</span>
      </div>
    </div>`).join('');
}

function renderOutreachPeople() {
  const o = state.outreach;
  if (!o) return;
  const q = state.peopleQuery.trim().toLowerCase().replace('@', '');
  const filtered = o.people.filter(p => (state.peopleFilter === 'all' || p.status === state.peopleFilter) && (!q || p.handle.toLowerCase().includes(q)));
  const shown = filtered.slice(0, state.peopleShown);
  $('#cp-people-grid').innerHTML = shown.map((p, i) => {
    const c = CP_PERSON_STATUS_COLOR[p.status];
    return `
    <div class="cp-person">
      <span class="cp-person-avatar" style="background:${CP_PERSON_TONES[i % CP_PERSON_TONES.length]};">${escapeHtml((p.handle[1] || p.handle[0] || '?').toUpperCase())}</span>
      <div class="cp-person-info">
        <span class="handle">${escapeHtml(p.handle)}</span>
        <span class="date">${p.date ? new Date(p.date).toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short' }) : ''}</span>
      </div>
      <span class="cp-person-status" style="background:${c.bg};color:${c.fg};">${escapeHtml(t(CP_PERSON_STATUS_LABEL[p.status]))}</span>
    </div>`;
  }).join('');
  $('#cp-people-empty').classList.toggle('hidden', filtered.length > 0);
  const more = filtered.length - shown.length;
  $('#cp-people-more-btn').classList.toggle('hidden', more <= 0);
  $('#cp-people-more-btn').textContent = state.lang === 'nl' ? `Meer tonen (nog ${more})` : `Show more (${more} left)`;
}

// ---------- SCRIPTING (hub + brain-dump session) ----------
// Backed by GET/PATCH /api/client-portal/:token/scripts and
// /scripts/:id/finish (server.js) — the client only ever sees/queues
// against status='queued' rows; everything past 'written' (review,
// approved, filmed, posted) is an admin-side pipeline detail the client
// doesn't need to track here, so the "Done" list below just shows
// done/not-done, matching what the client actually did. The session
// itself is deliberately just the brain dump now — Finn writes the real
// script himself afterward from that text (see the admin script viewer,
// public/client-portal-admin.js).

const SESSION_COPY = { title: 'Get it all out.', instr: 'Write everything that comes to mind when you read your topic. Don’t edit — just dump. You have three minutes.' };

function scriptsQueued() { return state.scripts.filter(s => s.status === 'queued'); }
function scriptsDone() { return state.scripts.filter(s => s.status !== 'queued'); }

function fmtClock(sec) {
  sec = Math.max(0, Math.round(sec));
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
}

// ---------- Scripting hub ----------

function setupScriptingControls() {
  $('#cp-view-scripting').addEventListener('click', (e) => {
    const startOne = e.target.closest('[data-action="start-one"]');
    if (startOne) { startSession([startOne.dataset.id]); return; }
    const toggle = e.target.closest('[data-action="toggle-pick"]');
    if (toggle) {
      const id = toggle.dataset.id;
      const idx = state.scriptingPick.indexOf(id);
      if (idx === -1) state.scriptingPick.push(id); else state.scriptingPick.splice(idx, 1);
      renderScripting();
    }
  });
  $('#cp-scripting-start-btn').addEventListener('click', () => {
    const queued = scriptsQueued();
    const pick = state.scriptingPick.filter(id => queued.some(x => x.id === id));
    if (pick.length) startSession(pick);
    else if (queued.length) startSession([queued[0].id]);
  });
  $('#cp-scripting-select-all-btn').addEventListener('click', () => {
    const queued = scriptsQueued();
    const pick = state.scriptingPick.filter(id => queued.some(x => x.id === id));
    state.scriptingPick = pick.length === queued.length ? [] : queued.map(x => x.id);
    renderScripting();
  });
}

function renderScripting() {
  const queued = scriptsQueued();
  const done = scriptsDone();
  const all = state.scripts;
  const pick = state.scriptingPick.filter(id => queued.some(x => x.id === id));
  const left = queued.length;
  const nSel = pick.length;
  const locale = dateLocale();

  $('#cp-scripting-eyebrow').textContent = left
    ? (state.lang === 'nl' ? `${left} te gaan` : `${left} to go`)
    : t('All done');
  $('#cp-scripting-title').textContent = left
    ? (state.lang === 'nl'
        ? (left === 1 ? 'Nog één script te schrijven' : `${left} scripts nog te schrijven`)
        : (left === 1 ? 'One script left to write' : `${left} scripts left to write`))
    : (state.lang === 'nl' ? 'Elk script is geschreven' : 'Every script is written');

  $('#cp-scripting-seg-bar').innerHTML = all.map(s =>
    `<span style="background:${s.status !== 'queued' ? '#B9A3CC' : (pick.includes(s.id) ? '#F3F0EE' : '#3A3938')};"></span>`
  ).join('');
  $('#cp-scripting-progress-text').textContent = state.lang === 'nl'
    ? `${done.length} van ${all.length} gescript`
    : `${done.length} of ${all.length} scripted`;

  $('#cp-scripting-start-wrap').classList.toggle('hidden', left === 0);
  if (left > 0) {
    $('#cp-scripting-start-label').textContent = nSel > 1
      ? (state.lang === 'nl' ? `Deze ${nSel} scripten` : `Script these ${nSel}`)
      : nSel === 1
        ? (state.lang === 'nl' ? 'Dit script schrijven' : 'Script this one')
        : (state.lang === 'nl' ? 'Volgend script starten' : 'Start next script');
    $('#cp-scripting-start-note').textContent = nSel > 1
      ? (state.lang === 'nl' ? 'Achter elkaar, in volgorde van de lijst.' : 'Back to back, in list order.')
      : nSel === 1
        ? ''
        : t('Want to do several in one go? Tick them below.');
  }

  const selAllBtn = $('#cp-scripting-select-all-btn');
  selAllBtn.classList.toggle('hidden', left === 0);
  selAllBtn.textContent = (nSel === left && left > 0) ? t('Clear selection') : t('Select all');

  $('#cp-scripting-queue-list').innerHTML = queued.length ? queued.map((s, i) => {
    const selected = pick.includes(s.id);
    return `
    <div class="cp-scripting-row" data-action="toggle-pick" data-id="${s.id}">
      <span class="cp-scripting-ring ${selected ? 'selected' : ''}">${selected ? CHECK_SVG : ''}</span>
      <span class="cp-scripting-num">${String(i + 1).padStart(2, '0')}</span>
      <div class="cp-scripting-row-text">
        <span class="title">${escapeHtml(s.topic)}</span>
        <span class="sub">${s.hook ? `Hook: “${escapeHtml(s.hook)}”` : ''}</span>
      </div>
      <button type="button" class="cp-btn-outline" data-action="start-one" data-id="${s.id}">Script →</button>
    </div>`;
  }).join('') : `<p class="cp-scripting-empty">${escapeHtml(t('Every script’s written. New topics show up here as soon as we add them.'))}</p>`;

  const rellaBanner = $('#cp-scripting-rella-banner');
  if (state.profile.clientRellaUrl) { rellaBanner.href = state.profile.clientRellaUrl; rellaBanner.classList.remove('hidden'); }
  else rellaBanner.classList.add('hidden');

  const doneCard = $('#cp-scripting-done-card');
  if (done.length > 0) {
    doneCard.classList.remove('hidden');
    $('#cp-scripting-done-list').innerHTML = done.slice().reverse().map(s => `
      <div class="cp-scripting-done-row">
        <span class="cp-scripting-done-check">${CHECK_SVG}</span>
        <div class="cp-scripting-row-text">
          <span class="title done">${escapeHtml(s.topic)}</span>
          <span class="sub">${s.hook ? `“${escapeHtml(s.hook)}”` : ''}</span>
        </div>
        <span class="cp-hint">${s.scriptedAt ? new Date(s.scriptedAt).toLocaleDateString(locale, { day: 'numeric', month: 'short' }) : ''}</span>
      </div>`).join('');
  } else {
    doneCard.classList.add('hidden');
  }
}

const CHECK_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"></path></svg>';

// ---------- Session wizard ----------

function startSession(ids) {
  const items = ids.map(id => state.scripts.find(s => s.id === id)).filter(Boolean);
  if (!items.length) return;
  state.scriptingPick = [];
  state.session = {
    ids: items.map(x => x.id),
    topics: items.map(x => x.topic),
    hooks: items.map(x => x.hook),
    notesList: items.map(x => x.notes),
    idx: 0,
    phase: 'dump',
    cur: curFor(items[0])
  };
  goTo('session');
}

function curFor(item) {
  return {
    dump: item.scriptText || '', dumpStart: null, dumpRang: false,
    t0: Date.now(), t1: null
  };
}

function canFinish(ses) {
  return !!ses.cur.dump.trim();
}

function finishClicked() {
  if (!canFinish(state.session)) return;
  finishCurrentScript();
}

// Surgical update of the footer's Finish button, called from the dump
// textarea's input handler — that deliberately skips a full
// renderSessionStepBody() to avoid stealing focus mid-keystroke (see
// below), so without this the button's enabled look never changed as you
// typed.
function updateNextButtonLiveState() {
  const ses = state.session;
  if (!ses) return;
  const btn = document.getElementById('cp-session-next-btn');
  if (!btn) return;
  const canNext = canFinish(ses);
  const bg = canNext ? 'var(--purple)' : 'var(--border)';
  btn.style.background = bg;
  btn.style.borderColor = bg;
  btn.style.cursor = canNext ? 'pointer' : 'not-allowed';
}

function setupSessionControls() {
  $('#cp-session-sound-btn').addEventListener('click', () => { state.soundOff = !state.soundOff; renderSession(); });
  $('#cp-session-quit-btn').addEventListener('click', () => { state.session = null; goTo('scripting'); });

  $('#cp-view-session').addEventListener('click', (e) => {
    if (e.target.closest('[data-action="dump-timer-toggle"]')) {
      const c = state.session.cur;
      c.dumpStart = Date.now(); c.dumpRang = false;
      renderSessionStepBody();
      return;
    }
    if (e.target.closest('[data-action="step-next"]')) { finishClicked(); return; }
    if (e.target.closest('[data-action="finish-script"]')) { finishScriptAndAdvance(); return; }
  });

  $('#cp-view-session').addEventListener('input', (e) => {
    const el = e.target;
    if (el.id === 'cp-session-dump-textarea') {
      const c = state.session.cur;
      c.dump = el.value;
      if (!c.dumpStart && el.value) {
        c.dumpStart = Date.now(); c.dumpRang = false;
        const wrap = document.getElementById('cp-session-timer-btns');
        if (wrap) wrap.innerHTML = dumpTimerButtonHtml(c);
      }
      scheduleDraftSave();
      updateNextButtonLiveState();
    }
  });
}

function renderSession() {
  const ses = state.session;
  if (!ses) return;
  const N = ses.ids.length;
  $('#cp-session-chip').textContent = N > 1
    ? (state.lang === 'nl' ? `Script ${ses.idx + 1} van ${N}` : `Script ${ses.idx + 1} of ${N}`)
    : (state.lang === 'nl' ? 'Los script' : 'Single script');
  $('#cp-session-chip-topic').textContent = ses.topics[ses.idx] || '';
  $('#cp-session-sound-btn').textContent = state.soundOff ? t('Sound off') : t('Sound on');

  const rellaBanner = $('#cp-session-rella-banner');
  if (state.profile.clientRellaUrl) { rellaBanner.href = state.profile.clientRellaUrl; rellaBanner.classList.remove('hidden'); }
  else rellaBanner.classList.add('hidden');

  if (ses.phase === 'done') renderDoneScreen();
  else renderSessionStepBody();
}

function stepHeaderHtml() {
  return `
    <header style="display:flex;flex-direction:column;gap:14px;">
      <div class="cp-eyebrow"><span class="cp-dot"></span><span>${escapeHtml(t('Brain dump'))}</span></div>
      <h1 class="cp-h1" style="font-size:2.125rem;">${escapeHtml(t(SESSION_COPY.title))}</h1>
      <p class="cp-lead">${escapeHtml(t(SESSION_COPY.instr))}</p>
    </header>`;
}

function stepFooterHtml(canNext) {
  const bg = canNext ? 'var(--purple)' : 'var(--border)';
  return `
    <div class="cp-session-footer">
      <span></span>
      <button type="button" class="cp-btn-primary" id="cp-session-next-btn" data-action="step-next" style="background:${bg};border-color:${bg};cursor:${canNext ? 'pointer' : 'not-allowed'};">${escapeHtml(t('Finish'))}</button>
    </div>`;
}

function renderSessionStepBody() {
  $('#cp-session-step-body').innerHTML = stepDumpHtml();
}

function dumpTimerButtonHtml(c) {
  return !c.dumpStart
    ? `<button type="button" class="cp-btn-primary" data-action="dump-timer-toggle">${escapeHtml(t('Start timer'))}</button>`
    : `<button type="button" class="cp-btn-outline" data-action="dump-timer-toggle">${escapeHtml(t('Reset timer'))}</button>`;
}

function stepDumpHtml() {
  const ses = state.session, c = ses.cur;
  const notes = ses.notesList[ses.idx];
  const dumpRem = c.dumpStart ? Math.max(0, 180 - (Date.now() - c.dumpStart) / 1000) : 180;
  return stepHeaderHtml() + `
    <div class="cp-session-dark-card">
      <span class="eyebrow">${escapeHtml(state.lang === 'nl' ? 'Jouw onderwerp' : 'Your topic')}</span>
      <span class="topic">${escapeHtml(ses.topics[ses.idx] || '')}</span>
      ${ses.hooks[ses.idx] ? `<span class="hook">Hook: “${escapeHtml(ses.hooks[ses.idx])}”</span>` : ''}
    </div>
    ${notes ? `
    <div class="cp-card cp-card-alt">
      <div class="cp-eyebrow"><span class="cp-dot"></span><span>${escapeHtml(t('Notes for this one'))}</span></div>
      <p class="cp-session-dump-preview">${escapeHtml(notes)}</p>
    </div>` : ''}
    <div class="cp-card cp-card-white">
      <div class="cp-session-timer-row">
        <span class="cp-session-timer" id="cp-session-timer" style="color:${c.dumpRang ? 'var(--purple)' : 'var(--text)'};">${escapeHtml(fmtClock(dumpRem))}</span>
        <div class="cp-session-timer-main">
          <span class="cp-hint" id="cp-session-timer-note" style="font-size:0.95rem;color:var(--text);">${escapeHtml(!c.dumpStart ? t('The timer starts when you begin typing.') : (c.dumpRang ? t('Time’s up. Keep going if there’s more — or move on.') : t('Keep writing. Don’t stop to edit.')))}</span>
          <div class="cp-session-timer-track"><div class="cp-session-timer-fill" id="cp-session-timer-fill" style="width:${c.dumpStart ? (100 - dumpRem / 1.8) : 0}%;background:${c.dumpRang ? 'var(--text)' : 'var(--purple)'};"></div></div>
        </div>
        <span id="cp-session-timer-btns">${dumpTimerButtonHtml(c)}</span>
      </div>
      <textarea class="cp-session-textarea" id="cp-session-dump-textarea" placeholder="${escapeHtml(state.lang === 'nl' ? 'Schrijf alles op wat in je opkomt…' : 'Write everything that comes to mind…')}">${escapeHtml(c.dump)}</textarea>
    </div>
  ` + stepFooterHtml(!!c.dump.trim());
}

// ---------- Draft persistence ----------
// Debounced save of the in-progress brain dump to the one real field the
// backend lets the client persist pre-finish (PATCH .../scripts/:id,
// server.js) — so a closed tab doesn't lose real writing. The brain dump
// IS the content now (there's no later editing step to lose it instead).

let draftSaveTimer = null;
function scheduleDraftSave() {
  clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(saveDraftNow, 900);
}
async function saveDraftNow() {
  const ses = state.session;
  if (!ses) return;
  const id = ses.ids[ses.idx];
  const scriptText = ses.cur.dump;
  try {
    await sendJson('PATCH', `/api/client-portal/${state.token}/scripts/${id}`, { scriptText });
    const row = state.scripts.find(s => s.id === id);
    if (row) row.scriptText = scriptText;
  } catch (e) { /* best-effort — losing an unsaved delta on a closed tab is an acceptable scope cut */ }
}

function wordCount(text) {
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}

async function finishCurrentScript() {
  const ses = state.session, c = ses.cur;
  const id = ses.ids[ses.idx];
  const payload = {
    scriptText: c.dump,
    finalText: c.dump,
    wordCount: wordCount(c.dump),
    cutCount: 0,
    readAloudSeconds: 0,
    writeSeconds: Math.round((Date.now() - c.t0) / 1000)
  };
  try {
    await sendJson('POST', `/api/client-portal/${state.token}/scripts/${id}/finish`, payload);
  } catch (e) {
    alert((state.lang === 'nl' ? 'Kon je brainstorm niet opslaan: ' : 'Could not save your brain dump: ') + e.message);
    return;
  }
  const row = state.scripts.find(s => s.id === id);
  if (row) {
    row.status = 'written'; row.scriptedAt = new Date().toISOString();
    row.finalText = payload.finalText; row.wordCount = payload.wordCount; row.cutCount = 0;
  }
  c.t1 = Date.now();
  ses.phase = 'done';
  celebrate(state.lang === 'nl' ? 'Script afgerond' : 'Script finished', true);
  renderSession();
}

function finishScriptAndAdvance() {
  const ses = state.session;
  const hasNext = ses.idx < ses.ids.length - 1;
  if (hasNext) {
    ses.idx += 1;
    ses.phase = 'dump';
    ses.cur = curFor(state.scripts.find(s => s.id === ses.ids[ses.idx]));
    renderSession();
  } else {
    state.session = null;
    goTo('scripting');
  }
}

function renderDoneScreen() {
  const ses = state.session, c = ses.cur;
  const N = ses.ids.length;
  const hasNext = ses.idx < N - 1;
  const took = c.t1 ? Math.round((c.t1 - c.t0) / 1000) : 0;
  const topic = ses.topics[ses.idx] || '';
  $('#cp-session-step-body').innerHTML = `
    <div class="cp-done-screen">
      <span class="cp-done-check">${CHECK_SVG}</span>
      <div style="display:flex;flex-direction:column;gap:12px;align-items:center;">
        <h1 class="cp-h1" style="font-size:2.375rem;">${escapeHtml(t('Well done.'))}</h1>
        <p class="cp-lead" style="max-width:520px;">${escapeHtml(state.lang === 'nl' ? `Je brainstorm voor “${topic}” is opgeslagen.` : `Your brain dump for “${topic}” is saved.`)}</p>
      </div>
      <div class="cp-done-stats">
        <div class="cp-done-stat"><span class="value">${Math.floor(took / 60)}m ${took % 60}s</span><span class="label">${escapeHtml(t('Time to write'))}</span></div>
        <div class="cp-done-stat"><span class="value">${wordCount(c.dump)}</span><span class="label">${escapeHtml(t('Words written'))}</span></div>
      </div>
      <div class="cp-done-actions">
        <button type="button" style="background:var(--text);color:#fff;border:1.5px solid var(--text);" data-action="finish-script">${escapeHtml(hasNext ? (state.lang === 'nl' ? 'Door naar het volgende script →' : 'Move on to next script →') : t('Done'))}</button>
        <span class="cp-hint">${escapeHtml(hasNext ? (state.lang === 'nl' ? `Volgende: ${ses.topics[ses.idx + 1]}` : `Up next: ${ses.topics[ses.idx + 1]}`) : t('Ticked off in your script list.'))}</span>
      </div>
    </div>`;
}

// ---------- Web Audio celebration chimes + overlay (self-contained) ----------

let audioCtx = null;
function chime(kind) {
  if (state.soundOff) return;
  try {
    const ctx = audioCtx || (audioCtx = new (window.AudioContext || window.webkitAudioContext)());
    if (ctx.state === 'suspended') ctx.resume();
    const notes = kind === 'bell'
      ? [[880, 0, 1.8, .22], [1760, 0, 1, .06], [2640, 0, .6, .03], [880, .7, 1.8, .18], [1760, .7, 1, .05]]
      : kind === 'fanfare'
        ? [[523, 0, .5, .16], [659, .12, .5, .16], [784, .24, .5, .16], [1047, .36, 1, .18]]
        : [[659, 0, .35, .16], [988, .1, .55, .16]];
    notes.forEach(([f, d, len, vol]) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.value = f;
      const t0 = ctx.currentTime + d;
      g.gain.setValueAtTime(0, t0);
      g.gain.linearRampToValueAtTime(vol, t0 + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + len);
      o.connect(g); g.connect(ctx.destination);
      o.start(t0); o.stop(t0 + len + 0.05);
    });
  } catch (e) {}
}

let celebrateTimer = null;
function celebrate(label, big) {
  chime(big ? 'fanfare' : 'chime');
  clearTimeout(celebrateTimer);
  const existing = document.getElementById('cp-celebrate-overlay');
  if (existing) existing.remove();
  const el = document.createElement('div');
  el.id = 'cp-celebrate-overlay';
  el.className = 'cp-celebrate-overlay';
  el.innerHTML = `
    <div class="cp-celebrate-inner">
      <div class="cp-celebrate-circle"><svg width="84" height="84" viewBox="0 0 24 24" fill="none" stroke="#F3F0EE" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"></path></svg></div>
      <span class="cp-celebrate-label">${escapeHtml(label)}</span>
    </div>`;
  document.body.appendChild(el);
  celebrateTimer = setTimeout(() => el.remove(), 1100);
}

// Surgical per-tick updates (not a full renderSessionStepBody() re-render)
// so the countdown/clock can update every 250ms without ever touching the
// textarea the client might actively be typing in — a full innerHTML
// replace would steal its focus and cursor position mid-keystroke.
function tickDumpTimer() {
  const ses = state.session;
  if (!ses || ses.phase === 'done') return;
  const c = ses.cur;
  const timerEl = document.getElementById('cp-session-timer');
  if (!timerEl) return;
  if (c.dumpStart && !c.dumpRang && Date.now() - c.dumpStart >= 180000) {
    c.dumpRang = true;
    chime('bell');
  }
  const dumpRem = c.dumpStart ? Math.max(0, 180 - (Date.now() - c.dumpStart) / 1000) : 180;
  timerEl.textContent = fmtClock(dumpRem);
  timerEl.style.color = c.dumpRang ? 'var(--purple)' : 'var(--text)';
  const fillEl = document.getElementById('cp-session-timer-fill');
  if (fillEl) { fillEl.style.width = (c.dumpStart ? (100 - dumpRem / 1.8) : 0) + '%'; fillEl.style.background = c.dumpRang ? 'var(--text)' : 'var(--purple)'; }
  const noteEl = document.getElementById('cp-session-timer-note');
  if (noteEl) noteEl.textContent = !c.dumpStart ? t('The timer starts when you begin typing.') : (c.dumpRang ? t('Time’s up. Keep going if there’s more — or move on.') : t('Keep writing. Don’t stop to edit.'));
}
setInterval(() => {
  if (state.page !== 'session' || !state.session) return;
  tickDumpTimer();
}, 250);
