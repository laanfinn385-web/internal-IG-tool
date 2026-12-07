// ---------- CLIENT PORTAL (admin side) ----------
// Ported from "Outreach Tool redesign prototype/Client Portal Backend.dc.html"
// — same copy/layout/colors, plain DOM rendering instead of the prototype's
// own template runtime. fetchJson/$/$all/escapeHtml/activeWorkspace all come
// from app.js (loaded first), same shared-global-scope pattern every other
// page script in this app already uses.

const cpState = {
  homePeriod: 'week',
  outreachPeriod: 'week',
  profile: null,
  milestones: [],
  formats: [],
  scripts: [],
  outreach: null,
  peopleFilter: 'all',
  peopleQuery: '',
  peopleShown: 24,
  bulkOn: false,
  bulkCount: 3
};

// ---------- i18n ----------
// Mirrors client-portal/i18n.js's own t()/key-is-the-English-fallback
// pattern, applied here to Finn's own admin view of a client's portal so he
// can review it in the same language the client actually sees (confirmed:
// this is the whole cp-home/cp-scripting/cp-outreach/cp-scripts section,
// not just the format picker). Driven by the active workspace's own
// clientPortalLanguage — not a toggle Finn sets separately — since this is
// a preview of THAT client's experience, same source of truth the real
// client-facing portal reads.
//
// Scope cut: error-path alert() messages (which always end with the
// server's own English error text anyway) are left in English — half-
// translating "Could not save: {English server message}" would read worse
// than a consistent English fallback, and these never appear in the
// client's own experience to begin with. Everything on the normal,
// successful path (labels, headings, buttons, confirms, stat copy) is
// translated.
function cpLang() {
  return cpState.profile && cpState.profile.clientPortalLanguage === 'nl' ? 'nl' : 'en';
}
function cpDateLocale() {
  return cpLang() === 'nl' ? 'nl-NL' : 'en-GB';
}
function cpNumLocale() {
  return cpLang() === 'nl' ? 'nl-NL' : 'en';
}
// `vars` supports simple {name} placeholders — lets one dictionary entry
// cover every "{n} of {total} ..." style string without a dozen near-
// duplicate keys.
function cpT(key, vars) {
  let str = cpLang() === 'nl' && CP_I18N_NL[key] !== undefined ? CP_I18N_NL[key] : key;
  if (vars) Object.keys(vars).forEach(k => { str = str.split(`{${k}}`).join(vars[k]); });
  return str;
}
// Sweeps every data-i18n(/-placeholder/-title) element inside the four
// cp-* admin sections + the script viewer modal — static copy that no
// render function ever overwrites otherwise. Re-run on every
// loadClientPortalAdmin() call (i.e. every time Finn opens any of these
// screens), since switching between client workspaces can switch the
// active language too.
function applyCpStaticI18n() {
  ['view-cp-home', 'view-cp-scripting', 'view-cp-outreach', 'view-cp-scripts', 'cp-script-viewer-modal'].forEach(id => {
    const root = document.getElementById(id);
    if (!root) return;
    root.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = cpT(el.dataset.i18n); });
    root.querySelectorAll('[data-i18n-placeholder]').forEach(el => { el.placeholder = cpT(el.dataset.i18nPlaceholder); });
    root.querySelectorAll('[data-i18n-title]').forEach(el => { el.title = cpT(el.dataset.i18nTitle); });
  });
}

const CP_HEALTH = [
  { label: 'All systems running', bg: 'var(--purple)', icon: 'M20 6 9 17l-5-5' },
  { label: 'Needs your input', bg: '#9A3A0A', icon: 'M12 8v5M12 16.5v.01' },
  { label: 'Paused', bg: 'var(--muted)', icon: 'M10 6v12M14 6v12' }
];
const CP_SCRIPT_STATUS_LABEL = { queued: 'Queued', written: 'Written', review: 'With us', approved: 'Approved', filmed: 'Filmed', posted: 'Posted' };
const CP_SCRIPT_STATUS_COLOR = {
  queued: { bg: 'var(--bg)', fg: 'var(--muted)' },
  written: { bg: '#E6DCEF', fg: 'var(--purple)' },
  review: { bg: '#B9A3CC', fg: '#141413' },
  approved: { bg: 'var(--purple)', fg: '#fff' },
  filmed: { bg: '#141413', fg: '#fff' },
  posted: { bg: 'var(--bg)', fg: 'var(--muted)' }
};

// Called from showView() on every entry into any of the four cp-* admin
// screens (Home/Scripting/Outreach/Scripts) — each is now its own
// top-level view (see the Backend-sidebar rework), not a sub-tab nested
// inside one combined page, so there's no single "mode" to track anymore;
// the view name itself is the mode. `view` picks which renderer runs
// once the shared data has loaded.
async function loadClientPortalAdmin(view) {
  const ws = activeWorkspace();
  try {
    const [profileData, milestonesData, formatsData, scriptsData] = await Promise.all([
      fetchJson('/api/client/profile'),
      fetchJson('/api/client/milestones'),
      fetchJson('/api/client/formats'),
      fetchJson('/api/client/scripts')
    ]);
    cpState.profile = profileData.profile;
    cpState.milestones = milestonesData.milestones;
    cpState.formats = formatsData.formats;
    cpState.scripts = scriptsData.scripts;
  } catch (e) {
    console.error('Could not load client portal data', e);
    alert(`Could not load client portal: ${e.message}`);
    return;
  }
  applyCpStaticI18n();
  const firstName = cpState.profile.clientFirstName || cpState.profile.name;
  $('#cp-banner-text').textContent = cpT("You're editing {name}'s portal. Dashed fields are editable — {name} sees changes right away.", { name: firstName });
  $('#cp-banner').classList.remove('hidden');
  const queuedCount = cpState.scripts.filter(s => s.status === 'queued').length;
  $('#backend-scripts-badge').textContent = queuedCount;
  $('#backend-scripts-badge').classList.toggle('hidden', queuedCount === 0);
  await loadCpOutreach(); // needed by Home's mini stats and the Outreach screen alike
  if (view === 'cp-home') renderCpHome();
  else if (view === 'cp-scripting') renderCpScripting();
  else if (view === 'cp-outreach') renderCpOutreach();
  else if (view === 'cp-scripts') renderCpScripts();
}

async function loadCpOutreach() {
  try {
    cpState.outreach = await fetchJson('/api/client/outreach-stats');
  } catch (e) {
    console.error('Could not load outreach stats', e);
  }
}

$('#cp-copy-link-btn').addEventListener('click', async () => {
  const token = cpState.profile.clientPortalToken;
  if (!token) return;
  const url = `${CLIENT_PORTAL_BASE_URL}/p/${encodeURIComponent(slugify(cpState.profile.clientFirstName || cpState.profile.name))}-${token}`;
  try {
    await navigator.clipboard.writeText(url);
    const btn = $('#cp-copy-link-btn');
    const original = btn.textContent;
    btn.textContent = cpT('Copied ✓');
    setTimeout(() => { btn.textContent = original; }, 1500);
  } catch (e) {
    prompt(cpT('Copy this link:'), url);
  }
});

// The client-facing project's real deployed domain (its own Vercel
// project, root directory client-portal — see the client-portal plan's
// step 5).
const CLIENT_PORTAL_BASE_URL = 'https://ap-media-client-portal.vercel.app';
function slugify(name) {
  return String(name || 'client').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'client';
}

// ---------- HOME ----------

async function cpPatchProfile(body) {
  await fetchJson('/api/client/profile', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

function renderCpHome() {
  const p = cpState.profile;
  const h = new Date().getHours();
  const greet = h < 5 ? cpT('Good evening') : h < 12 ? cpT('Good morning') : h < 18 ? cpT('Good afternoon') : cpT('Good evening');
  const firstName = p.clientFirstName || p.name;
  $('#cp-home-date').textContent = new Date().toLocaleDateString(cpDateLocale(), { weekday: 'long', day: 'numeric', month: 'long' });
  $('#cp-greeting').textContent = `${greet}, ${firstName}.`;
  $('#cp-status-line').value = p.clientStatusLine || '';
  const health = CP_HEALTH[p.clientHealth || 0];
  $('#cp-health-dot').style.background = health.bg;
  $('#cp-health-dot').innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${health.icon}"></path></svg>`;
  $('#cp-health-label').textContent = cpT(health.label);

  const done = cpState.milestones.filter(m => m.status === 'done').length;
  $('#cp-milestones-title').textContent = cpT('{done} of {total} done this month', { done, total: cpState.milestones.length });
  $('#cp-ms-bar').innerHTML = cpState.milestones.map(m =>
    `<span style="background:${m.status === 'done' ? 'var(--purple)' : m.status === 'active' ? '#B9A3CC' : 'var(--border)'};"></span>`
  ).join('');
  $('#cp-milestones-list').innerHTML = cpState.milestones.map((m, i) => renderCpMilestoneRow(m, i)).join('');

  $all('#cp-home-period-tabs .range-tab').forEach(b => b.classList.toggle('active', b.dataset.period === cpState.homePeriod));
  renderCpMiniStats();

  $('#cp-link-rella').value = p.clientRellaUrl || '';
  $('#cp-link-landing').value = p.clientLandingUrl || '';
  $('#cp-link-drive').value = p.clientDriveUrl || '';
}

const CP_MILESTONE_STATUS_TITLE = {
  done: 'Done — click to change',
  active: 'In progress — click to change',
  next: 'Up next — click to change'
};
function renderCpMilestoneRow(m, i) {
  const isLast = i === cpState.milestones.length - 1;
  const dotBg = m.status === 'done' ? 'var(--purple)' : '#fff';
  const dotBorder = m.status === 'next' ? 'var(--border)' : 'var(--purple)';
  const lineC = m.status === 'done' ? 'var(--purple)' : 'var(--border)';
  const fg = m.status === 'next' ? 'var(--muted)' : 'var(--text)';
  const tagBg = m.status === 'active' ? 'var(--purple)' : 'var(--bg)';
  const tagFg = m.status === 'active' ? '#fff' : 'var(--muted)';
  const statusTitle = cpT(CP_MILESTONE_STATUS_TITLE[m.status]);
  const icon = m.status === 'done'
    ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"></path></svg>'
    : (m.status === 'active' ? '<span style="width:8px;height:8px;border-radius:50%;background:var(--purple);"></span>' : '');
  return `
    <div class="cp-milestone-row" data-id="${m.id}">
      <div class="cp-ms-dot-col">
        <button type="button" class="cp-ms-dot cp-ms-cycle" title="${escapeHtml(statusTitle)}" style="background:${dotBg};border-color:${dotBorder};color:#fff;">${icon}</button>
        ${!isLast ? `<span class="cp-ms-line" style="background:${lineC};"></span>` : ''}
      </div>
      <div class="cp-ms-body">
        <div class="cp-ms-text">
          <input class="cp-ms-title-input cp-ms-title" value="${escapeHtml(m.title)}" placeholder="${escapeHtml(cpT('Milestone'))}" style="color:${fg};">
          <input class="cp-ms-sub-input cp-ms-sub" value="${escapeHtml(m.sub)}" placeholder="${escapeHtml(cpT('Short description'))}">
        </div>
        <input class="cp-ms-tag cp-ms-tag-input" value="${escapeHtml(m.tag)}" placeholder="${escapeHtml(cpT('Date'))}" style="background:${tagBg};color:${tagFg};">
        <div class="cp-ms-actions">
          <button type="button" class="cp-icon-btn cp-ms-up" title="${escapeHtml(cpT('Move up'))}">↑</button>
          <button type="button" class="cp-icon-btn cp-ms-down" title="${escapeHtml(cpT('Move down'))}">↓</button>
          <button type="button" class="cp-icon-btn cp-ms-remove" title="${escapeHtml(cpT('Remove'))}">×</button>
        </div>
      </div>
    </div>`;
}

$('#cp-milestones-list').addEventListener('click', async (e) => {
  const row = e.target.closest('.cp-milestone-row');
  if (!row) return;
  const id = row.dataset.id;
  if (e.target.closest('.cp-ms-cycle')) {
    const m = cpState.milestones.find(x => x.id === id);
    const next = { done: 'active', active: 'next', next: 'done' }[m.status];
    m.status = next;
    renderCpHome();
    try { await fetchJson(`/api/client/milestones/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: next }) }); }
    catch (err) { alert(`Could not update: ${err.message}`); }
  } else if (e.target.closest('.cp-ms-up') || e.target.closest('.cp-ms-down')) {
    const direction = e.target.closest('.cp-ms-up') ? 'up' : 'down';
    try {
      await fetchJson(`/api/client/milestones/${id}/move`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ direction }) });
      cpState.milestones = (await fetchJson('/api/client/milestones')).milestones;
      renderCpHome();
    } catch (err) { alert(`Could not reorder: ${err.message}`); }
  } else if (e.target.closest('.cp-ms-remove')) {
    if (!confirm(cpT('Remove this milestone?'))) return;
    try {
      await fetchJson(`/api/client/milestones/${id}`, { method: 'DELETE' });
      cpState.milestones = cpState.milestones.filter(x => x.id !== id);
      renderCpHome();
    } catch (err) { alert(`Could not remove: ${err.message}`); }
  }
});

$('#cp-milestones-list').addEventListener('change', async (e) => {
  const row = e.target.closest('.cp-milestone-row');
  if (!row) return;
  const id = row.dataset.id;
  const field = e.target.classList.contains('cp-ms-title') ? 'title' : e.target.classList.contains('cp-ms-sub') ? 'sub' : e.target.classList.contains('cp-ms-tag-input') ? 'tag' : null;
  if (!field) return;
  try { await fetchJson(`/api/client/milestones/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: e.target.value }) }); }
  catch (err) { alert(`Could not save: ${err.message}`); }
});

$('#cp-add-milestone-btn').addEventListener('click', async () => {
  try {
    await fetchJson('/api/client/milestones', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'next', title: '', sub: '' }) });
    cpState.milestones = (await fetchJson('/api/client/milestones')).milestones;
    renderCpHome();
  } catch (err) { alert(`Could not add milestone: ${err.message}`); }
});

$('#cp-status-line').addEventListener('change', (e) => cpPatchProfile({ clientStatusLine: e.target.value }).catch(err => alert(`Could not save: ${err.message}`)));
$('#cp-health-btn').addEventListener('click', async () => {
  const next = ((cpState.profile.clientHealth || 0) + 1) % CP_HEALTH.length;
  cpState.profile.clientHealth = next;
  renderCpHome();
  try { await cpPatchProfile({ clientHealth: next }); } catch (err) { alert(`Could not save: ${err.message}`); }
});
$('#cp-link-rella').addEventListener('change', (e) => cpPatchProfile({ clientRellaUrl: e.target.value }).catch(err => alert(`Could not save: ${err.message}`)));
$('#cp-link-landing').addEventListener('change', (e) => cpPatchProfile({ clientLandingUrl: e.target.value }).catch(err => alert(`Could not save: ${err.message}`)));
$('#cp-link-drive').addEventListener('change', (e) => cpPatchProfile({ clientDriveUrl: e.target.value }).catch(err => alert(`Could not save: ${err.message}`)));

$('#cp-home-period-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  cpState.homePeriod = btn.dataset.period;
  $all('#cp-home-period-tabs .range-tab').forEach(b => b.classList.toggle('active', b === btn));
  renderCpMiniStats();
});
$('#cp-see-outreach-btn').addEventListener('click', () => showView('cp-outreach'));

const CP_PERIOD_DELTA_LABEL = { week: 'vs last week', month: 'vs last month', all: 'since the start' };
function renderCpMiniStats() {
  if (!cpState.outreach) { $('#cp-mini-stats').innerHTML = ''; return; }
  const periodData = cpState.outreach.periods[cpState.homePeriod];
  const f = periodData.funnel;
  const d = cpT(CP_PERIOD_DELTA_LABEL[cpState.homePeriod]);
  const rows = [
    { label: cpT('Reach-outs'), desc: cpT('People we messaged for you'), value: f.totalSends.toLocaleString(cpNumLocale()), showRate: false, bg: '#fff', fg: 'var(--text)' },
    { label: cpT('Conversations'), desc: cpT('People who replied and are talking'), value: `${f.replies}`, showRate: true, rate: f.replyRate != null ? cpT('{rate}% replied', { rate: f.replyRate }) : '—', bg: '#fff', fg: 'var(--text)' },
    { label: cpT('Intakes booked'), desc: cpT('Calls on your calendar'), value: `${f.appointmentsSet}`, showRate: true, rate: f.asr != null ? cpT('{rate}% of conversations booked a call', { rate: f.asr }) : '—', bg: 'var(--text)', fg: '#fff' }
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

// ---------- SCRIPTING (session-starting hub) ----------
// The design's own "Scripting" screen — a bulk-session starter plus a
// read-only "Recently written" list. Its one real action (start a
// script-writing session) has nowhere to go yet: the 5-step wizard is
// still deferred, same as before — so the button below shows a plain
// "coming soon" notice instead of a broken link. Everything else here
// (the queue count, the bulk-session toggle/count) is fully real.

function renderCpScripting() {
  const firstName = cpState.profile.clientFirstName || cpState.profile.name;
  const queued = cpState.scripts.filter(s => s.status === 'queued');
  const written = cpState.scripts.filter(s => s.status !== 'queued');
  const left = queued.length;
  const n = cpState.bulkOn ? Math.min(left, cpState.bulkCount) : 1;

  $('#cp-scripting-eyebrow').textContent = left ? cpT('{n} to go', { n: left }) : cpT('All done');
  $('#cp-scripting-title').textContent = left
    ? (n > 1 ? cpT('Script {n} topics', { n }) : (left === 1 ? cpT('One script left to write') : cpT('{n} scripts left to write', { n: left })))
    : cpT('Every script is written');
  $('#cp-scripting-sub').textContent = left
    ? cpT('Next up: {topic}', { topic: queued[0].topic })
    : cpT('{name} has nothing waiting right now.', { name: firstName });
  $('#cp-scripting-start-btn').disabled = left === 0;

  const rellaLink = $('#cp-scripting-rella-link');
  if (cpState.profile.clientRellaUrl) { rellaLink.href = cpState.profile.clientRellaUrl; rellaLink.classList.remove('hidden'); }
  else rellaLink.classList.add('hidden');

  $('#cp-scripting-recent-list').innerHTML = written
    .slice()
    .sort((a, b) => new Date(b.statusChangedAt || b.scriptedAt || 0) - new Date(a.statusChangedAt || a.scriptedAt || 0))
    .slice(0, 8)
    .map(s => {
      const date = s.scriptedAt || s.statusChangedAt;
      return `
      <div class="cp-scripting-recent-row">
        <div class="main">
          <span class="title">${escapeHtml(s.topic)}</span>
          <span class="hook">"${escapeHtml(s.hook)}"</span>
        </div>
        <span class="date">${date ? new Date(date).toLocaleDateString(cpDateLocale(), { day: 'numeric', month: 'short' }) : ''}</span>
      </div>`;
    }).join('');
  $('#cp-scripting-recent-empty').classList.toggle('hidden', written.length > 0);

  $('#cp-bulk-toggle').setAttribute('aria-pressed', String(cpState.bulkOn));
  $('#cp-bulk-count-box').classList.toggle('hidden', !cpState.bulkOn);
  $('#cp-bulk-count').value = cpState.bulkCount;
}

$('#cp-scripting-start-btn').addEventListener('click', () => {
  if (cpState.scripts.filter(s => s.status === 'queued').length === 0) return;
  alert(cpT("Script-writing sessions aren't built yet — coming soon."));
});
$('#cp-bulk-toggle').addEventListener('click', () => { cpState.bulkOn = !cpState.bulkOn; renderCpScripting(); });
$('#cp-bulk-dec').addEventListener('click', () => { cpState.bulkCount = Math.max(2, cpState.bulkCount - 1); renderCpScripting(); });
$('#cp-bulk-inc').addEventListener('click', () => { cpState.bulkCount = Math.min(12, cpState.bulkCount + 1); renderCpScripting(); });
$('#cp-bulk-count').addEventListener('change', (e) => {
  cpState.bulkCount = Math.max(2, Math.min(12, parseInt(e.target.value, 10) || 2));
  renderCpScripting();
});

// ---------- OUTREACH ----------

$('#cp-outreach-period-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  cpState.outreachPeriod = btn.dataset.period;
  $all('#cp-outreach-period-tabs .range-tab').forEach(b => b.classList.toggle('active', b === btn));
  cpState.peopleShown = 24;
  renderCpOutreach();
});
$('#cp-people-search').addEventListener('input', (e) => { cpState.peopleQuery = e.target.value; cpState.peopleShown = 24; renderCpOutreachPeople(); });
$('#cp-people-filter-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  cpState.peopleFilter = btn.dataset.filter;
  $all('#cp-people-filter-tabs .range-tab').forEach(b => b.classList.toggle('active', b === btn));
  cpState.peopleShown = 24;
  renderCpOutreachPeople();
});
$('#cp-people-more-btn').addEventListener('click', () => { cpState.peopleShown += 24; renderCpOutreachPeople(); });
$('#cp-total-leads-input').addEventListener('change', async (e) => {
  const value = Math.max(0, parseInt(e.target.value, 10) || 0);
  try {
    await cpPatchProfile({ clientTotalLeadsTarget: value });
    cpState.profile.clientTotalLeadsTarget = value;
    await loadCpOutreach();
    renderCpOutreach();
  } catch (err) { alert(`Could not save: ${err.message}`); }
});

const CP_PERIOD_LABEL = { week: 'This week', month: 'This month', all: 'Since the start' };
const CP_PERIOD_LABEL_LOWER = { week: 'this week', month: 'this month', all: 'since the start' };
function renderCpOutreach() {
  if (!cpState.outreach) return;
  $all('#cp-outreach-period-tabs .range-tab').forEach(b => b.classList.toggle('active', b.dataset.period === cpState.outreachPeriod));
  const o = cpState.outreach;
  const periodData = o.periods[cpState.outreachPeriod];
  const f = periodData.funnel;
  const plabelLower = cpT(CP_PERIOD_LABEL_LOWER[cpState.outreachPeriod]);

  $('#cp-outreach-core').innerHTML = [
    { label: cpT('Calls booked'), value: f.appointmentsSet, note: f.asr != null ? cpT('{rate}% of reach-outs', { rate: f.asr }) : '—', bg: 'var(--purple)', fg: '#fff', sub: '#E6DCEF' },
    { label: cpT('Conversations'), value: f.replies, note: f.replyRate != null ? cpT('{rate}% replied', { rate: f.replyRate }) : '—', bg: '#fff', fg: 'var(--text)', sub: 'var(--muted)' },
    { label: cpT('People reached out to'), value: f.totalSends, note: plabelLower, bg: '#fff', fg: 'var(--text)', sub: 'var(--muted)' }
  ].map(k => `
    <div class="cp-outreach-core-tile" style="background:${k.bg};color:${k.fg};">
      <span class="label">${escapeHtml(k.label)}</span>
      <div style="display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;">
        <span class="value">${k.value}</span>
        <span class="note" style="color:${k.sub};">${escapeHtml(String(k.note))}</span>
      </div>
    </div>`).join('');

  $('#cp-funnel-title').textContent = f.prr != null ? cpT('{rate}% of people we message book a call', { rate: f.prr }) : cpT("We'll see conversion rates once sends start.");
  const funnelSteps = [
    { label: cpT('Reached out'), value: f.totalSends, desc: cpT('People we sent a first message to'), w: '100%', bar: 'var(--text)', showRate: false },
    { label: cpT('Started a conversation'), value: f.replies, desc: cpT('Replied and are talking with us'), w: `${f.totalSends > 0 ? (f.replies / f.totalSends * 100) : 0}%`, bar: '#8A5BB0', showRate: true, rate: f.replyRate, rateLabel: cpT('replied') },
    { label: cpT('Booked a call'), value: f.appointmentsSet, desc: cpT('Calls on your calendar'), w: `${Math.max(2, f.totalSends > 0 ? (f.appointmentsSet / f.totalSends * 100) : 0)}%`, bar: 'var(--purple)', showRate: true, rate: f.asr, rateLabel: cpT('booked') }
  ];
  $('#cp-funnel').innerHTML = funnelSteps.map(s => `
    <div class="cp-funnel-item">
      ${s.showRate ? `<div class="cp-funnel-rate"><span class="pct">${s.rate != null ? s.rate + '%' : '—'}</span><span class="lbl">${escapeHtml(s.rateLabel)}</span><span class="arrow">→</span></div>` : ''}
      <div class="cp-funnel-box">
        <span class="label">${escapeHtml(s.label)}</span>
        <span class="value">${s.value.toLocaleString(cpNumLocale())}</span>
        <div class="bar-track"><div class="bar-fill" style="width:${s.w};background:${s.bar};"></div></div>
        <span class="desc">${escapeHtml(s.desc)}</span>
      </div>
    </div>`).join('');

  $('#cp-people-title').textContent = cpT('{n} most recent', { n: o.people.length.toLocaleString(cpNumLocale()) });
  renderCpOutreachPeople();

  $('#cp-total-leads-input').value = o.totalLeadsTarget || '';
  const reachedPct = o.totalLeadsTarget > 0 ? Math.min(100, Math.max(8, o.reached / o.totalLeadsTarget * 100)) : 100;
  $('#cp-progress-fill').style.width = `${reachedPct}%`;
  $('#cp-progress-fill').textContent = cpT('{n} reached', { n: o.reached.toLocaleString(cpNumLocale()) });
  $('#cp-progress-rest').textContent = cpT('{n} to go', { n: o.left.toLocaleString(cpNumLocale()) });
  $('#cp-pace-note').textContent = o.perWeek > 0
    ? cpT("At around {n} a week, we'll reach everyone in about {w} weeks.", { n: o.perWeek, w: o.weeksRemaining })
    : cpT('Not enough sends yet to estimate a pace.');
  $('#cp-proj-title').textContent = cpT('With your current conversion rates, the {n} leads still to come should bring in around {m} calls.', { n: o.left.toLocaleString(cpNumLocale()), m: o.expectedCalls.toLocaleString(cpNumLocale()) });
  $('#cp-proj-row').innerHTML = [
    { v: o.left.toLocaleString(cpNumLocale()), l: cpT('Leads still to come'), bg: '#141413', fg: '#fff', sub: '#BDB6AE', arrow: false },
    { v: `≈ ${o.expectedConversations.toLocaleString(cpNumLocale())}`, l: cpT('Expected conversations'), bg: '#141413', fg: '#fff', sub: '#BDB6AE', arrow: true, rate: periodData.total > 0 ? Math.round(f.replies / Math.max(1, f.totalSends) * 1000) / 10 + '%' : '—' },
    { v: `≈ ${o.expectedCalls.toLocaleString(cpNumLocale())}`, l: cpT('Expected calls'), bg: 'var(--bg)', fg: 'var(--text)', sub: 'var(--muted)', arrow: true, rate: f.asr != null ? f.asr + '%' : '—' }
  ].map(p => `
    <div class="cp-proj-item">
      ${p.arrow ? `<div class="cp-proj-arrow"><span>${escapeHtml(p.rate)}</span><span class="big">→</span></div>` : ''}
      <div class="cp-proj-tile" style="background:${p.bg};color:${p.fg};">
        <span class="value">${escapeHtml(p.v)}</span>
        <span class="label" style="color:${p.sub};">${escapeHtml(p.l)}</span>
      </div>
    </div>`).join('');
}

const CP_PERSON_STATUS_COLOR = { sent: { bg: 'var(--bg)', fg: 'var(--muted)' }, convo: { bg: '#E6DCEF', fg: 'var(--purple)' }, call: { bg: 'var(--purple)', fg: '#fff' } };
const CP_PERSON_STATUS_LABEL = { sent: 'Messaged', convo: 'In conversation', call: 'Call booked' };
const CP_PERSON_TONES = ['#E8E2DA', '#E9DACB', '#EFDDD0', '#DED6CD', '#E6DCD2', '#F0E3D6'];
function renderCpOutreachPeople() {
  const o = cpState.outreach;
  if (!o) return;
  const q = cpState.peopleQuery.trim().toLowerCase().replace('@', '');
  const filtered = o.people.filter(p => (cpState.peopleFilter === 'all' || p.status === cpState.peopleFilter) && (!q || p.handle.toLowerCase().includes(q)));
  const shown = filtered.slice(0, cpState.peopleShown);
  $('#cp-people-grid').innerHTML = shown.map((p, i) => {
    const c = CP_PERSON_STATUS_COLOR[p.status];
    return `
    <div class="cp-person">
      <span class="cp-person-avatar" style="background:${CP_PERSON_TONES[i % CP_PERSON_TONES.length]};">${escapeHtml((p.handle[1] || p.handle[0] || '?').toUpperCase())}</span>
      <div class="cp-person-info">
        <span class="handle">${escapeHtml(p.handle)}</span>
        <span class="date">${p.date ? new Date(p.date).toLocaleDateString(cpDateLocale(), { day: 'numeric', month: 'short' }) : ''}</span>
      </div>
      <span class="cp-person-status" style="background:${c.bg};color:${c.fg};">${escapeHtml(cpT(CP_PERSON_STATUS_LABEL[p.status]))}</span>
    </div>`;
  }).join('');
  $('#cp-people-empty').classList.toggle('hidden', filtered.length > 0);
  const more = filtered.length - shown.length;
  $('#cp-people-more-btn').classList.toggle('hidden', more <= 0);
  $('#cp-people-more-btn').textContent = cpT('Show more ({n} left)', { n: more });
}

// ---------- SCRIPTS (queue management) ----------

function renderCpScripts() {
  const queued = cpState.scripts.filter(s => s.status === 'queued');
  const pipeline = cpState.scripts.filter(s => s.status !== 'queued');
  const firstName = cpState.profile.clientFirstName || cpState.profile.name;
  $('#cp-scripts-title').textContent = cpT("{name}'s script list", { name: firstName });
  $('#cp-scripts-meta').textContent = cpT('{a} of {b} scripted', { a: pipeline.length, b: cpState.scripts.length });
  $('#cp-scripts-queue-title').textContent = queued.length ? cpT('{n} waiting for {name}', { n: queued.length, name: firstName }) : cpT('All caught up');

  $('#cp-script-format').innerHTML = cpState.formats.map(f => `<option value="${f.id}">${escapeHtml(f.name)}</option>`).join('');
  updateCpFormatDesc();

  $('#cp-scripts-queue-list').innerHTML = queued.map((s, i) => `
    <div class="cp-script-row" data-id="${s.id}">
      <span class="num">${String(i + 1).padStart(2, '0')}</span>
      <div class="cp-script-main">
        <input class="cp-script-inline-input cp-script-topic-input cp-script-topic-edit" value="${escapeHtml(s.topic)}">
        <div class="cp-script-hook-row"><span class="lbl">${escapeHtml(cpT('Hook:'))}</span><input class="cp-script-inline-input cp-script-hook-input cp-script-hook-edit" value="${escapeHtml(s.hook)}"></div>
        <div class="cp-script-hook-row"><span class="lbl">${escapeHtml(cpT('Notes:'))}</span><input class="cp-script-inline-input cp-script-hook-input cp-script-notes-edit" value="${escapeHtml(s.notes || '')}" placeholder="${escapeHtml(cpT('Nothing yet'))}"></div>
      </div>
      <select class="cp-script-format-select cp-script-format-edit">
        ${cpState.formats.map(f => `<option value="${f.id}" ${f.id === s.formatId ? 'selected' : ''}>${escapeHtml(f.name)}</option>`).join('')}
      </select>
      <div class="cp-script-actions">
        <button type="button" class="cp-icon-btn cp-script-up" title="${escapeHtml(cpT('Move up'))}" ${i === 0 ? 'style="visibility:hidden"' : ''}>↑</button>
        <button type="button" class="cp-icon-btn cp-script-down" title="${escapeHtml(cpT('Move down'))}" ${i === queued.length - 1 ? 'style="visibility:hidden"' : ''}>↓</button>
        <button type="button" class="cp-icon-btn cp-script-remove" title="${escapeHtml(cpT('Remove'))}">×</button>
      </div>
    </div>`).join('');
  $('#cp-scripts-queue-empty').classList.toggle('hidden', queued.length > 0);

  $('#cp-scripts-pipeline-list').innerHTML = pipeline.map(s => {
    const c = CP_SCRIPT_STATUS_COLOR[s.status];
    const date = s.statusChangedAt || s.scriptedAt;
    return `
    <div class="cp-script-row" data-id="${s.id}">
      <span class="cp-script-status-icon" style="background:${c.bg};color:${c.fg};"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"></path></svg></span>
      <div class="cp-script-main">
        <span class="topic">${escapeHtml(s.topic)}</span>
        <span class="hook">${escapeHtml(s.hook)}</span>
      </div>
      <span class="cp-script-status-pill" style="background:${c.bg};color:${c.fg};">${escapeHtml(cpT(CP_SCRIPT_STATUS_LABEL[s.status]))}</span>
      <span class="cp-script-date">${date ? new Date(date).toLocaleDateString(cpDateLocale(), { day: 'numeric', month: 'short' }) : ''}</span>
      <div class="cp-script-actions">
        <button type="button" class="cp-text-btn cp-script-view-btn" title="${escapeHtml(cpT('Read brain dump'))}">${escapeHtml(cpT('View'))}</button>
        <button type="button" class="cp-icon-btn cp-script-remove" title="${escapeHtml(cpT('Delete'))}">×</button>
      </div>
    </div>`;
  }).join('') || `<p class="cp-hint">${escapeHtml(cpT('Nothing here yet.'))}</p>`;
}

function openCpScriptViewer(id) {
  const s = cpState.scripts.find(x => x.id === id);
  if (!s) return;
  $('#cp-script-viewer-topic').textContent = s.topic;
  $('#cp-script-viewer-hook').textContent = s.hook ? cpT('Hook: “{hook}”', { hook: s.hook }) : '';
  $('#cp-script-viewer-hook').classList.toggle('hidden', !s.hook);
  $('#cp-script-viewer-notes').textContent = s.notes || '';
  $('#cp-script-viewer-notes-wrap').classList.toggle('hidden', !s.notes);
  $('#cp-script-viewer-dump').textContent = s.scriptText || cpT('Nothing written yet.');
  $('#cp-script-viewer-modal').classList.remove('hidden');
}
$('#cp-script-viewer-close-btn').addEventListener('click', () => $('#cp-script-viewer-modal').classList.add('hidden'));

function updateCpFormatDesc() {
  const f = cpState.formats.find(x => x.id === $('#cp-script-format').value) || cpState.formats[0];
  $('#cp-script-format-desc').textContent = f ? f.description : '';
}
$('#cp-script-format').addEventListener('change', updateCpFormatDesc);

$('#cp-script-add-btn').addEventListener('click', async () => {
  const topic = $('#cp-script-topic').value.trim();
  if (!topic) return;
  const hook = $('#cp-script-hook').value.trim();
  const notes = $('#cp-script-notes').value.trim();
  const formatId = $('#cp-script-format').value;
  try {
    await fetchJson('/api/client/scripts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic, hook, notes, formatId }) });
    $('#cp-script-topic').value = '';
    $('#cp-script-hook').value = '';
    $('#cp-script-notes').value = '';
    cpState.scripts = (await fetchJson('/api/client/scripts')).scripts;
    renderCpScripts();
  } catch (err) { alert(`Could not add topic: ${err.message}`); }
});

$('#cp-scripts-queue-list').addEventListener('click', async (e) => {
  const row = e.target.closest('.cp-script-row');
  if (!row) return;
  const id = row.dataset.id;
  if (e.target.closest('.cp-script-up') || e.target.closest('.cp-script-down')) {
    const direction = e.target.closest('.cp-script-up') ? 'up' : 'down';
    try {
      await fetchJson(`/api/client/scripts/${id}/move`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ direction }) });
      cpState.scripts = (await fetchJson('/api/client/scripts')).scripts;
      renderCpScripts();
    } catch (err) { alert(`Could not reorder: ${err.message}`); }
  } else if (e.target.closest('.cp-script-remove')) {
    if (!confirm(cpT('Remove this topic?'))) return;
    try {
      await fetchJson(`/api/client/scripts/${id}`, { method: 'DELETE' });
      cpState.scripts = cpState.scripts.filter(x => x.id !== id);
      renderCpScripts();
    } catch (err) { alert(`Could not remove: ${err.message}`); }
  }
});

$('#cp-scripts-queue-list').addEventListener('change', async (e) => {
  const row = e.target.closest('.cp-script-row');
  if (!row) return;
  const id = row.dataset.id;
  const field = e.target.classList.contains('cp-script-topic-edit') ? 'topic'
    : e.target.classList.contains('cp-script-hook-edit') ? 'hook'
    : e.target.classList.contains('cp-script-notes-edit') ? 'notes'
    : e.target.classList.contains('cp-script-format-edit') ? 'formatId' : null;
  if (!field) return;
  const value = e.target.value;
  try {
    await fetchJson(`/api/client/scripts/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: value }) });
    const s = cpState.scripts.find(x => x.id === id);
    if (s) s[field] = value;
  } catch (err) { alert(`Could not save: ${err.message}`); }
});

// Done scripts (written/review/approved/filmed/posted) can be deleted
// too, same as queued ones — Rella is the real source of truth for a
// posted script's status, there's no reason to keep one lying around
// here once it's served its purpose.
$('#cp-scripts-pipeline-list').addEventListener('click', async (e) => {
  const row = e.target.closest('.cp-script-row');
  if (!row) return;
  const id = row.dataset.id;
  if (e.target.closest('.cp-script-view-btn')) { openCpScriptViewer(id); return; }
  const removeBtn = e.target.closest('.cp-script-remove');
  if (!removeBtn) return;
  const s = cpState.scripts.find(x => x.id === id);
  if (!confirm(cpT('Delete "{topic}"? This can\'t be undone.', { topic: s ? s.topic : cpT('this script') }))) return;
  try {
    await fetchJson(`/api/client/scripts/${id}`, { method: 'DELETE' });
    cpState.scripts = cpState.scripts.filter(x => x.id !== id);
    renderCpScripts();
  } catch (err) { alert(`Could not delete: ${err.message}`); }
});

// ---------- Dutch dictionary ----------
// Key = the English fallback (same convention as client-portal/i18n.js).
const CP_I18N_NL = {
  // Header chrome
  'Edit this line': 'Klik om deze regel te wijzigen',
  'A line the client sees on their Home screen': 'Een regel die de klant op hun Home-scherm ziet',
  'Click to change': 'Klik om te wijzigen',
  'All systems running': 'Alles loopt goed',
  'Needs your input': 'Heeft jouw input nodig',
  'Paused': 'Gepauzeerd',

  // Home — milestones
  'Milestones': 'Mijlpalen',
  '+ Add milestone': '+ Mijlpaal toevoegen',
  'Click a circle to switch between done, in progress and up next.': 'Klik op een cirkel om te wisselen tussen klaar, bezig en volgende.',
  '{done} of {total} done this month': '{done} van {total} klaar deze maand',
  'Done — click to change': 'Klaar — klik om te wijzigen',
  'In progress — click to change': 'Bezig — klik om te wijzigen',
  'Up next — click to change': 'Volgende — klik om te wijzigen',
  'Milestone': 'Mijlpaal',
  'Short description': 'Korte omschrijving',
  'Date': 'Datum',
  'Move up': 'Omhoog verplaatsen',
  'Move down': 'Omlaag verplaatsen',
  'Remove': 'Verwijderen',
  'Remove this milestone?': 'Deze mijlpaal verwijderen?',

  // Home — mini outreach + portal links
  'Outreach': 'Outreach',
  'How it’s going': 'Hoe het gaat',
  'Week': 'Week', 'Month': 'Maand', 'All time': 'Alles',
  'See full statistics →': 'Bekijk alle statistieken →',
  'Portal links · only you see this': 'Portaallinks · alleen jij ziet dit',
  'Rella link': 'Rella-link',
  'Landing page': 'Landingspagina',
  'Google Drive folder': 'Google Drive-map',
  'vs last week': 't.o.v. vorige week', 'vs last month': 't.o.v. vorige maand', 'since the start': 'sinds de start',
  'Reach-outs': 'Benaderingen', 'People we messaged for you': 'Mensen die we voor je hebben benaderd',
  'Conversations': 'Gesprekken', 'People who replied and are talking': 'Mensen die reageerden en in gesprek zijn',
  'Intakes booked': 'Intakes geboekt', 'Calls on your calendar': 'Calls in je agenda',
  '{rate}% replied': '{rate}% reageerde',
  '{rate}% of conversations booked a call': '{rate}% van de gesprekken boekte een call',

  // Scripting hub
  'Scripting': 'Scripten',
  'Every good video starts here.': 'Elke goede video begint hier.',
  "We walk you through it step by step — from idea to a script that's ready to film.": 'We nemen je stap voor stap mee — van idee tot een script dat klaar is om te filmen.',
  'Make it a bulk session': 'Maak er een bulksessie van',
  'Write several scripts back to back instead of just one.': 'Schrijf meerdere scripts achter elkaar in plaats van maar één.',
  'How many scripts?': 'Hoeveel scripts?',
  'Open Rella': 'Open Rella',
  'See where every script stands — from first draft to posted.': 'Zie precies waar elk script staat — van eerste opzet tot gepost.',
  'Your scripts': 'Jouw scripts',
  'Recently written': 'Recent geschreven',
  'Nothing here yet.': 'Hier staat nog niets.',
  '{n} to go': '{n} te gaan',
  'All done': 'Helemaal klaar',
  'Script {n} topics': '{n} onderwerpen scripten',
  'One script left to write': 'Nog één script te schrijven',
  '{n} scripts left to write': '{n} scripts nog te schrijven',
  'Every script is written': 'Elk script is geschreven',
  'Next up: {topic}': 'Volgende: {topic}',
  '{name} has nothing waiting right now.': '{name} heeft nu niets klaarstaan.',
  "Script-writing sessions aren't built yet — coming soon.": 'Scriptsessies zijn nog niet gebouwd — binnenkort beschikbaar.',

  // Outreach
  'How your outreach is going.': 'Hoe je outreach gaat.',
  "Every day we message people who match your ideal client. Here's what came of it.": 'Elke dag sturen we berichten naar mensen die passen bij je ideale klant. Dit is wat het opleverde.',
  'How your outreach works': 'Hoe je outreach werkt',
  'Walkthrough video — coming soon': 'Uitlegvideo — binnenkort',
  'From message to call': 'Van bericht naar call',
  'Who we reached out to': 'Wie we hebben benaderd',
  'Search handles': 'Zoek accounts',
  'Everyone': 'Iedereen', 'Messaged': 'Benaderd', 'In conversation': 'In gesprek', 'Call booked': 'Call geboekt',
  'No handles match that.': 'Geen accounts gevonden.',
  'Show more': 'Meer tonen',
  'Show more ({n} left)': 'Meer tonen (nog {n})',
  'Total leads': 'Totaal leads',
  'Edit total leads': 'Klik om totaal aantal leads te wijzigen',
  'people on your list': 'mensen op je lijst',
  'Reached out': 'Benaderd', 'Still to come': 'Nog te gaan',
  'This week': 'Deze week', 'This month': 'Deze maand', 'Since the start': 'Sinds de start',
  'this week': 'deze week', 'this month': 'deze maand', 'since the start': 'sinds de start',
  'Calls booked': 'Calls geboekt', 'People reached out to': 'Mensen benaderd',
  '{rate}% of reach-outs': '{rate}% van de benaderingen',
  '{rate}% of people we message book a call': '{rate}% van de mensen die we berichten boekt een call',
  "We'll see conversion rates once sends start.": 'Zodra we berichten versturen, zie je hier de conversie.',
  'People we sent a first message to': 'Mensen die een eerste bericht kregen',
  'Started a conversation': 'Gesprek gestart',
  'Replied and are talking with us': 'Reageerden en zijn met ons in gesprek',
  'Booked a call': 'Call geboekt',
  'replied': 'reageerde', 'booked': 'geboekt',
  '{n} most recent': '{n} meest recent',
  '{n} reached': '{n} benaderd',
  "At around {n} a week, we'll reach everyone in about {w} weeks.": 'Bij ongeveer {n} per week bereiken we iedereen in ongeveer {w} weken.',
  'Not enough sends yet to estimate a pace.': 'Nog niet genoeg verstuurd om een tempo in te schatten.',
  'With your current conversion rates, the {n} leads still to come should bring in around {m} calls.': 'Met je huidige conversie zouden de {n} nog te benaderen leads ongeveer {m} calls moeten opleveren.',
  'Leads still to come': 'Leads nog te gaan',
  'Expected conversations': 'Verwachte gesprekken', 'Expected calls': 'Verwachte calls',
  'Based on your all-time conversion rates. The more we learn, the sharper this gets.': 'Gebaseerd op je conversie sinds de start. Hoe meer we leren, hoe scherper dit wordt.',

  // Scripts admin (queue management)
  "{name}'s script list": 'Scriptlijst van {name}',
  '{a} of {b} scripted': '{a} van {b} gescript',
  '{n} waiting for {name}': '{n} wachten op {name}',
  'All caught up': 'Helemaal bij',
  'Add a script': 'Script toevoegen',
  'Topic': 'Onderwerp',
  'e.g. Why rest days make you stronger': 'bijv. Waarom rustdagen je sterker maken',
  'Hook': 'Hook',
  "e.g. Skipping rest is why you're stuck.": 'bijv. Rust overslaan is waarom je vastzit.',
  'Format': 'Format',
  'Notes for them (optional)': 'Notities voor hen (optioneel)',
  "Anything that'll help their brain dump — angle, a story to include, what to avoid…": 'Alles wat hun brainstorm helpt — invalshoek, een verhaal om te gebruiken, wat te vermijden…',
  'Add to list': 'Toevoegen aan lijst',
  'To script': 'Te scripten',
  'Nothing to script yet. Add the first one above.': 'Nog niets te scripten. Voeg hierboven de eerste toe.',
  'In progress & done': 'Bezig & klaar',
  'Hook:': 'Hook:',
  'Notes:': 'Notities:',
  'Nothing yet': 'Nog niets',
  'Queued': 'In wachtrij', 'Written': 'Geschreven', 'With us': 'Bij ons', 'Approved': 'Goedgekeurd', 'Filmed': 'Gefilmd', 'Posted': 'Gepost',
  'Read brain dump': 'Brainstorm lezen',
  'View': 'Bekijken',
  'Delete': 'Verwijderen',
  'Remove this topic?': 'Dit onderwerp verwijderen?',
  'Delete "{topic}"? This can\'t be undone.': '"{topic}" verwijderen? Dit kan niet ongedaan worden gemaakt.',
  'this script': 'dit script',
  'Your notes': 'Jouw notities',
  'Their brain dump': 'Hun brainstorm',
  'Hook: “{hook}”': 'Hook: “{hook}”',
  'Nothing written yet.': 'Nog niets geschreven.',
  'Close': 'Sluiten',
  'Copied ✓': 'Gekopieerd ✓',
  'Copy this link:': 'Kopieer deze link:',

  // Greetings (shared with the client-facing portal's own copy)
  'Good morning': 'Goedemorgen', 'Good afternoon': 'Goedemiddag', 'Good evening': 'Goedenavond',

  "You're editing {name}'s portal. Dashed fields are editable — {name} sees changes right away.":
    "Je bewerkt {name}'s portaal. Gestippelde velden zijn bewerkbaar — {name} ziet wijzigingen meteen."
};
