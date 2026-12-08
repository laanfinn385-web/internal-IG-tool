const PHASE_NAMES = { 1: 'Phase 1', 2: 'Phase 2', 3: 'Phase 3' };

function timeAgo(dateStr) {
  const diffMs = Math.max(0, Date.now() - new Date(dateStr).getTime());
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// ---------- Notification bell ----------

async function loadNotifications() {
  try {
    const data = await fetchJson('/api/notifications');
    renderNotifications(data.notifications || []);
    // igCooldownState/renderIgCooldownBanner live in app.js — piggybacking on
    // this call (already made everywhere on every view change) instead of a
    // second /api/notifications fetch just for the banner.
    igCooldownState = data.igCooldown || null;
    renderIgCooldownBanner();
  } catch (e) {
    console.error('Could not load notifications', e);
  }
}

const PLATFORM_LABELS = { instagram: 'Instagram', linkedin: 'LinkedIn', threads: 'Threads' };

// Sidebar "N follow-ups waiting" nudge card — driven by the same payload
// renderNotifications() already has, filtered to the two notification
// types that are actually outreach work (not reminders, not the IG
// cooldown/warmup nudges), since there's no separate "give me everything
// due" endpoint to back a dedicated Follow-ups nav screen.
function renderSidebarFollowupCard(notifications) {
  const workItems = notifications.filter(n => n.type === 'followup' || n.type === 'connections');
  const card = $('#sidebar-fu-card');
  if (workItems.length === 0) {
    card.classList.add('hidden');
  } else {
    const total = workItems.reduce((sum, n) => sum + (n.count || 0), 0);
    $('#sidebar-fu-card-sub').textContent = `${total} lead${total === 1 ? '' : 's'} across ${workItems.length} group${workItems.length === 1 ? '' : 's'}`;
    card.classList.remove('hidden');
  }
  // Home's goal-card link to the same data — stays visible either way
  // (just swaps to "No follow-ups due" at zero) rather than disappearing,
  // kept in sync here alongside the sidebar card since both come from this
  // one notifications payload.
  const total = workItems.reduce((sum, n) => sum + (n.count || 0), 0);
  $('#home-followups-due-text').textContent = total === 0 ? 'No follow-ups due' : `${total} follow-up${total === 1 ? '' : 's'} due`;
}

function renderNotifications(notifications) {
  const badge = $('#notif-badge');
  const backendBadge = $('#backend-notif-badge');
  const list = $('#notif-list');
  const empty = $('#notif-empty');
  renderSidebarFollowupCard(notifications);

  if (notifications.length === 0) {
    badge.classList.add('hidden');
    backendBadge.classList.add('hidden');
    list.innerHTML = '';
    empty.classList.remove('hidden');
    return;
  }

  badge.classList.remove('hidden');
  badge.textContent = notifications.length;
  backendBadge.classList.remove('hidden');
  backendBadge.textContent = notifications.length;
  empty.classList.add('hidden');
  list.innerHTML = notifications.map(n => {
    // Grouped notifications (followup/connections) aren't real records —
    // their bin dismisses the group (hides it until leads newly become due;
    // see POST /api/notifications/dismiss). Reminders are real records, so
    // theirs deletes outright.
    if (n.type === 'connections') {
      return `
        <div class="notif-row">
          <button type="button" class="notif-item" data-type="connections" data-platform="${n.platform}">
            <div class="notif-item-main">
              <span class="notif-item-phase">LinkedIn connections</span>
              <span class="notif-item-count">${n.count} lead${n.count === 1 ? '' : 's'} ready for a connection request</span>
            </div>
            <span class="notif-item-time">${timeAgo(n.earliestDue)}</span>
          </button>
          <button type="button" class="notif-item-delete" data-group-key="${n.groupKey}" title="Dismiss for now">🗑</button>
        </div>`;
    }
    if (n.type === 'ig_cooldown_ready') {
      // No delete/dismiss here (unlike everything else) — the paused session
      // is still sitting there either way, dismissing wouldn't accomplish
      // anything, so this is click-to-resume only.
      return `
        <div class="notif-row">
          <button type="button" class="notif-item" data-type="ig_cooldown_ready" data-saved-session-id="${n.savedSessionId}">
            <div class="notif-item-main">
              <span class="notif-item-phase">✅ Ready to continue</span>
              <span class="notif-item-count">The switch cooldown for @${escapeHtml(n.accountUsername || '')} is over</span>
            </div>
            <span class="notif-item-time">${timeAgo(n.earliestDue)}</span>
          </button>
        </div>`;
    }
    if (n.type === 'warmup_post') {
      // Warmup-only, one-click-to-complete — no separate view, no dismiss
      // (the only way it leaves the list is by actually being done).
      return `
        <div class="notif-row">
          <button type="button" class="notif-item" data-type="warmup_post" data-task-id="${n.taskId}">
            <div class="notif-item-main">
              <span class="notif-item-phase">📸 Post something today</span>
              <span class="notif-item-count">@${escapeHtml(n.accountUsername || '')} is warming up — click to check off</span>
            </div>
            <span class="notif-item-time">${timeAgo(n.earliestDue)}</span>
          </button>
        </div>`;
    }
    if (n.type === 'warmup_engage') {
      const minutes = Math.round(n.targetSeconds / 60);
      let progress = `~${minutes} min`;
      let label = 'Start scrolling session →';
      if (n.running) label = 'Resume →';
      else if (n.elapsedSeconds > 0) { progress = `${Math.floor(n.elapsedSeconds / 60)}m of ~${minutes}m done`; label = 'Continue →'; }
      return `
        <div class="notif-row">
          <button type="button" class="notif-item" data-type="warmup_engage" data-task-id="${n.taskId}">
            <div class="notif-item-main">
              <span class="notif-item-phase">📱 Scroll &amp; engage</span>
              <span class="notif-item-count">@${escapeHtml(n.accountUsername || '')} — ${progress} — ${label}</span>
            </div>
            <span class="notif-item-time">${timeAgo(n.earliestDue)}</span>
          </button>
        </div>`;
    }
    if (n.type === 'reminder') {
      // Linked reminders get an explicit "Take me to lead" action alongside
      // the usual "click the card to manage it in Settings" — the leadId
      // alone can't be trusted here (it survives the lead being soft-deleted,
      // at which point the server's LEFT JOIN nulls the rest out).
      const isLinked = n.leadId && (n.leadUsername || n.leadFullName);
      const gotoBtn = isLinked
        ? `<button type="button" class="notif-reminder-goto-btn" data-lead-search="${escapeHtml(leadDisplayName({ platform: n.leadPlatform, username: n.leadUsername, fullName: n.leadFullName }).replace(/^@/, ''))}">Take me to lead →</button>`
        : '';
      return `
        <div class="notif-row">
          <div class="notif-item" data-type="reminder" data-id="${n.id}">
            <div class="notif-item-main">
              <span class="notif-item-phase">🔔 Reminder</span>
              <span class="notif-item-count">${escapeHtml(n.text)}</span>
              ${gotoBtn}
            </div>
            <span class="notif-item-time">${timeAgo(n.earliestDue)}</span>
          </div>
          <button type="button" class="notif-item-delete" data-reminder-id="${n.id}" title="Delete reminder">🗑</button>
        </div>`;
    }
    const accountLabel = n.platform !== 'linkedin' && n.accountUsername ? ` — @${escapeHtml(n.accountUsername)}` : '';
    return `
      <div class="notif-row">
        <button type="button" class="notif-item" data-type="followup" data-phase="${n.phase}" data-platform="${n.platform}" data-account-id="${n.accountId || ''}">
          <div class="notif-item-main">
            <span class="notif-item-phase">${PLATFORM_LABELS[n.platform]} ${PHASE_NAMES[n.phase]}${accountLabel}</span>
            <span class="notif-item-count">${n.count} lead${n.count === 1 ? '' : 's'} to follow up with</span>
          </div>
          <span class="notif-item-time">${timeAgo(n.earliestDue)}</span>
        </button>
        <button type="button" class="notif-item-delete" data-group-key="${n.groupKey}" title="Dismiss for now">🗑</button>
      </div>`;
  }).join('');
}

$('#notif-list').addEventListener('click', async (e) => {
  const gotoBtn = e.target.closest('.notif-reminder-goto-btn');
  if (gotoBtn) {
    e.stopPropagation();
    $('#notif-dropdown').classList.add('hidden');
    showView('leads');
    leadsState.search = gotoBtn.dataset.leadSearch;
    $('#leads-search').value = leadsState.search;
    leadsState.page = 0;
    renderLeadsTable();
    return;
  }

  const deleteBtn = e.target.closest('.notif-item-delete');
  if (deleteBtn) {
    e.stopPropagation();
    deleteBtn.disabled = true;
    try {
      if (deleteBtn.dataset.groupKey) {
        await fetchJson('/api/notifications/dismiss', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ groupKey: deleteBtn.dataset.groupKey })
        });
      } else if (deleteBtn.dataset.reminderId) {
        await fetchJson(`/api/reminders/${deleteBtn.dataset.reminderId}`, { method: 'DELETE' });
      }
      loadNotifications();
    } catch (err) {
      alert(`Could not remove that notification: ${err.message}`);
      deleteBtn.disabled = false;
    }
    return;
  }

  const item = e.target.closest('.notif-item');
  if (!item) return;
  $('#notif-dropdown').classList.add('hidden');
  if (item.dataset.type === 'connections') {
    openConnectionSession();
  } else if (item.dataset.type === 'reminder') {
    showView('settings');
    const card = $('#settings-reminders-card');
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } else if (item.dataset.type === 'ig_cooldown_ready') {
    resumeIgCooldownSession(item.dataset.savedSessionId);
  } else if (item.dataset.type === 'warmup_post') {
    try {
      await fetchJson(`/api/warmup-tasks/${item.dataset.taskId}/complete`, { method: 'POST' });
      loadNotifications();
    } catch (err) {
      alert(`Could not mark as posted: ${err.message}`);
    }
  } else if (item.dataset.type === 'warmup_engage') {
    openWarmupEngageSession(item.dataset.taskId);
  } else {
    openFollowupSession(Number(item.dataset.phase), item.dataset.platform, item.dataset.accountId || null);
  }
});

$('#notif-add-reminder-btn').addEventListener('click', () => {
  $('#notif-dropdown').classList.add('hidden');
  showView('settings');
  const card = $('#settings-reminders-card');
  if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  $('#reminder-text').focus();
});

// position: fixed on #notif-dropdown (style.css) needs explicit px
// coordinates — computed fresh on every open, same reasoning as
// positionProfileSwitcherDropdown() in app.js (sidebar width/bell position
// differ between expanded/collapsed).
// anchorEl defaults to the standard sidebar's bell — the Backend
// sidebar's own "Follow-ups" nav button (hidden entirely along with the
// rest of #sidebar for a client-account profile) passes itself instead,
// so the same dropdown/notification-driven follow-up picker works
// unchanged from either shell.
function positionNotifDropdown(anchorEl) {
  const bellBox = (anchorEl || $('#notif-bell')).getBoundingClientRect();
  const dropdown = $('#notif-dropdown');
  dropdown.style.left = `${bellBox.right + 16}px`;
  dropdown.style.bottom = `${window.innerHeight - bellBox.bottom}px`;
}

function openNotifDropdown(anchorEl) {
  positionNotifDropdown(anchorEl);
  $('#notif-dropdown').classList.remove('hidden');
}

$('#notif-bell').addEventListener('click', (e) => {
  e.stopPropagation();
  const isHidden = $('#notif-dropdown').classList.contains('hidden');
  if (isHidden) openNotifDropdown();
  else $('#notif-dropdown').classList.add('hidden');
});
$('#backend-notif-bell').addEventListener('click', (e) => {
  e.stopPropagation();
  const isHidden = $('#notif-dropdown').classList.contains('hidden');
  if (isHidden) openNotifDropdown(e.currentTarget);
  else $('#notif-dropdown').classList.add('hidden');
});
// #notif-dropdown itself lives outside both sidebars now (see
// index.html — same display:none-ancestor reasoning as the profile/
// client switcher dropdowns in app.js), so a click landing inside the
// open panel needs its own explicit check here too.
document.addEventListener('click', (e) => {
  if (!e.target.closest('.notif-wrap') && !e.target.closest('#backend-notif-bell') && !e.target.closest('#notif-dropdown')) {
    $('#notif-dropdown').classList.add('hidden');
  }
});
$('#sidebar-fu-card-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  openNotifDropdown();
});
$('#home-followups-due-link').addEventListener('click', (e) => {
  e.preventDefault();
  e.stopPropagation();
  openNotifDropdown();
});

// ---------- Follow-up session ----------

const followupState = { phase: null, platform: 'instagram', accountId: null, leads: [], selectedId: null, trueDueCount: 0, cap: null };

async function openFollowupSession(phase, platform, accountId = null) {
  followupState.phase = phase;
  followupState.platform = platform === 'linkedin' || platform === 'threads' ? platform : 'instagram';
  followupState.accountId = followupState.platform !== 'linkedin' ? accountId : null;
  $('#followup-title').textContent = `${PLATFORM_LABELS[followupState.platform]} ${PHASE_NAMES[phase]} Follow-ups`;
  $('#followup-queue').innerHTML = '<p class="muted" style="padding:14px;">Loading…</p>';
  $('#followup-sub').textContent = '';
  $('#followup-cap-row').classList.add('hidden');
  $('#followup-empty').classList.add('hidden');
  $('#followup-split').classList.remove('hidden');
  showView('followup');
  try {
    await loadFollowupQueueFromServer();
  } catch (e) {
    $('#followup-queue').innerHTML = `<p class="import-error" style="padding:14px;">Could not load follow-ups: ${escapeHtml(e.message)}</p>`;
  }
}

// Re-fetches the due list (and the current cap) for whatever's in
// followupState right now — called on open, and again after the user
// changes the "sending today" cap so the queue immediately reflects it.
async function loadFollowupQueueFromServer() {
  const { phase, accountId } = followupState;
  const accountParam = accountId ? `&accountId=${encodeURIComponent(accountId)}` : '';
  const data = await fetchJson(`/api/followups/due?phase=${phase}&platform=${followupState.platform}${accountParam}`);
  followupState.leads = data.leads || [];
  followupState.trueDueCount = data.trueDueCount || 0;
  followupState.cap = data.cap;
  followupState.selectedId = followupState.leads[0] ? followupState.leads[0].id : null;
  // The notification that opened this session was already scoped to one
  // account (that's how it knew "8 leads to follow up with" in the first
  // place) — surfacing the username here is the "auto-select the right
  // account" requirement, since there's no separate picker step to skip.
  $('#followup-sub').textContent = data.accountUsername ? `Sending as @${data.accountUsername}` : '';
  renderFollowupCapRow();
  renderFollowupQueue();
  autoRenderFollowupVideos();
}

// Phase 1's first follow-up step can carry its own personalized video (see
// the Messaging sequence setting "Phase 1's first follow-up also gets a
// personalized video") — rendered automatically for the whole batch as soon
// as the queue loads, same "no button to click" idea as everywhere else in
// this feature, just without the cold session's dedicated preload screen
// (a follow-up queue is a much smaller, already-loaded batch, so a fire-
// and-forget render per lead with an inline "Rendering…" status is enough).
async function autoRenderFollowupVideos() {
  const targets = followupState.leads.filter(l =>
    l.followupVideoEnabled && !l.followupVideoUrl && l.followupVideoStatus !== 'rendering'
  );
  targets.forEach(renderFollowupVideoForLead);
}

// nameOverride is set when the user edits the name field and clicks
// Regenerate — the initial automatic render (autoRenderFollowupVideos)
// calls this with no override, same auto-detected-name fallback the
// cold-session video uses.
async function renderFollowupVideoForLead(lead, nameOverride) {
  // buildPlaceholders is defined in app.js — shared global scope, same
  // reuse the cold-session video naming already relies on.
  const name = (nameOverride || buildPlaceholders(lead).naam || '').trim();
  lead.followupVideoStatus = 'rendering';
  lead.followupVideoError = null;
  if (lead.id === followupState.selectedId) renderFollowupDetail();
  if (!name) {
    lead.followupVideoStatus = 'error';
    lead.followupVideoError = 'No name to put in the video.';
    if (lead.id === followupState.selectedId) renderFollowupDetail();
    return;
  }
  try {
    const data = await fetchJson(`/api/leads/${lead.id}/render-followup-video`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name })
    }, 280000);
    if (data.discarded) {
      // Step 1 was already sent, or the lead moved on, while this render
      // was in flight — the server already deleted the blob rather than
      // leave it orphaned. Nothing to show here.
      lead.followupVideoUrl = null;
      lead.followupVideoStatus = null;
      lead.followupVideoError = null;
    } else {
      lead.followupVideoUrl = data.url;
      lead.followupVideoStatus = 'done';
      lead.followupVideoError = null;
      lead.followupVideoName = name;
      lead._videoNameDraft = name;
    }
  } catch (e) {
    lead.followupVideoStatus = 'error';
    lead.followupVideoError = e.message;
  }
  if (lead.id === followupState.selectedId) renderFollowupDetail();
}

$('#followup-detail-video-name').addEventListener('input', () => {
  const lead = currentFollowupLead();
  if (!lead) return;
  lead._videoNameDraft = $('#followup-detail-video-name').value;
});

$('#followup-detail-video-regenerate-btn').addEventListener('click', () => {
  const lead = currentFollowupLead();
  if (!lead) return;
  const name = ($('#followup-detail-video-name').value || '').trim();
  if (!name) { alert('Enter a name to use in the video.'); return; }
  renderFollowupVideoForLead(lead, name);
});

// The "how many of today's due follow-ups will you actually send" control
// — only applies to Instagram/Threads (accountId set); LinkedIn has no
// account/daily-limit concept for a cap to free up capacity against.
function renderFollowupCapRow() {
  const row = $('#followup-cap-row');
  if (!followupState.accountId) { row.classList.add('hidden'); return; }
  row.classList.remove('hidden');
  const { trueDueCount, cap } = followupState;
  $('#followup-cap-note').textContent = `${trueDueCount} due today`;
  $('#followup-cap-input').value = cap != null ? cap : trueDueCount;
}

$('#followup-cap-save-btn').addEventListener('click', async () => {
  const raw = Number($('#followup-cap-input').value);
  if (!Number.isFinite(raw) || raw < 0) { alert('Enter a valid number (0 or more).'); return; }
  const cap = Math.round(raw);
  const btn = $('#followup-cap-save-btn');
  btn.disabled = true;
  try {
    await fetchJson('/api/followups/cap', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: followupState.accountId, phase: followupState.phase, cap })
    });
    await loadFollowupQueueFromServer();
    // The account's freed-up/reserved capacity changed — every "pick an
    // account" picker reads from this cache, same refresh the enabled-
    // toggle and account edits already force elsewhere.
    await loadIgAccounts(true);
  } catch (e) {
    alert(`Could not update today's follow-up count: ${e.message}`);
  } finally {
    btn.disabled = false;
  }
});

// LinkedIn's connection-request session — notification-driven only, uses the
// same simple swipeable session view as engagement sessions (see app.js).
async function openConnectionSession() {
  try {
    const data = await fetchJson('/api/linkedin/connections/due');
    const leads = data.leads || [];
    if (leads.length === 0) {
      alert('No LinkedIn connection requests due right now.');
      loadNotifications();
      return;
    }
    beginSessionWithLeads(leads.map(l => ({ ...l, platform: 'linkedin' })), { kind: 'li_connection' });
  } catch (e) {
    alert(`Could not load due connection requests: ${e.message}`);
  }
}

function followupQueueRowHtml(lead) {
  const name = leadDisplayName(lead);
  const sub = lead.type !== 'text' ? `🎬 ${lead.type}` : `Step ${lead.step}`;
  const selected = lead.id === followupState.selectedId;
  return `
    <button type="button" class="followup-queue-row${selected ? ' selected' : ''}" data-id="${lead.id}">
      <span class="followup-queue-avatar" style="background:${toneForId(lead.id)}">${escapeHtml(initialsFor(name))}</span>
      <span class="followup-queue-text">
        <span class="followup-queue-name">${escapeHtml(name)}</span>
        <span class="followup-queue-sub">${escapeHtml(sub)}</span>
      </span>
    </button>`;
}

function currentFollowupLead() {
  return followupState.leads.find(l => l.id === followupState.selectedId) || null;
}

function renderFollowupQueue() {
  const queue = $('#followup-queue');
  const n = followupState.leads.length;
  $('#followup-sub').textContent = n === 0
    ? ''
    : `${n} lead${n === 1 ? '' : 's'} — pick one from the queue, copy or open the DM, then mark it Sent, note they replied, or delete the lead.`;

  if (n === 0) {
    $('#followup-split').classList.add('hidden');
    $('#followup-empty').classList.remove('hidden');
    return;
  }
  $('#followup-empty').classList.add('hidden');
  $('#followup-split').classList.remove('hidden');
  queue.innerHTML = followupState.leads.map(followupQueueRowHtml).join('');
  renderFollowupDetail();
}

function renderFollowupDetail() {
  const lead = currentFollowupLead();
  const detail = $('#followup-detail');
  if (!lead) { detail.classList.add('hidden'); return; }
  detail.classList.remove('hidden');
  const name = leadDisplayName(lead);
  $('#followup-detail-avatar').textContent = initialsFor(name);
  $('#followup-detail-avatar').style.background = toneForId(lead.id);
  $('#followup-detail-name').textContent = name;
  $('#followup-detail-context').textContent = lead.accountUsername ? `Sending as @${lead.accountUsername}` : '';
  $('#followup-detail-step').textContent = `Step ${lead.step}`;
  // The message accompanying a media step is optional ("sent alongside the
  // media"), so a GIF/meme step can have no message at all — falls back to
  // a short instruction line so there's always something to read/copy.
  const text = lead.message || (lead.type !== 'text' ? `Send a ${lead.type}: ${lead.mediaNote || ''}` : '');
  $('#followup-detail-message').value = text;
  $('#followup-detail-open-link').href = leadDmUrl(lead);
  $('#followup-detail-replied-btn').classList.toggle('hidden', lead.platform === 'linkedin');
  renderFollowupVideoCard(lead);
}

function renderFollowupVideoCard(lead) {
  const card = $('#followup-detail-video-card');
  if (!lead.followupVideoEnabled) { card.classList.add('hidden'); return; }
  card.classList.remove('hidden');
  const statusEl = $('#followup-detail-video-status');
  const preview = $('#followup-detail-video-preview');
  const downloadLink = $('#followup-detail-video-download-link');
  const nameInput = $('#followup-detail-video-name');
  const regenBtn = $('#followup-detail-video-regenerate-btn');

  // Seed the editable name once per lead (first time its card is shown) —
  // same "don't clobber an in-progress edit on re-render" rule the cold-
  // session video card uses for its own name field.
  if (lead._videoNameDraft == null) {
    lead._videoNameDraft = lead.followupVideoName || (buildPlaceholders(lead).naam || '');
  }
  nameInput.value = lead._videoNameDraft;

  statusEl.classList.remove('is-error');
  if (lead.followupVideoStatus === 'rendering') {
    statusEl.textContent = 'Rendering…';
    regenBtn.disabled = true;
  } else if (lead.followupVideoStatus === 'error') {
    statusEl.textContent = `Render failed: ${lead.followupVideoError || 'unknown error'}`;
    statusEl.classList.add('is-error');
    regenBtn.disabled = false;
  } else if (lead.followupVideoUrl) {
    statusEl.textContent = 'Ready.';
    regenBtn.disabled = false;
  } else {
    statusEl.textContent = 'Not generated yet.';
    regenBtn.disabled = false;
  }
  regenBtn.textContent = lead.followupVideoUrl ? '🎬 Regenerate' : '🎬 Generate';

  if (lead.followupVideoUrl) {
    preview.src = lead.followupVideoUrl;
    preview.classList.remove('hidden');
    downloadLink.href = lead.followupVideoUrl;
    downloadLink.classList.remove('hidden');
  } else {
    preview.removeAttribute('src');
    preview.classList.add('hidden');
    downloadLink.classList.add('hidden');
  }
}

function advanceFollowupQueueAfter(id) {
  const idx = followupState.leads.findIndex(l => l.id === id);
  followupState.leads = followupState.leads.filter(l => l.id !== id);
  if (followupState.selectedId === id) {
    const next = followupState.leads[idx] || followupState.leads[idx - 1] || null;
    followupState.selectedId = next ? next.id : null;
  }
  renderFollowupQueue();
}

$('#followup-queue').addEventListener('click', (e) => {
  const row = e.target.closest('.followup-queue-row');
  if (!row) return;
  followupState.selectedId = row.dataset.id;
  renderFollowupQueue();
});

$('#followup-detail-copy-btn').addEventListener('click', () => {
  const lead = currentFollowupLead();
  if (!lead) return;
  navigator.clipboard.writeText($('#followup-detail-message').value)
    .then(() => {
      const btn = $('#followup-detail-copy-btn');
      const original = btn.textContent;
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = original; }, 900);
    })
    .catch(err => console.error('Clipboard write failed', err));
});

$('#followup-detail-open-link').addEventListener('click', () => {
  // Same "start the copy before the new tab steals focus" ordering as the
  // copy button alone — the link's own default navigation already opens
  // the tab, this just also fires off the clipboard write first.
  const text = $('#followup-detail-message').value;
  if (text) navigator.clipboard.writeText(text).catch(() => {});
});

$('#followup-detail-done-btn').addEventListener('click', async () => {
  const lead = currentFollowupLead();
  if (!lead) return;
  const btn = $('#followup-detail-done-btn');
  btn.disabled = true;
  try {
    const result = await fetchJson(`/api/leads/${lead.id}/followup-sent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phase: lead.phase, step: lead.step, message: $('#followup-detail-message').value || '' })
    });
    advanceFollowupQueueAfter(lead.id);
    loadNotifications();
    // Warn, don't block — the real prevention already happened up front
    // via effectiveRemainingForNewSends when the session was started.
    if (result.accountTodaySentCount != null && result.accountTodaySentCount >= result.accountDailyLimit) {
      const account = findIgAccount(result.accountId);
      const username = account ? account.username : 'This account';
      alert(`⚠️ @${username} is now over its daily limit (${result.accountTodaySentCount}/${result.accountDailyLimit}) — no action needed, just a heads up.`);
    }
    // A follow-up DM is a real Instagram send just like a cold one — it
    // counts toward the same pacing clock (recordIgSendForPacing, shared
    // with decide()), so working through a pile of follow-ups gets the
    // same "take a break" interruption a normal session would.
    if (lead.platform === 'instagram' && lead.accountId && recordIgSendForPacing(lead.accountId)) {
      state.pacingBreakSource = 'followups';
      showSendPacingBreak();
      return;
    }
  } catch (err) {
    alert(`Could not mark as sent: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

$('#followup-detail-replied-btn').addEventListener('click', async () => {
  const lead = currentFollowupLead();
  if (!lead) return;
  const btn = $('#followup-detail-replied-btn');
  btn.disabled = true;
  try {
    // Same "ask once, on first entry" sentiment prompt as the Leads table's
    // stage dropdown (leads.js updateLeadField) — this button is just a
    // shortcut for the same stage move, so it fires the same reply event.
    const targetInfo = stageInfo('in_conversation');
    const firesReplyEvent = !!(targetInfo && ((targetInfo.registerPositiveReply && !lead.everPositiveReply) || (targetInfo.registerReply && !lead.everReply)));
    const sentiment = firesReplyEvent ? await promptForReplySentiment() : null;
    await fetchJson(`/api/leads/${lead.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stage: 'in_conversation', ...(sentiment ? { sentiment } : {}) })
    });
    advanceFollowupQueueAfter(lead.id);
    loadNotifications();
  } catch (err) {
    alert(`Could not update stage: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

$('#followup-detail-skip-btn').addEventListener('click', () => {
  const lead = currentFollowupLead();
  if (!lead) return;
  // deleteLeads() defers its actual server-side call by ~300ms for the row
  // fade-out, so refreshing notifications right away would read stale
  // pre-delete state and leave the bell badge wrong until the next
  // unrelated reload. deleteLeads() returns a promise that resolves after
  // the real delete completes, so await that instead.
  deleteLeads([lead.id]).then(() => loadNotifications());
  advanceFollowupQueueAfter(lead.id);
});

$('#followup-back-btn').addEventListener('click', () => showView('home'));
$('#followup-done-btn').addEventListener('click', () => showView('home'));

// ---------- Settings ----------

// followups here are LinkedIn's only — Instagram's own follow-up sequence
// now lives per Messaging sequence (see loadMessageSequences() below).
const settingsState = { followups: [], phase: 1, reminders: [], accounts: [], formats: [], formatEditingId: null };

// Client accounts only ever use Instagram (per the user's own explicit
// confirmation — "client accounts never use LinkedIn") — hides every
// LinkedIn-specific setting on this shared page for them (the LinkedIn
// follow-up sequence/opener, the platform toggle, the daily-goal field,
// views-threshold/connection-delay in General), while leaving every one
// of them exactly as before on a regular (non-client) profile. Also
// shows/hides the client-only portal-language switch, the mirror case.
function applyClientAccountSettingsVisibility() {
  const ws = activeWorkspace();
  const isClient = !!(ws && ws.isClientAccount);
  $('#settings-linkedin-opener-card').classList.toggle('hidden', isClient);
  $('#settings-linkedin-followups-card').classList.toggle('hidden', isClient);
  $('#settings-nav-linkedin-followups-link').classList.toggle('hidden', isClient);
  $('#profile-settings-linkedin-field').classList.toggle('hidden', isClient);
  $('#settings-daily-goal-linkedin-field').classList.toggle('hidden', isClient);
  $('#settings-views-threshold-field').classList.toggle('hidden', isClient);
  $('#settings-connection-delay-field').classList.toggle('hidden', isClient);
  $('#settings-client-language-field').classList.toggle('hidden', !isClient);
  $('#settings-client-scripts-field').classList.toggle('hidden', !isClient);
  $('#settings-formats-card').classList.toggle('hidden', !isClient);
  $('#settings-nav-formats-link').classList.toggle('hidden', !isClient);
  if (isClient) {
    const firstName = ws.clientFirstName || ws.name;
    $('#settings-client-language-sub').textContent = `Which language ${firstName}'s portal shows to them.`;
  }
}

async function loadClientPortalLanguageSetting() {
  const ws = activeWorkspace();
  if (!ws || !ws.isClientAccount) return;
  try {
    const { profile } = await fetchJson('/api/client/profile');
    $all('#settings-client-language-tabs .range-tab').forEach(b => b.classList.toggle('active', b.dataset.lang === (profile.clientPortalLanguage || 'en')));
    $('#settings-client-scripts-enabled').checked = profile.clientScriptsEnabled !== false;
  } catch (e) {
    console.error('Could not load client portal language', e);
  }
}

$('#settings-client-scripts-enabled').addEventListener('change', async (e) => {
  try {
    await fetchJson('/api/client/profile', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientScriptsEnabled: e.target.checked }) });
  } catch (err) {
    e.target.checked = !e.target.checked;
    alert(`Could not save: ${err.message}`);
  }
});

$('#settings-client-language-tabs').addEventListener('click', async (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  const lang = btn.dataset.lang;
  $all('#settings-client-language-tabs .range-tab').forEach(b => b.classList.toggle('active', b === btn));
  try {
    await fetchJson('/api/client/profile', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientPortalLanguage: lang }) });
  } catch (err) {
    alert(`Could not save: ${err.message}`);
  }
});

// ---------- Script formats (client-account Settings only) ----------
// Global data (shared across every client portal), not per-workspace, but
// only editable from a client-account workspace's Settings — same gate as
// everything else script/scripting-related in this file. Every save goes
// through POST/PATCH /api/client/formats, which rejects anything missing a
// complete, same-length Dutch translation (server.js) — this UI always
// submits both languages together in one request so that's never a
// surprise at save time.

async function loadSettingsFormats() {
  const ws = activeWorkspace();
  if (!ws || !ws.isClientAccount) return;
  try {
    const { formats } = await fetchJson('/api/client/formats');
    settingsState.formats = formats;
    settingsState.formatEditingId = null;
    renderSettingsFormats();
  } catch (e) {
    console.error('Could not load script formats', e);
  }
}

function emptyFormatDraft() {
  return { id: null, name: '', description: '', structure: [], nameNl: '', descriptionNl: '', structureNl: [] };
}

function renderSettingsFormats() {
  const list = $('#settings-formats-list');
  if (!list) return;
  const editingId = settingsState.formatEditingId;
  list.innerHTML = settingsState.formats.map(f => (editingId === f.id ? formatEditorHtml(f) : formatRowHtml(f))).join('')
    + (editingId === 'new' ? formatEditorHtml(emptyFormatDraft()) : '');
  $all('#settings-formats-list textarea.auto-resize').forEach(autoResizeTextarea);
}

function formatRowHtml(f) {
  return `
    <div class="settings-format-row" data-id="${f.id}">
      <div class="settings-format-row-main">
        <span class="settings-format-row-name">${escapeHtml(f.name)} <span class="muted">— ${escapeHtml(f.nameNl)}</span></span>
        <span class="muted">${f.structure.length} beat${f.structure.length === 1 ? '' : 's'}</span>
      </div>
      <div class="settings-format-row-actions">
        <button type="button" class="btn-secondary settings-format-edit-btn" data-id="${f.id}">Edit</button>
        <button type="button" class="btn-danger-outline settings-format-delete-btn" data-id="${f.id}">Delete</button>
      </div>
    </div>`;
}

function formatEditorHtml(f) {
  const idAttr = f.id || '';
  return `
    <div class="settings-format-editor" data-id="${idAttr}">
      <div class="settings-format-editor-col">
        <span class="settings-format-editor-lang">English</span>
        <label>Name
          <input type="text" class="settings-format-field" data-field="name" value="${escapeHtml(f.name)}">
        </label>
        <label>Description
          <input type="text" class="settings-format-field" data-field="description" value="${escapeHtml(f.description)}">
        </label>
        <label>Beats (one per line, e.g. "HOOK — ...")
          <textarea class="settings-format-field auto-resize" data-field="structure" rows="6">${escapeHtml(f.structure.join('\n'))}</textarea>
        </label>
      </div>
      <div class="settings-format-editor-col">
        <span class="settings-format-editor-lang">Dutch</span>
        <label>Name
          <input type="text" class="settings-format-field" data-field="nameNl" value="${escapeHtml(f.nameNl)}">
        </label>
        <label>Description
          <input type="text" class="settings-format-field" data-field="descriptionNl" value="${escapeHtml(f.descriptionNl)}">
        </label>
        <label>Beats (same number of lines, same order as English)
          <textarea class="settings-format-field auto-resize" data-field="structureNl" rows="6">${escapeHtml(f.structureNl.join('\n'))}</textarea>
        </label>
      </div>
      <p class="muted settings-format-error hidden"></p>
      <div class="modal-actions">
        <button type="button" class="btn-secondary settings-format-cancel-btn">Cancel</button>
        <button type="button" class="btn-primary settings-format-save-btn" data-id="${idAttr}">Save</button>
      </div>
    </div>`;
}

function readFormatEditorFields(editorEl) {
  const get = (field) => editorEl.querySelector(`[data-field="${field}"]`).value;
  const beats = (text) => text.split('\n').map(l => l.trim()).filter(Boolean);
  return {
    name: get('name').trim(),
    description: get('description').trim(),
    structure: beats(get('structure')),
    nameNl: get('nameNl').trim(),
    descriptionNl: get('descriptionNl').trim(),
    structureNl: beats(get('structureNl'))
  };
}

$('#settings-add-format-btn').addEventListener('click', () => {
  settingsState.formatEditingId = 'new';
  renderSettingsFormats();
  const editor = $('.settings-format-editor[data-id=""]');
  if (editor) editor.scrollIntoView({ behavior: 'smooth', block: 'center' });
});

$('#settings-formats-list').addEventListener('click', async (e) => {
  const editBtn = e.target.closest('.settings-format-edit-btn');
  if (editBtn) { settingsState.formatEditingId = editBtn.dataset.id; renderSettingsFormats(); return; }

  const cancelBtn = e.target.closest('.settings-format-cancel-btn');
  if (cancelBtn) { settingsState.formatEditingId = null; renderSettingsFormats(); return; }

  const deleteBtn = e.target.closest('.settings-format-delete-btn');
  if (deleteBtn) {
    const id = deleteBtn.dataset.id;
    const f = settingsState.formats.find(x => x.id === id);
    if (!confirm(`Delete "${f ? f.name : 'this format'}"? Clients will no longer be able to pick it.`)) return;
    try {
      await fetchJson(`/api/client/formats/${id}`, { method: 'DELETE' });
      settingsState.formats = settingsState.formats.filter(x => x.id !== id);
      renderSettingsFormats();
    } catch (err) {
      alert(`Could not delete: ${err.message}`);
    }
    return;
  }

  const saveBtn = e.target.closest('.settings-format-save-btn');
  if (saveBtn) {
    const editorEl = saveBtn.closest('.settings-format-editor');
    const errorEl = editorEl.querySelector('.settings-format-error');
    const fields = readFormatEditorFields(editorEl);
    const isNew = !saveBtn.dataset.id;
    errorEl.classList.add('hidden');
    saveBtn.disabled = true;
    try {
      if (isNew) {
        const { id } = await fetchJson('/api/client/formats', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields) });
        settingsState.formats.push({ ...fields, id, position: settingsState.formats.length });
      } else {
        await fetchJson(`/api/client/formats/${saveBtn.dataset.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields) });
        const row = settingsState.formats.find(x => x.id === saveBtn.dataset.id);
        if (row) Object.assign(row, fields);
      }
      settingsState.formatEditingId = null;
      renderSettingsFormats();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.classList.remove('hidden');
      saveBtn.disabled = false;
    }
    return;
  }
});

$('#settings-formats-list').addEventListener('input', (e) => {
  if (e.target.classList.contains('auto-resize')) autoResizeTextarea(e.target);
});

async function loadSettingsPage() {
  renderProfileSettingsCard();
  applyClientAccountSettingsVisibility();
  loadClientPortalLanguageSetting();
  loadSettingsFormats();
  try {
    const [fuData, appData, , , templatesData] = await Promise.all([
      fetchJson('/api/settings/followups?platform=linkedin'),
      fetchJson('/api/settings/app'),
      loadReminders(),
      loadAccounts(),
      // TEMPLATES_LINKEDIN (app.js/templates.js) only keeps each part's
      // *rendered* text (placeholders already substituted away) — fetched
      // separately here for the raw, still-has-{naam}-in-it text this box
      // needs to edit.
      fetchJson('/api/settings/templates?platform=linkedin')
    ]);
    settingsState.followups = fuData.followups || [];
    const openerTemplate = (templatesData.templates || [])[0];
    const openerPart = openerTemplate && openerTemplate.parts.opener[0];
    $('#settings-linkedin-opener-text').value = openerPart ? openerPart.text : '';
    autoResizeTextarea($('#settings-linkedin-opener-text'));
    $('#settings-calendar-link').value = (appData.settings && appData.settings.calendar_link) || '';
    $('#settings-views-threshold').value = (appData.settings && appData.settings.views_threshold) || 1000;
    $('#settings-connection-delay').value = (appData.settings && appData.settings.linkedin_connection_delay_days) ?? 2;
    $('#settings-followup-due-hour').value = (appData.settings && appData.settings.followup_due_hour) ?? 4;
    $('#settings-daily-goal-instagram').value = (appData.settings && appData.settings.daily_goal_instagram) || 0;
    $('#settings-daily-goal-linkedin').value = (appData.settings && appData.settings.daily_goal_linkedin) || 0;
    $('#settings-daily-goal-instagram-sync').checked = !!(appData.settings && appData.settings.daily_goal_instagram_sync === 'true');
    applyDailyGoalSyncState();
    renderSettingsFollowups();
  } catch (e) {
    alert(`Could not load settings: ${e.message}`);
  }
}

$('#settings-linkedin-opener-text').addEventListener('input', (e) => autoResizeTextarea(e.target));

$('#settings-linkedin-opener-save-btn').addEventListener('click', async () => {
  const text = $('#settings-linkedin-opener-text').value.trim();
  const errorEl = $('#settings-linkedin-opener-error');
  errorEl.style.display = 'none';
  if (!text) {
    errorEl.textContent = 'Message text is required.';
    errorEl.style.display = 'block';
    return;
  }
  const btn = $('#settings-linkedin-opener-save-btn');
  btn.disabled = true;
  try {
    await fetchJson('/api/settings/templates/linkedin-opener', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text })
    });
    // Refresh the live-session cache so the new wording is actually what
    // gets sent right away, not just what's shown here until next reload.
    await loadTemplatesFromServer('linkedin');
  } catch (err) {
    errorEl.textContent = `Could not save: ${err.message}`;
    errorEl.style.display = 'block';
  } finally {
    btn.disabled = false;
  }
});

// ---------- Settings: Profile card (the active workspace's own name,
// picture, and platform toggles — workspacePhotoHtml/activeWorkspace/
// setActiveWorkspaceId/fileToBase64 all defined in app.js, callable here
// since every public/*.js file shares one global scope) ----------
let pendingProfileSettingsImageUrl = null;

function renderProfileSettingsCard() {
  const ws = activeWorkspace();
  if (!ws) return;
  $('#settings-nav-title').textContent = `${ws.name}'s profile`;
  $('#profile-settings-avatar').innerHTML = workspacePhotoHtml(ws);
  $('#profile-settings-name').value = ws.name;
  $('#profile-settings-instagram').checked = ws.instagramEnabled;
  $('#profile-settings-linkedin').checked = ws.linkedinEnabled;
  $('#profile-settings-image').value = '';
  $('#profile-settings-image-status').classList.add('hidden');
  $('#profile-settings-error').classList.add('hidden');
  pendingProfileSettingsImageUrl = null;
}

$('#profile-settings-image').addEventListener('change', async () => {
  const file = $('#profile-settings-image').files[0];
  const statusEl = $('#profile-settings-image-status');
  if (!file) return;
  statusEl.textContent = 'Uploading…';
  statusEl.classList.remove('hidden');
  try {
    const imageBase64 = await fileToBase64(file);
    const data = await fetchJson('/api/workspaces/upload-image', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64, contentType: file.type })
    });
    pendingProfileSettingsImageUrl = data.url;
    statusEl.textContent = '✓ Uploaded';
  } catch (e) {
    pendingProfileSettingsImageUrl = null;
    statusEl.textContent = `Could not upload (${e.message})`;
  }
});

$('#profile-settings-save-btn').addEventListener('click', async () => {
  const ws = activeWorkspace();
  if (!ws) return;
  const name = $('#profile-settings-name').value.trim();
  const errorEl = $('#profile-settings-error');
  if (!name) {
    errorEl.textContent = 'A name is required.';
    errorEl.classList.remove('hidden');
    return;
  }
  const instagramEnabled = $('#profile-settings-instagram').checked;
  const linkedinEnabled = $('#profile-settings-linkedin').checked;
  if (!instagramEnabled && !linkedinEnabled) {
    errorEl.textContent = 'Select at least one platform.';
    errorEl.classList.remove('hidden');
    return;
  }
  const btn = $('#profile-settings-save-btn');
  btn.disabled = true;
  try {
    const body = { name, instagramEnabled, linkedinEnabled };
    if (pendingProfileSettingsImageUrl) body.pictureUrl = pendingProfileSettingsImageUrl;
    await fetchJson(`/api/workspaces/${ws.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    // The switcher's display and every platform-visibility check both need
    // this profile's fresh fields — simplest is the same full reload every
    // other workspace-affecting action already uses.
    location.reload();
  } catch (e) {
    btn.disabled = false;
    errorEl.textContent = `Could not save: ${e.message}`;
    errorEl.classList.remove('hidden');
  }
});

$('#profile-settings-archive-btn').addEventListener('click', async () => {
  const ws = activeWorkspace();
  if (!ws) return;
  if (!confirm(`Archive "${ws.name}"? Its leads/accounts/sequences stay intact but you won't be able to switch to it anymore.`)) return;
  const btn = $('#profile-settings-archive-btn');
  btn.disabled = true;
  try {
    await fetchJson(`/api/workspaces/${ws.id}`, { method: 'DELETE' });
    // Switch to whatever's left before reloading, so the app doesn't come
    // back up still pointed at the profile that was just archived.
    const remaining = workspacesCache.filter(w => w.id !== ws.id);
    if (remaining.length > 0) setActiveWorkspaceId(remaining[0].id);
    location.reload();
  } catch (e) {
    btn.disabled = false;
    alert(`Could not archive this profile: ${e.message}`);
  }
});

$('#settings-phase-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-phase]');
  if (!btn) return;
  $all('#settings-phase-tabs button').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  settingsState.phase = Number(btn.dataset.phase);
  renderSettingsFollowups();
});

function renderSettingsFollowups() {
  const wrap = $('#settings-followups');
  const steps = settingsState.followups
    .filter(f => f.phase === settingsState.phase)
    .sort((a, b) => a.step - b.step);

  wrap.innerHTML = steps.map(s => `
    <div class="settings-followup-item">
      <div class="settings-followup-head">
        <span class="settings-followup-step">Step ${s.step}</span>
        <label class="settings-followup-day">Day
          <input type="number" min="0" value="${s.dayOffset}" data-phase="${s.phase}" data-step="${s.step}" data-field="dayOffset">
        </label>
        <label class="settings-followup-type">Type
          <select data-phase="${s.phase}" data-step="${s.step}" data-field="type">
            <option value="text"${s.type === 'text' ? ' selected' : ''}>Text</option>
            <option value="gif"${s.type === 'gif' ? ' selected' : ''}>GIF</option>
            <option value="meme"${s.type === 'meme' ? ' selected' : ''}>Meme</option>
          </select>
        </label>
      </div>
      ${s.type !== 'text' ? `<label>Media description
        <input type="text" value="${escapeHtml(s.mediaNote || '')}" data-phase="${s.phase}" data-step="${s.step}" data-field="mediaNote" placeholder="What GIF/meme to send">
      </label>` : ''}
      ${s.message ? `<p class="muted settings-followup-composed-note">Wording is composed automatically from several phrasings for this step.</p>` : ''}
    </div>
  `).join('');
  $all('#settings-followups textarea.auto-resize').forEach(autoResizeTextarea);
}

$('#settings-followups').addEventListener('change', async (e) => {
  const { phase, step, field } = e.target.dataset;
  if (!phase || !step || !field) return;
  const entry = settingsState.followups.find(f => f.phase === Number(phase) && f.step === Number(step));
  const previousValue = entry ? entry[field] : undefined;
  if (entry) entry[field] = e.target.value;
  try {
    await fetchJson(`/api/settings/followups/${phase}/${step}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [field]: e.target.value, platform: 'linkedin' })
    });
    if (field === 'type') renderSettingsFollowups();
  } catch (err) {
    // Revert the optimistic in-memory update so a failed save doesn't leave
    // settingsState (and, on the next re-render, the form) silently out of
    // sync with what's actually persisted — matches leads.js's updateLeadField.
    if (entry) entry[field] = previousValue;
    alert(`Could not save follow-up step: ${err.message}`);
    renderSettingsFollowups();
  }
});
$('#settings-followups').addEventListener('input', (e) => {
  if (e.target.classList.contains('auto-resize')) autoResizeTextarea(e.target);
});

// ---------- Reminders ----------

async function loadReminders() {
  try {
    const data = await fetchJson('/api/reminders');
    settingsState.reminders = data.reminders || [];
  } catch (e) {
    console.error('Could not load reminders', e);
  }
  renderRemindersList();
}

function formatReminderDue(dueAt) {
  const d = new Date(dueAt);
  const text = d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return d <= new Date() ? `⏰ Due ${text}` : `Due ${text}`;
}

// Reuses the same leadDisplayName (app.js) every other page uses for
// @username-vs-full-name — the search value strips the leading "@" since
// the Leads page's search filter matches against the raw username column.
function reminderLeadTag(r) {
  // r.leadId alone isn't enough — it survives even after the linked lead is
  // soft-deleted (the server's LEFT JOIN excludes deleted leads, nulling out
  // the rest), which would otherwise render as a confusing "📎 Unknown" tag.
  if (!r.leadUsername && !r.leadFullName) return '';
  const name = leadDisplayName({ platform: r.leadPlatform, username: r.leadUsername, fullName: r.leadFullName });
  return `<button type="button" class="reminder-lead-tag" data-lead-search="${escapeHtml(name.replace(/^@/, ''))}">📎 ${escapeHtml(name)}</button>`;
}

function renderRemindersList() {
  const wrap = $('#reminders-list');
  if (settingsState.reminders.length === 0) {
    wrap.innerHTML = '<p class="muted">No reminders set.</p>';
    return;
  }
  wrap.innerHTML = settingsState.reminders.map(r => `
    <div class="reminder-row" data-id="${r.id}">
      <div class="reminder-row-main">
        <div class="reminder-row-text">${escapeHtml(r.text)}</div>
        <div class="muted reminder-row-meta"><span>${formatReminderDue(r.dueAt)}</span>${reminderLeadTag(r)}</div>
      </div>
      <button type="button" class="reminder-delete-btn" data-id="${r.id}" title="Delete reminder">🗑</button>
    </div>
  `).join('');
}

$('#reminders-list').addEventListener('click', async (e) => {
  const tagBtn = e.target.closest('.reminder-lead-tag');
  if (tagBtn) {
    showView('leads');
    leadsState.search = tagBtn.dataset.leadSearch;
    $('#leads-search').value = leadsState.search;
    leadsState.page = 0;
    renderLeadsTable();
    return;
  }
  const delBtn = e.target.closest('.reminder-delete-btn');
  if (delBtn) {
    delBtn.disabled = true;
    try {
      await fetchJson(`/api/reminders/${delBtn.dataset.id}`, { method: 'DELETE' });
      settingsState.reminders = settingsState.reminders.filter(r => r.id !== delBtn.dataset.id);
      renderRemindersList();
      loadNotifications();
    } catch (err) {
      alert(`Could not delete reminder: ${err.message}`);
      delBtn.disabled = false;
    }
  }
});

// Lazily loaded once, not on every keystroke — same "load everything, filter
// client-side" approach the Leads page itself already uses at this lead-list
// size (the picker modal below only ever renders a capped slice of it).
let reminderLeadsCache = null;

async function ensureReminderLeadsCache() {
  if (reminderLeadsCache) return reminderLeadsCache;
  try {
    const data = await fetchJson('/api/leads');
    reminderLeadsCache = data.leads || [];
  } catch (e) {
    reminderLeadsCache = [];
  }
  return reminderLeadsCache;
}

// ---------- Reminder lead picker (platform + search + stage, like Leads) ----------

const REMINDER_PICKER_MAX_ROWS = 50;
const reminderPickerState = { platform: 'all', search: '', stage: '' };
let reminderSelectedLead = null; // { id, name }

function updateReminderLeadSelectedDisplay() {
  $('#reminder-lead-picker-btn').classList.toggle('hidden', !!reminderSelectedLead);
  $('#reminder-lead-selected').classList.toggle('hidden', !reminderSelectedLead);
  if (reminderSelectedLead) $('#reminder-lead-selected-name').textContent = reminderSelectedLead.name;
}

function populateReminderPickerStageOptions() {
  const sel = $('#reminder-picker-stage');
  const options = stageOptionsFor(reminderPickerState.platform === 'all' ? 'all' : reminderPickerState.platform);
  sel.innerHTML = '<option value="">All stages</option>' + options.map(o => `<option value="${o.value}">${escapeHtml(o.label)}</option>`).join('');
  sel.value = reminderPickerState.stage;
}

function renderReminderPickerList() {
  const q = reminderPickerState.search.trim().toLowerCase();
  const matches = (reminderLeadsCache || []).filter(l => {
    if (reminderPickerState.platform !== 'all' && l.platform !== reminderPickerState.platform) return false;
    if (reminderPickerState.stage && l.stage !== reminderPickerState.stage) return false;
    if (q && !leadDisplayName(l).toLowerCase().includes(q)) return false;
    return true;
  });
  const shown = matches.slice(0, REMINDER_PICKER_MAX_ROWS);
  $('#reminder-picker-count').textContent = matches.length > REMINDER_PICKER_MAX_ROWS
    ? `Showing ${REMINDER_PICKER_MAX_ROWS} of ${matches.length} — narrow your search to see more`
    : `${matches.length} lead${matches.length === 1 ? '' : 's'}`;
  $('#reminder-picker-list').innerHTML = shown.length
    ? shown.map(l => `
        <button type="button" class="reminder-picker-row" data-id="${l.id}" data-name="${escapeHtml(leadDisplayName(l))}">
          <span class="reminder-picker-row-name">${escapeHtml(leadDisplayName(l))}</span>
          <span class="reminder-picker-row-stage">${escapeHtml(stageLabel(l))}</span>
        </button>`).join('')
    : '<p class="muted" style="padding:14px;">No leads match.</p>';
}

async function openReminderLeadPicker() {
  await ensureReminderLeadsCache();
  reminderPickerState.platform = 'all';
  reminderPickerState.search = '';
  reminderPickerState.stage = '';
  $('#reminder-picker-search').value = '';
  $all('#reminder-picker-platform-tabs .range-tab').forEach(b => b.classList.toggle('active', b.dataset.platform === 'all'));
  populateReminderPickerStageOptions();
  renderReminderPickerList();
  $('#reminder-lead-picker-modal').classList.remove('hidden');
}

$('#reminder-lead-picker-btn').addEventListener('click', openReminderLeadPicker);
$('#reminder-picker-cancel-btn').addEventListener('click', () => $('#reminder-lead-picker-modal').classList.add('hidden'));
$('#reminder-lead-selected-clear').addEventListener('click', () => {
  reminderSelectedLead = null;
  updateReminderLeadSelectedDisplay();
});

$('#reminder-picker-platform-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  $all('#reminder-picker-platform-tabs .range-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  reminderPickerState.platform = btn.dataset.platform;
  reminderPickerState.stage = '';
  populateReminderPickerStageOptions();
  renderReminderPickerList();
});
$('#reminder-picker-search').addEventListener('input', (e) => {
  reminderPickerState.search = e.target.value;
  renderReminderPickerList();
});
$('#reminder-picker-stage').addEventListener('change', (e) => {
  reminderPickerState.stage = e.target.value;
  renderReminderPickerList();
});
$('#reminder-picker-list').addEventListener('click', (e) => {
  const row = e.target.closest('.reminder-picker-row');
  if (!row) return;
  reminderSelectedLead = { id: row.dataset.id, name: row.dataset.name };
  $('#reminder-lead-picker-modal').classList.add('hidden');
  updateReminderLeadSelectedDisplay();
});

$('#reminder-add-btn').addEventListener('click', async () => {
  const text = $('#reminder-text').value.trim();
  const days = Number($('#reminder-due-days').value);
  if (!text) { alert('Enter some reminder text.'); return; }
  if (!Number.isFinite(days) || days < 0) { alert('Enter a valid number of days (0 or more).'); return; }
  const dueAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

  const btn = $('#reminder-add-btn');
  btn.disabled = true;
  try {
    await fetchJson('/api/reminders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, dueAt: dueAt.toISOString(), leadId: reminderSelectedLead ? reminderSelectedLead.id : null })
    });
    $('#reminder-text').value = '';
    $('#reminder-due-days').value = '1';
    reminderSelectedLead = null;
    updateReminderLeadSelectedDisplay();
    await loadReminders();
    loadNotifications();
  } catch (err) {
    alert(`Could not add reminder: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

// ---------- Instagram accounts ----------

async function loadAccounts() {
  try {
    const [data, timingData, messageData] = await Promise.all([
      fetchJson('/api/accounts'),
      fetchJson('/api/timing-sequences'),
      fetchJson('/api/message-sequences')
    ]);
    settingsState.accounts = data.accounts || [];
    // Shared with the dedicated Timing/Messaging sequences pages' own
    // caches — just names/ids are needed here for the per-account
    // assignment dropdowns.
    timingSeqState.sequences = timingData.sequences || [];
    messageSeqState.sequences = messageData.sequences || [];
    // A warmup-just-ended transition may have just fired server-side (see
    // GET /api/accounts) and inserted a reminder announcing it — refresh the
    // bell so it shows up without waiting for the next unrelated reload.
    if (data.upgraded && data.upgraded.length > 0) loadNotifications();
  } catch (e) {
    console.error('Could not load accounts', e);
  }
  renderAccountsList();
}

function formatAccountAge(ageDays) {
  if (ageDays < 30) return `${ageDays} day${ageDays === 1 ? '' : 's'} old`;
  const months = Math.floor(ageDays / 30);
  return `${months} month${months === 1 ? '' : 's'} old`;
}

// dateStr is a plain 'YYYY-MM-DD' (no time component) — appending a local
// midnight time avoids toLocaleDateString silently shifting it a day
// depending on the viewer's timezone offset from UTC.
function formatOverrideUntil(dateStr) {
  return new Date(`${dateStr}T00:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function accountPhotoHtml(a) {
  if (a.profileImageUrl) return `<img class="account-photo" src="${escapeHtml(a.profileImageUrl)}" alt="">`;
  const letter = (a.username || '?').charAt(0).toUpperCase();
  return `<div class="account-photo account-photo-placeholder">${escapeHtml(letter)}</div>`;
}

function renderAccountsList() {
  const wrap = $('#accounts-list');
  if (settingsState.accounts.length === 0) {
    wrap.innerHTML = '<p class="muted">No accounts yet — add one to start tracking daily send limits.</p>';
    return;
  }
  wrap.innerHTML = settingsState.accounts.map(a => {
    const isWarming = a.phase === 'warming_up';
    const isRamping = a.phase === 'ramping_up';
    let statusHtml = '';
    if (isWarming) {
      statusHtml = `
        <div class="account-warmup-badge">
          <span>⚠️ Account needs warming up — day ${a.warmupDay} of ${a.warmupDays}</span>
          <div class="account-warmup-badge-actions">
            <button type="button" class="account-skip-warmup-btn" data-id="${a.id}">Skip warmup</button>
          </div>
        </div>`;
    } else if (isRamping) {
      statusHtml = `
        <div class="account-ramp-note">
          <span>🔥 Ramping up — day ${a.rampDay}, ${a.dailyLimit}/day so far (target ${a.plateauLimit}/day)</span>
          <button type="button" class="account-skip-rampup-btn" data-id="${a.id}">Skip ramp up</button>
        </div>`;
    }
    const sequenceOptions = timingSeqState.sequences.map(s =>
      `<option value="${s.id}"${s.id === a.timingSequenceId ? ' selected' : ''}>${escapeHtml(s.name)}</option>`
    ).join('');
    const messageSequenceOptions = messageSeqState.sequences.map(s =>
      `<option value="${s.id}"${s.id === a.messageSequenceId ? ' selected' : ''}>${escapeHtml(s.name)}</option>`
    ).join('');
    const hasOverride = a.dailyLimitOverride != null && a.dailyLimitOverrideUntil;
    const overrideNote = hasOverride ? ` · manual override through ${formatOverrideUntil(a.dailyLimitOverrideUntil)}` : '';
    const todayStr = new Date().toISOString().slice(0, 10);
    const hasSchedule = Array.isArray(a.limitSchedule) && a.limitSchedule.length > 0;
    const nextScheduled = hasSchedule ? a.limitSchedule.find(s => s.effectiveDate > todayStr) : null;
    const scheduleNote = nextScheduled ? ` · ${nextScheduled.dailyLimit}/day from ${formatOverrideUntil(nextScheduled.effectiveDate)}` : '';
    const platformPrefix = a.platform && a.platform !== 'instagram' ? `${escapeHtml(a.platform === 'threads' ? 'Threads' : a.platform)} · ` : '';
    return `
      <div class="account-row${isWarming ? ' account-row-warming' : ''}" data-id="${a.id}">
        <div class="account-row-main">
          <label class="toggle-row account-enabled-toggle" title="On: available for starting new sessions. Off: hidden from new-session pickers — follow-ups and notifications keep working normally.">
            <span class="toggle-switch">
              <input type="checkbox" class="account-enabled-checkbox" data-id="${a.id}" ${a.enabled !== false ? 'checked' : ''}>
              <span class="toggle-switch-track"></span>
            </span>
          </label>
          ${accountPhotoHtml(a)}
          <div class="account-main">
            <div class="account-username">@${escapeHtml(a.username)}</div>
            <div class="muted account-meta">${platformPrefix}${formatAccountAge(a.ageDays)} · recommended max ${a.tierCap}/day · sent ${a.todaySentCount} today · ${a.dailyLimit}/day limit${overrideNote}${scheduleNote}</div>
          </div>
          <label class="account-limit-label">Timing sequence
            <select class="account-timing-seq-select" data-id="${a.id}">${sequenceOptions}</select>
          </label>
          <button type="button" class="account-override-btn${(hasOverride || hasSchedule) ? ' active' : ''}" data-id="${a.id}" title="Manage daily max — temporary override or scheduled increases">⋮</button>
          <label class="account-limit-label">Messaging sequence
            <select class="account-message-seq-select" data-id="${a.id}">${messageSequenceOptions}</select>
          </label>
          ${a.overTierCap ? '<span class="account-over-cap" title="Above the recommended max for an account this age">⚠️</span>' : '<span class="account-over-cap-spacer"></span>'}
          <button type="button" class="account-restart-warmup-btn" data-id="${a.id}" title="Send this account back into warmup, whatever phase it's in">↩️ Restart warmup</button>
          <button type="button" class="account-archive-btn" data-id="${a.id}" title="Archive this account">🗑</button>
        </div>
        ${statusHtml}
      </div>`;
  }).join('');
}

$('#accounts-list').addEventListener('change', async (e) => {
  const timingSelect = e.target.closest('.account-timing-seq-select');
  const messageSelect = e.target.closest('.account-message-seq-select');
  const select = timingSelect || messageSelect;
  if (!select) return;
  const id = select.dataset.id;
  const account = settingsState.accounts.find(a => a.id === id);
  if (!account) return;
  const field = timingSelect ? 'timingSequenceId' : 'messageSequenceId';
  const previous = account[field];
  const newSequenceId = select.value;
  select.disabled = true;
  try {
    await fetchJson(`/api/accounts/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [field]: newSequenceId })
    });
    await loadAccounts(); // limit/phase/warmup-days all derive from the new sequence
  } catch (err) {
    select.value = previous;
    alert(`Could not reassign ${timingSelect ? 'Timing' : 'Messaging'} sequence: ${err.message}`);
  } finally {
    select.disabled = false;
  }
});

$('#accounts-list').addEventListener('change', async (e) => {
  const checkbox = e.target.closest('.account-enabled-checkbox');
  if (!checkbox) return;
  const id = checkbox.dataset.id;
  const account = settingsState.accounts.find(a => a.id === id);
  if (!account) return;
  const enabled = checkbox.checked;
  checkbox.disabled = true;
  try {
    await fetchJson(`/api/accounts/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled })
    });
    await loadAccounts();
    // settingsState.accounts (above) and igAccountsCache (app.js) are
    // separate caches — Home/the daily-goal picker/switch-accounts all
    // read the latter, which nothing in Settings normally touches. Force
    // a refresh so a toggle takes effect immediately everywhere, not just
    // after a full page reload.
    await loadIgAccounts(true);
  } catch (err) {
    checkbox.checked = !enabled;
    alert(`Could not ${enabled ? 'enable' : 'disable'} @${account.username}: ${err.message}`);
  } finally {
    checkbox.disabled = false;
  }
});

// ---------- Daily max override modal ----------
let limitOverrideAccountId = null;

function openLimitOverrideModal(id) {
  const account = settingsState.accounts.find(a => a.id === id);
  if (!account) return;
  limitOverrideAccountId = id;
  $('#limit-override-username').textContent = `@${account.username}`;
  $('#limit-override-error').style.display = 'none';
  const hasOverride = account.dailyLimitOverride != null && account.dailyLimitOverrideUntil;
  $('#limit-override-daily-max').value = hasOverride ? account.dailyLimitOverride : '';
  $('#limit-override-days').value = 7;
  const note = $('#limit-override-active-note');
  if (hasOverride) {
    note.textContent = `Currently overridden to ${account.dailyLimitOverride}/day through ${formatOverrideUntil(account.dailyLimitOverrideUntil)}.`;
    note.classList.remove('hidden');
  } else {
    note.classList.add('hidden');
  }
  $('#limit-override-clear-btn').classList.toggle('hidden', !hasOverride);
  $('#limit-schedule-error').style.display = 'none';
  $('#limit-schedule-date').value = '';
  $('#limit-schedule-value').value = '';
  renderLimitScheduleList();
  $('#account-limit-override-modal').classList.remove('hidden');
}

function renderLimitScheduleList() {
  const account = settingsState.accounts.find(a => a.id === limitOverrideAccountId);
  const schedule = (account && account.limitSchedule) || [];
  $('#limit-schedule-list').innerHTML = schedule.length
    ? schedule.map(s => `
      <div class="limit-schedule-row" data-id="${s.id}">
        <span>From ${formatOverrideUntil(s.effectiveDate)}: <strong>${s.dailyLimit}/day</strong></span>
        <button type="button" class="timing-ramp-day-delete-btn limit-schedule-delete-btn" data-id="${s.id}" title="Remove this scheduled change">🗑</button>
      </div>`).join('')
    : '<p class="muted">No scheduled changes yet.</p>';
}

function closeLimitOverrideModal() {
  limitOverrideAccountId = null;
  $('#account-limit-override-modal').classList.add('hidden');
}

$('#limit-override-cancel-btn').addEventListener('click', closeLimitOverrideModal);

$('#limit-override-save-btn').addEventListener('click', async () => {
  if (!limitOverrideAccountId) return;
  const dailyMax = Number($('#limit-override-daily-max').value);
  const days = Number($('#limit-override-days').value);
  const errorEl = $('#limit-override-error');
  if (!Number.isFinite(dailyMax) || dailyMax < 0 || !Number.isFinite(days) || days < 1) {
    errorEl.textContent = 'Enter a daily max (0 or more) and at least 1 day.';
    errorEl.style.display = 'block';
    return;
  }
  const btn = $('#limit-override-save-btn');
  btn.disabled = true;
  try {
    await fetchJson(`/api/accounts/${limitOverrideAccountId}/limit-override`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dailyLimit: dailyMax, days })
    });
    closeLimitOverrideModal();
    await loadAccounts();
  } catch (err) {
    errorEl.textContent = `Could not save override: ${err.message}`;
    errorEl.style.display = 'block';
  } finally {
    btn.disabled = false;
  }
});

$('#limit-override-clear-btn').addEventListener('click', async () => {
  if (!limitOverrideAccountId) return;
  const btn = $('#limit-override-clear-btn');
  btn.disabled = true;
  try {
    await fetchJson(`/api/accounts/${limitOverrideAccountId}/limit-override`, { method: 'DELETE' });
    closeLimitOverrideModal();
    await loadAccounts();
  } catch (err) {
    $('#limit-override-error').textContent = `Could not clear override: ${err.message}`;
    $('#limit-override-error').style.display = 'block';
  } finally {
    btn.disabled = false;
  }
});

$('#limit-schedule-add-btn').addEventListener('click', async () => {
  if (!limitOverrideAccountId) return;
  const effectiveDate = $('#limit-schedule-date').value;
  const dailyLimit = Number($('#limit-schedule-value').value);
  const errorEl = $('#limit-schedule-error');
  if (!effectiveDate || !Number.isFinite(dailyLimit) || dailyLimit < 0) {
    errorEl.textContent = 'Pick a date and a daily max (0 or more).';
    errorEl.style.display = 'block';
    return;
  }
  errorEl.style.display = 'none';
  const btn = $('#limit-schedule-add-btn');
  btn.disabled = true;
  try {
    await fetchJson(`/api/accounts/${limitOverrideAccountId}/limit-schedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ effectiveDate, dailyLimit })
    });
    $('#limit-schedule-date').value = '';
    $('#limit-schedule-value').value = '';
    await loadAccounts();
    renderLimitScheduleList();
  } catch (err) {
    errorEl.textContent = `Could not add: ${err.message}`;
    errorEl.style.display = 'block';
  } finally {
    btn.disabled = false;
  }
});

$('#limit-schedule-list').addEventListener('click', async (e) => {
  const delBtn = e.target.closest('.limit-schedule-delete-btn');
  if (!delBtn || !limitOverrideAccountId) return;
  try {
    await fetchJson(`/api/accounts/${limitOverrideAccountId}/limit-schedule/${delBtn.dataset.id}`, { method: 'DELETE' });
    await loadAccounts();
    renderLimitScheduleList();
  } catch (err) {
    const errorEl = $('#limit-schedule-error');
    errorEl.textContent = `Could not remove: ${err.message}`;
    errorEl.style.display = 'block';
  }
});

$('#accounts-list').addEventListener('click', async (e) => {
  const overrideBtn = e.target.closest('.account-override-btn');
  if (overrideBtn) {
    openLimitOverrideModal(overrideBtn.dataset.id);
    return;
  }

  const archiveBtn = e.target.closest('.account-archive-btn');
  if (archiveBtn) {
    const id = archiveBtn.dataset.id;
    const account = settingsState.accounts.find(a => a.id === id);
    if (!account) return;
    if (!confirm(`Archive @${account.username}? It'll stop showing up when starting new sessions, but its send history stays intact.`)) return;
    archiveBtn.disabled = true;
    try {
      await fetchJson(`/api/accounts/${id}`, { method: 'DELETE' });
      settingsState.accounts = settingsState.accounts.filter(a => a.id !== id);
      renderAccountsList();
    } catch (err) {
      alert(`Could not archive account: ${err.message}`);
      archiveBtn.disabled = false;
    }
    return;
  }

  const restartWarmupBtn = e.target.closest('.account-restart-warmup-btn');
  if (restartWarmupBtn) {
    const id = restartWarmupBtn.dataset.id;
    const account = settingsState.accounts.find(a => a.id === id);
    if (!account) return;
    if (!confirm(`Restart @${account.username}'s warmup from scratch? Its daily limit resets to 0 and it goes through the full warmup + ramp-up cycle again — use this if something's gone wrong on Instagram's end and the account needs a genuine reset.`)) return;
    restartWarmupBtn.disabled = true;
    try {
      await fetchJson(`/api/accounts/${id}/restart-warmup`, { method: 'POST' });
      await loadAccounts();
    } catch (err) {
      alert(`Could not restart warmup: ${err.message}`);
      restartWarmupBtn.disabled = false;
    }
    return;
  }

  const skipWarmupBtn = e.target.closest('.account-skip-warmup-btn');
  if (skipWarmupBtn) {
    const id = skipWarmupBtn.dataset.id;
    const account = settingsState.accounts.find(a => a.id === id);
    if (!account) return;
    if (!confirm(`Skip @${account.username}'s ${account.warmupDays}-day warmup? Sending right away on a brand-new account is more likely to get it flagged — only do this if you know what you're doing.`)) return;
    skipWarmupBtn.disabled = true;
    try {
      await fetchJson(`/api/accounts/${id}/skip-warmup`, { method: 'POST' });
      await loadAccounts();
    } catch (err) {
      alert(`Could not skip warmup: ${err.message}`);
      skipWarmupBtn.disabled = false;
    }
    return;
  }

  const skipRampupBtn = e.target.closest('.account-skip-rampup-btn');
  if (skipRampupBtn) {
    const id = skipRampupBtn.dataset.id;
    const account = settingsState.accounts.find(a => a.id === id);
    if (!account) return;
    if (!confirm(`Skip @${account.username}'s ramp-up and jump straight to ${account.plateauLimit}/day? Ramping up gradually is the safer way to grow a new account's sending volume — only do this if you know what you're doing.`)) return;
    skipRampupBtn.disabled = true;
    try {
      await fetchJson(`/api/accounts/${id}/skip-rampup`, { method: 'POST' });
      await loadAccounts();
    } catch (err) {
      alert(`Could not skip ramp-up: ${err.message}`);
      skipRampupBtn.disabled = false;
    }
  }
});

let pendingAccountImageUrl = null;
let pendingAccountPlatform = 'instagram';

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

$('#accounts-add-btn').addEventListener('click', () => {
  $('#add-account-username').value = '';
  $('#add-account-created-on').value = '';
  $('#add-account-image').value = '';
  $('#add-account-image-status').textContent = '';
  $('#add-account-error').style.display = 'none';
  $('#add-account-custom-platform').value = '';
  $('#add-account-custom-platform-label').classList.add('hidden');
  pendingAccountImageUrl = null;
  pendingAccountPlatform = 'instagram';
  $all('#add-account-platform-tabs .range-tab').forEach(b => b.classList.toggle('active', b.dataset.platform === 'instagram'));
  $('#add-account-modal').classList.remove('hidden');
});

$('#add-account-cancel-btn').addEventListener('click', () => $('#add-account-modal').classList.add('hidden'));

$('#add-account-platform-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  $all('#add-account-platform-tabs .range-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  pendingAccountPlatform = btn.dataset.platform;
  $('#add-account-custom-platform-label').classList.toggle('hidden', pendingAccountPlatform !== 'other');
  if (pendingAccountPlatform !== 'other') $('#add-account-custom-platform').value = '';
});

$('#add-account-image').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const statusEl = $('#add-account-image-status');
  statusEl.textContent = 'Uploading…';
  try {
    const base64 = await fileToBase64(file);
    const data = await fetchJson('/api/accounts/upload-image', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64: base64, contentType: file.type })
    }, 30000);
    pendingAccountImageUrl = data.url;
    statusEl.textContent = '✓ Uploaded';
  } catch (err) {
    statusEl.textContent = `Could not upload image: ${err.message}`;
    pendingAccountImageUrl = null;
  }
});

$('#add-account-confirm-btn').addEventListener('click', async () => {
  const username = $('#add-account-username').value.trim().replace('@', '');
  const createdOn = $('#add-account-created-on').value;
  const errorEl = $('#add-account-error');
  errorEl.style.display = 'none';
  if (!username) { errorEl.textContent = 'Enter a username.'; errorEl.style.display = 'block'; return; }
  if (!createdOn) { errorEl.textContent = 'Enter the date this account was created.'; errorEl.style.display = 'block'; return; }
  const customPlatform = $('#add-account-custom-platform').value.trim();
  if (pendingAccountPlatform === 'other' && !customPlatform) {
    errorEl.textContent = 'Enter a platform name.'; errorEl.style.display = 'block'; return;
  }

  const btn = $('#add-account-confirm-btn');
  btn.disabled = true;
  try {
    await fetchJson('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, createdOn, profileImageUrl: pendingAccountImageUrl, platform: pendingAccountPlatform, customPlatform })
    });
    $('#add-account-modal').classList.add('hidden');
    await loadAccounts();
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.style.display = 'block';
  } finally {
    btn.disabled = false;
  }
});

// While syncing, the manual number is server-overridden anyway — disabling
// the input here is just so it doesn't look editable, matching how a
// ramping-up account's daily-limit field is treated in the accounts list.
function applyDailyGoalSyncState() {
  $('#settings-daily-goal-instagram').disabled = $('#settings-daily-goal-instagram-sync').checked;
}
$('#settings-daily-goal-instagram-sync').addEventListener('change', applyDailyGoalSyncState);

$('#settings-daily-goal-save').addEventListener('click', async () => {
  const btn = $('#settings-daily-goal-save');
  btn.disabled = true;
  try {
    await fetchJson('/api/settings/app', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dailyGoalInstagram: Number($('#settings-daily-goal-instagram').value) || 0,
        dailyGoalLinkedin: Number($('#settings-daily-goal-linkedin').value) || 0,
        dailyGoalInstagramSync: $('#settings-daily-goal-instagram-sync').checked
      })
    });
  } catch (err) {
    alert(`Could not save daily goal: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

$('#settings-general-save').addEventListener('click', async () => {
  const btn = $('#settings-general-save');
  btn.disabled = true;
  try {
    await fetchJson('/api/settings/app', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        calendarLink: $('#settings-calendar-link').value,
        viewsThreshold: Number($('#settings-views-threshold').value) || 0,
        linkedinConnectionDelayDays: Number($('#settings-connection-delay').value) || 0,
        followupDueHour: Number($('#settings-followup-due-hour').value) || 0
      })
    });
    state.viewsThreshold = Number($('#settings-views-threshold').value) || 0;
  } catch (err) {
    alert(`Could not save settings: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

// ---------- Timing sequences ----------
// Named, reusable presets bundling a daily-limit ramp curve + an in-session
// send/pause pacing pattern, assignable per Instagram account (see the
// Timing-sequence <select> on each account row, further down). Reached from
// Settings rather than living inline there, so Settings itself doesn't get
// cluttered as this grows.

const timingSeqState = { sequences: [], activeId: null };

function activeTimingSeq() {
  return timingSeqState.sequences.find(s => s.id === timingSeqState.activeId) || null;
}

async function loadTimingSequences(preserveActiveId) {
  try {
    const data = await fetchJson('/api/timing-sequences');
    timingSeqState.sequences = data.sequences || [];
    const wantId = preserveActiveId || timingSeqState.activeId;
    timingSeqState.activeId = timingSeqState.sequences.some(s => s.id === wantId)
      ? wantId
      : (timingSeqState.sequences[0]?.id || null);
    renderTimingSeqPicker();
    renderTimingSeqEditor();
  } catch (e) {
    alert(`Could not load Timing sequences: ${e.message}`);
  }
}

function renderTimingSeqPicker() {
  const select = $('#timing-seq-select');
  const hasAny = timingSeqState.sequences.length > 0;
  select.innerHTML = timingSeqState.sequences.map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join('');
  if (timingSeqState.activeId) select.value = timingSeqState.activeId;
  $('#timing-seq-empty').classList.toggle('hidden', hasAny);
  select.classList.toggle('hidden', !hasAny);
  $('#timing-seq-duplicate-btn').disabled = !hasAny;
  $('#timing-seq-rename-btn').disabled = !hasAny;
  $('#timing-seq-delete-btn').disabled = !hasAny;
}

$('#timing-seq-select').addEventListener('change', () => {
  timingSeqState.activeId = $('#timing-seq-select').value;
  renderTimingSeqEditor();
});

function renderTimingSeqEditor() {
  const seq = activeTimingSeq();
  $('#timing-seq-editor').classList.toggle('hidden', !seq);
  if (!seq) return;
  renderRampDays(seq);
  renderPacingBlocks(seq);
  $('#timing-guarantee-pause-checkbox').checked = !!seq.guaranteeMinOnePause;
}

$('#timing-guarantee-pause-checkbox').addEventListener('change', async (e) => {
  const seq = activeTimingSeq();
  if (!seq) return;
  const checked = e.target.checked;
  e.target.disabled = true;
  try {
    await fetchJson(`/api/timing-sequences/${seq.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guaranteeMinOnePause: checked })
    });
    seq.guaranteeMinOnePause = checked;
  } catch (err) {
    e.target.checked = !checked;
    alert(`Could not save: ${err.message}`);
  } finally {
    e.target.disabled = false;
  }
});

// Edited as "+N days after the previous row" rather than a raw absolute day
// number — day 1 is always the start (nothing to offset from), every row
// after it shows how many days later it kicks in. Editing an offset shifts
// that row and everything after it by the same delta, preserving their
// mutual spacing, then the whole recomputed list is bulk-saved (see
// PUT .../ramp-days) since one offset change cascades to every later day.
function renderRampDays(seq) {
  const rows = [...seq.rampDays].sort((a, b) => a.dayNumber - b.dayNumber);
  $('#timing-ramp-days-list').innerHTML = rows.map((r, i) => `
    <div class="timing-ramp-day-row">
      <span class="timing-ramp-day-label">${i === 0 ? 'Day 1' : `Day ${r.dayNumber}`}</span>
      ${i > 0 ? `<label>+ days after previous
        <input type="number" min="1" class="timing-ramp-day-offset-input" data-index="${i}" value="${r.dayNumber - rows[i - 1].dayNumber}">
      </label>` : ''}
      <label>Daily limit
        <input type="number" min="0" class="timing-ramp-day-input" data-index="${i}" value="${r.dailyLimit}">
      </label>
      <button type="button" class="timing-ramp-day-delete-btn" data-index="${i}" title="Remove this day">🗑</button>
    </div>`).join('');
}

async function saveRampDays(seq) {
  try {
    await fetchJson(`/api/timing-sequences/${seq.id}/ramp-days`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ days: seq.rampDays })
    });
  } catch (err) {
    alert(`Could not save ramp curve: ${err.message}`);
  }
}

$('#timing-ramp-days-list').addEventListener('change', async (e) => {
  const seq = activeTimingSeq();
  if (!seq) return;
  const offsetInput = e.target.closest('.timing-ramp-day-offset-input');
  const limitInput = e.target.closest('.timing-ramp-day-input');
  if (!offsetInput && !limitInput) return;
  const rows = [...seq.rampDays].sort((a, b) => a.dayNumber - b.dayNumber);
  if (offsetInput) {
    const i = Number(offsetInput.dataset.index);
    const newOffset = Math.max(1, Math.round(Number(offsetInput.value)) || 1);
    const delta = (rows[i - 1].dayNumber + newOffset) - rows[i].dayNumber;
    for (let j = i; j < rows.length; j++) rows[j].dayNumber += delta;
  }
  if (limitInput) {
    rows[Number(limitInput.dataset.index)].dailyLimit = Math.max(0, Math.round(Number(limitInput.value)) || 0);
  }
  seq.rampDays = rows;
  await saveRampDays(seq);
  renderRampDays(seq);
});

$('#timing-ramp-days-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('.timing-ramp-day-delete-btn');
  if (!btn) return;
  const seq = activeTimingSeq();
  if (!seq) return;
  const rows = [...seq.rampDays].sort((a, b) => a.dayNumber - b.dayNumber);
  const i = Number(btn.dataset.index);
  if (!confirm(`Remove day ${rows[i].dayNumber} from this curve?`)) return;
  rows.splice(i, 1);
  seq.rampDays = rows;
  await saveRampDays(seq);
  renderRampDays(seq);
});

$('#timing-ramp-day-add-btn').addEventListener('click', async () => {
  const seq = activeTimingSeq();
  if (!seq) return;
  const rows = [...seq.rampDays].sort((a, b) => a.dayNumber - b.dayNumber);
  let dayNumber;
  if (rows.length === 0) {
    dayNumber = 1; // the first row is always day 1 — nothing to offset from yet
  } else {
    const lastDay = rows[rows.length - 1].dayNumber;
    const offsetInput = prompt(`How many days after day ${lastDay}?`, '1');
    if (offsetInput === null) return;
    const offset = Math.max(1, Math.round(Number(offsetInput)) || 1);
    dayNumber = lastDay + offset;
  }
  const limitInput = prompt(`Daily limit starting day ${dayNumber}:`, '0');
  if (limitInput === null) return;
  const dailyLimit = Math.max(0, Math.round(Number(limitInput)) || 0);
  seq.rampDays = [...rows, { dayNumber, dailyLimit }];
  await saveRampDays(seq);
  renderRampDays(seq);
});

function renderPacingBlocks(seq) {
  $('#timing-pacing-blocks-list').innerHTML = seq.pacingBlocks.map((b, i) => `
    <div class="timing-pacing-block-row" draggable="true" data-index="${i}">
      <span class="timing-pacing-drag-handle" title="Drag to reorder">⠿</span>
      <span class="timing-pacing-block-type timing-pacing-block-type-${b.blockType}">${b.blockType === 'send' ? '📤 Send' : '⏸ Pause'}</span>
      <label>Min <input type="number" min="0" class="timing-pacing-min-input" data-index="${i}" value="${b.minValue}"></label>
      <label>Max <input type="number" min="0" class="timing-pacing-max-input" data-index="${i}" value="${b.maxValue}"></label>
      <span class="muted">${b.blockType === 'send' ? 'sends' : 'min'}</span>
      ${b.blockType === 'pause' ? `
        <input type="text" class="timing-pacing-label-input" data-index="${i}" placeholder="Label (e.g. Scroll session)" value="${escapeHtml(b.label || '')}">
        <input type="text" class="timing-pacing-message-input" data-index="${i}" placeholder="Message shown during the pause" value="${escapeHtml(b.message || '')}">
      ` : ''}
      <button type="button" class="timing-pacing-remove-btn" data-index="${i}" title="Remove this block">✕</button>
    </div>`).join('');
}

async function savePacingBlocks(seq) {
  try {
    await fetchJson(`/api/timing-sequences/${seq.id}/pacing-blocks`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blocks: seq.pacingBlocks })
    });
  } catch (err) {
    alert(`Could not save pacing pattern: ${err.message}`);
  }
}

$('#timing-pacing-blocks-list').addEventListener('change', (e) => {
  const seq = activeTimingSeq();
  if (!seq) return;
  const minInput = e.target.closest('.timing-pacing-min-input');
  const maxInput = e.target.closest('.timing-pacing-max-input');
  const labelInput = e.target.closest('.timing-pacing-label-input');
  const messageInput = e.target.closest('.timing-pacing-message-input');
  const target = minInput || maxInput || labelInput || messageInput;
  if (!target) return;
  const b = seq.pacingBlocks[Number(target.dataset.index)];
  if (!b) return;
  if (minInput) b.minValue = Math.max(0, Math.round(Number(minInput.value)) || 0);
  if (maxInput) b.maxValue = Math.max(b.minValue, Math.round(Number(maxInput.value)) || b.minValue);
  if (labelInput) b.label = labelInput.value;
  if (messageInput) b.message = messageInput.value;
  savePacingBlocks(seq);
});

$('#timing-pacing-blocks-list').addEventListener('click', (e) => {
  const btn = e.target.closest('.timing-pacing-remove-btn');
  if (!btn) return;
  const seq = activeTimingSeq();
  if (!seq) return;
  seq.pacingBlocks.splice(Number(btn.dataset.index), 1);
  renderPacingBlocks(seq);
  savePacingBlocks(seq);
});

$('#timing-pacing-add-send-btn').addEventListener('click', () => {
  const seq = activeTimingSeq();
  if (!seq) return;
  seq.pacingBlocks.push({ blockType: 'send', minValue: 8, maxValue: 15, label: null, message: null });
  renderPacingBlocks(seq);
  savePacingBlocks(seq);
});

$('#timing-pacing-add-pause-btn').addEventListener('click', () => {
  const seq = activeTimingSeq();
  if (!seq) return;
  seq.pacingBlocks.push({ blockType: 'pause', minValue: 8, maxValue: 12, label: 'Pause', message: '' });
  renderPacingBlocks(seq);
  savePacingBlocks(seq);
});

// Plain HTML5 drag-and-drop reordering — no library needed for a list this
// short. Saves immediately on drop so a reorder is never lost by navigating
// away without a separate "Save" click.
let timingDragSrcIndex = null;
$('#timing-pacing-blocks-list').addEventListener('dragstart', (e) => {
  const row = e.target.closest('.timing-pacing-block-row');
  if (!row) return;
  timingDragSrcIndex = Number(row.dataset.index);
  e.dataTransfer.effectAllowed = 'move';
});
$('#timing-pacing-blocks-list').addEventListener('dragover', (e) => {
  if (e.target.closest('.timing-pacing-block-row')) e.preventDefault();
});
$('#timing-pacing-blocks-list').addEventListener('drop', (e) => {
  const row = e.target.closest('.timing-pacing-block-row');
  if (!row || timingDragSrcIndex === null) return;
  e.preventDefault();
  const targetIndex = Number(row.dataset.index);
  const seq = activeTimingSeq();
  if (!seq || targetIndex === timingDragSrcIndex) { timingDragSrcIndex = null; return; }
  // Adjacent swaps (the common case for a short list like this) land exactly
  // right in both directions with a plain remove-then-insert-at-target; only
  // longer-distance drags end up slightly direction-dependent (landing just
  // after the target going forward, just before it going backward) — a much
  // rarer case and an easy one-more-drag fix, not worth the adjusted-index
  // version that would make adjacent forward swaps a no-op instead.
  const [moved] = seq.pacingBlocks.splice(timingDragSrcIndex, 1);
  seq.pacingBlocks.splice(targetIndex, 0, moved);
  timingDragSrcIndex = null;
  renderPacingBlocks(seq);
  savePacingBlocks(seq);
});

$('#open-timing-sequences-btn').addEventListener('click', () => showView('timing-sequences'));
$('#timing-seq-back-btn').addEventListener('click', () => showView('settings'));

$('#timing-seq-new-btn').addEventListener('click', async () => {
  const name = prompt('Name for the new sequence:');
  if (!name || !name.trim()) return;
  try {
    const result = await fetchJson('/api/timing-sequences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim() })
    });
    await loadTimingSequences(result.id);
  } catch (err) {
    alert(`Could not create sequence: ${err.message}`);
  }
});

$('#timing-seq-duplicate-btn').addEventListener('click', async () => {
  const seq = activeTimingSeq();
  if (!seq) return;
  const name = prompt('Name for the duplicate:', `${seq.name} (copy)`);
  if (!name || !name.trim()) return;
  try {
    const result = await fetchJson('/api/timing-sequences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim(), duplicateFrom: seq.id })
    });
    await loadTimingSequences(result.id);
  } catch (err) {
    alert(`Could not duplicate sequence: ${err.message}`);
  }
});

$('#timing-seq-rename-btn').addEventListener('click', async () => {
  const seq = activeTimingSeq();
  if (!seq) return;
  const name = prompt('Rename sequence:', seq.name);
  if (!name || !name.trim() || name.trim() === seq.name) return;
  try {
    await fetchJson(`/api/timing-sequences/${seq.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim() })
    });
    await loadTimingSequences(seq.id);
  } catch (err) {
    alert(`Could not rename sequence: ${err.message}`);
  }
});

$('#timing-seq-delete-btn').addEventListener('click', async () => {
  const seq = activeTimingSeq();
  if (!seq) return;
  if (seq.accountsUsing.length > 0) {
    alert(`Can't delete "${seq.name}" — ${seq.accountsUsing.map(a => '@' + a.username).join(', ')} ${seq.accountsUsing.length === 1 ? 'is' : 'are'} still using it. Reassign first.`);
    return;
  }
  if (!confirm(`Delete "${seq.name}"? This can't be undone.`)) return;
  try {
    await fetchJson(`/api/timing-sequences/${seq.id}`, { method: 'DELETE' });
    timingSeqState.activeId = null;
    await loadTimingSequences();
  } catch (err) {
    alert(`Could not delete sequence: ${err.message}`);
  }
});

// ---------- Message sequences ----------
// Named, reusable presets bundling one first-message block (text + a
// with/without-video flag) and phase1/2/3 follow-up steps, assignable per
// Instagram account. Mirrors the Timing sequences page structurally — same
// picker/CRUD, same "+N days after the previous row" offset editing the
// ramp curve uses (reorder-by-editing, not drag — a step's position is
// inherently defined by its cumulative day offset, same as a ramp day).
// Instagram-only; LinkedIn keeps its separate single-template + follow-up
// system in the General Settings page, untouched.

const messageSeqState = { sequences: [], activeId: null, phase: 1 };

function activeMessageSeq() {
  return messageSeqState.sequences.find(s => s.id === messageSeqState.activeId) || null;
}

async function loadMessageSequences(preserveActiveId) {
  try {
    const data = await fetchJson('/api/message-sequences');
    messageSeqState.sequences = data.sequences || [];
    const wantId = preserveActiveId || messageSeqState.activeId;
    messageSeqState.activeId = messageSeqState.sequences.some(s => s.id === wantId)
      ? wantId
      : (messageSeqState.sequences[0]?.id || null);
    renderMessageSeqPicker();
    renderMessageSeqEditor();
  } catch (e) {
    alert(`Could not load Messaging sequences: ${e.message}`);
  }
}

function renderMessageSeqPicker() {
  const select = $('#message-seq-select');
  const hasAny = messageSeqState.sequences.length > 0;
  select.innerHTML = messageSeqState.sequences.map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join('');
  if (messageSeqState.activeId) select.value = messageSeqState.activeId;
  $('#message-seq-empty').classList.toggle('hidden', hasAny);
  select.classList.toggle('hidden', !hasAny);
  $('#message-seq-duplicate-btn').disabled = !hasAny;
  $('#message-seq-rename-btn').disabled = !hasAny;
  $('#message-seq-delete-btn').disabled = !hasAny;
}

$('#message-seq-select').addEventListener('change', () => {
  messageSeqState.activeId = $('#message-seq-select').value;
  renderMessageSeqEditor();
});

const OPENER_LABELS = ['Variant A', 'Variant B', 'Variant C', 'Variant D'];

function renderMessageSeqEditor() {
  const seq = activeMessageSeq();
  $('#message-seq-editor').classList.toggle('hidden', !seq);
  if (!seq) return;
  $('#message-seq-first-video').checked = !!seq.firstMessageHasVideo;
  $('#message-seq-followup-video').checked = !!seq.followupVideoEnabled;
  renderMessageSeqOpeners(seq);
  renderMessageSeqSteps(seq);
}

function renderMessageSeqOpeners(seq) {
  const openers = [...seq.openers].sort((a, b) => a.position - b.position);
  $('#message-seq-openers-list').innerHTML = openers.map((o, i) => `
    <div class="timing-ramp-day-row message-seq-opener-row">
      <span class="message-seq-opener-label">${OPENER_LABELS[i]}</span>
      <textarea class="message-seq-opener-text" rows="2" data-index="${i}" placeholder="Opening line for this variant">${escapeHtml(o.text || '')}</textarea>
      <button type="button" class="timing-ramp-day-delete-btn" data-index="${i}" title="Remove this variant"${openers.length <= 1 ? ' disabled' : ''}>🗑</button>
    </div>`).join('');
  $('#message-seq-opener-add-btn').classList.toggle('hidden', openers.length >= 4);
}

async function saveMessageSeqOpeners(seq) {
  const openers = [...seq.openers].sort((a, b) => a.position - b.position);
  try {
    // id included (when one exists) so the server matches by identity, not
    // array position — otherwise removing a variant from the middle of the
    // list would silently overwrite a kept variant's text with the wrong
    // wording. The response's ids are written back onto seq.openers so a
    // variant just added on this save has a real id before the next one.
    const data = await fetchJson(`/api/message-sequences/${seq.id}/openers`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openers: openers.map(o => ({ id: o.id, text: o.text })) })
    });
    seq.openers = data.openers;
  } catch (err) {
    alert(`Could not save opener variants: ${err.message}`);
  }
}

$('#message-seq-openers-list').addEventListener('change', async (e) => {
  const textarea = e.target.closest('.message-seq-opener-text');
  if (!textarea) return;
  const seq = activeMessageSeq();
  if (!seq) return;
  const openers = [...seq.openers].sort((a, b) => a.position - b.position);
  openers[Number(textarea.dataset.index)].text = textarea.value;
  seq.openers = openers;
  await saveMessageSeqOpeners(seq);
});

$('#message-seq-openers-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('.timing-ramp-day-delete-btn');
  if (!btn || btn.disabled) return;
  const seq = activeMessageSeq();
  if (!seq) return;
  const openers = [...seq.openers].sort((a, b) => a.position - b.position);
  if (openers.length <= 1) return; // at least one variant is required
  if (!confirm('Remove this opener variant?')) return;
  openers.splice(Number(btn.dataset.index), 1);
  seq.openers = openers;
  await saveMessageSeqOpeners(seq);
  renderMessageSeqOpeners(seq);
});

$('#message-seq-opener-add-btn').addEventListener('click', async () => {
  const seq = activeMessageSeq();
  if (!seq) return;
  const openers = [...seq.openers].sort((a, b) => a.position - b.position);
  if (openers.length >= 4) return;
  openers.push({ position: openers.length, text: '' });
  seq.openers = openers;
  await saveMessageSeqOpeners(seq);
  renderMessageSeqOpeners(seq);
});

$('#message-seq-first-save-btn').addEventListener('click', async () => {
  const seq = activeMessageSeq();
  if (!seq) return;
  const btn = $('#message-seq-first-save-btn');
  btn.disabled = true;
  try {
    await fetchJson(`/api/message-sequences/${seq.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstMessageHasVideo: $('#message-seq-first-video').checked,
        followupVideoEnabled: $('#message-seq-followup-video').checked
      })
    });
    seq.firstMessageHasVideo = $('#message-seq-first-video').checked;
    seq.followupVideoEnabled = $('#message-seq-followup-video').checked;
  } catch (err) {
    alert(`Could not save video setting: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

$('#message-seq-phase-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  $all('#message-seq-phase-tabs .range-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  messageSeqState.phase = Number(btn.dataset.phase);
  const seq = activeMessageSeq();
  if (seq) renderMessageSeqSteps(seq);
});

function renderMessageSeqSteps(seq) {
  const steps = seq.followups.filter(f => f.phase === messageSeqState.phase).sort((a, b) => a.step - b.step);
  $('#message-seq-steps-list').innerHTML = steps.map((s, i) => `
    <div class="timing-ramp-day-row message-seq-step-row">
      <span class="timing-ramp-day-label">Step ${s.step}</span>
      ${i > 0 ? `<label>+ days after previous
        <input type="number" min="1" class="timing-ramp-day-offset-input" data-index="${i}" value="${s.dayOffset - steps[i - 1].dayOffset}">
      </label>` : `<span class="muted">day ${s.dayOffset}</span>`}
      <select class="message-seq-step-type-input" data-index="${i}">
        <option value="text"${s.type === 'text' ? ' selected' : ''}>Text</option>
        <option value="gif"${s.type === 'gif' ? ' selected' : ''}>GIF</option>
        <option value="meme"${s.type === 'meme' ? ' selected' : ''}>Meme</option>
      </select>
      <input type="text" class="message-seq-step-message-input" data-index="${i}" placeholder="Message" value="${escapeHtml(s.message || '')}">
      ${s.type !== 'text' ? `<input type="text" class="message-seq-step-media-input" data-index="${i}" placeholder="Media description" value="${escapeHtml(s.mediaNote || '')}">` : ''}
      <button type="button" class="timing-ramp-day-delete-btn" data-index="${i}" title="Remove this step">🗑</button>
    </div>`).join('');
}

async function saveMessageSeqSteps(seq) {
  const steps = seq.followups.filter(f => f.phase === messageSeqState.phase).sort((a, b) => a.step - b.step);
  try {
    await fetchJson(`/api/message-sequences/${seq.id}/followups/${messageSeqState.phase}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ steps: steps.map(s => ({ dayOffset: s.dayOffset, type: s.type, message: s.message, mediaNote: s.mediaNote })) })
    });
  } catch (err) {
    alert(`Could not save follow-up steps: ${err.message}`);
  }
}

$('#message-seq-steps-list').addEventListener('change', async (e) => {
  const seq = activeMessageSeq();
  if (!seq) return;
  const offsetInput = e.target.closest('.timing-ramp-day-offset-input');
  const typeInput = e.target.closest('.message-seq-step-type-input');
  const messageInput = e.target.closest('.message-seq-step-message-input');
  const mediaInput = e.target.closest('.message-seq-step-media-input');
  const target = offsetInput || typeInput || messageInput || mediaInput;
  if (!target) return;
  const steps = seq.followups.filter(f => f.phase === messageSeqState.phase).sort((a, b) => a.step - b.step);
  const i = Number(target.dataset.index);
  if (offsetInput) {
    const newOffset = Math.max(1, Math.round(Number(offsetInput.value)) || 1);
    const delta = (steps[i - 1].dayOffset + newOffset) - steps[i].dayOffset;
    for (let j = i; j < steps.length; j++) steps[j].dayOffset += delta;
  }
  if (typeInput) steps[i].type = typeInput.value;
  if (messageInput) steps[i].message = messageInput.value;
  if (mediaInput) steps[i].mediaNote = mediaInput.value;
  await saveMessageSeqSteps(seq);
  if (typeInput) renderMessageSeqSteps(seq); // type change toggles the media-note field's visibility
});

$('#message-seq-steps-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('.timing-ramp-day-delete-btn');
  if (!btn) return;
  const seq = activeMessageSeq();
  if (!seq) return;
  if (!confirm('Remove this step?')) return;
  const otherPhaseSteps = seq.followups.filter(f => f.phase !== messageSeqState.phase);
  const thisPhaseSteps = seq.followups.filter(f => f.phase === messageSeqState.phase).sort((a, b) => a.step - b.step);
  thisPhaseSteps.splice(Number(btn.dataset.index), 1);
  seq.followups = [...otherPhaseSteps, ...thisPhaseSteps];
  await saveMessageSeqSteps(seq);
  renderMessageSeqSteps(seq);
});

$('#message-seq-step-add-btn').addEventListener('click', async () => {
  const seq = activeMessageSeq();
  if (!seq) return;
  const steps = seq.followups.filter(f => f.phase === messageSeqState.phase).sort((a, b) => a.step - b.step);
  let dayOffset;
  if (steps.length === 0) {
    const first = prompt('How many days after this phase starts?', '1');
    if (first === null) return;
    dayOffset = Math.max(0, Math.round(Number(first)) || 0);
  } else {
    const lastDay = steps[steps.length - 1].dayOffset;
    const offsetInput = prompt(`How many days after day ${lastDay}?`, '1');
    if (offsetInput === null) return;
    dayOffset = lastDay + Math.max(1, Math.round(Number(offsetInput)) || 1);
  }
  const otherPhaseSteps = seq.followups.filter(f => f.phase !== messageSeqState.phase);
  seq.followups = [...otherPhaseSteps, ...steps, { phase: messageSeqState.phase, step: steps.length + 1, dayOffset, type: 'text', message: '', mediaNote: null }];
  await saveMessageSeqSteps(seq);
  renderMessageSeqSteps(seq);
});

$('#open-message-sequences-btn').addEventListener('click', () => showView('message-sequences'));
$('#message-seq-back-btn').addEventListener('click', () => showView('settings'));

$('#message-seq-new-btn').addEventListener('click', async () => {
  const name = prompt('Name for the new sequence:');
  if (!name || !name.trim()) return;
  try {
    const result = await fetchJson('/api/message-sequences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim() })
    });
    await loadMessageSequences(result.id);
  } catch (err) {
    alert(`Could not create sequence: ${err.message}`);
  }
});

$('#message-seq-duplicate-btn').addEventListener('click', async () => {
  const seq = activeMessageSeq();
  if (!seq) return;
  const name = prompt('Name for the duplicate:', `${seq.name} (copy)`);
  if (!name || !name.trim()) return;
  try {
    const result = await fetchJson('/api/message-sequences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim(), duplicateFrom: seq.id })
    });
    await loadMessageSequences(result.id);
  } catch (err) {
    alert(`Could not duplicate sequence: ${err.message}`);
  }
});

$('#message-seq-rename-btn').addEventListener('click', async () => {
  const seq = activeMessageSeq();
  if (!seq) return;
  const name = prompt('Rename sequence:', seq.name);
  if (!name || !name.trim() || name.trim() === seq.name) return;
  try {
    await fetchJson(`/api/message-sequences/${seq.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim() })
    });
    await loadMessageSequences(seq.id);
  } catch (err) {
    alert(`Could not rename sequence: ${err.message}`);
  }
});

$('#message-seq-delete-btn').addEventListener('click', async () => {
  const seq = activeMessageSeq();
  if (!seq) return;
  if (seq.accountsUsing.length > 0) {
    alert(`Can't delete "${seq.name}" — ${seq.accountsUsing.map(a => '@' + a.username).join(', ')} ${seq.accountsUsing.length === 1 ? 'is' : 'are'} still using it. Reassign first.`);
    return;
  }
  if (!confirm(`Delete "${seq.name}"? This can't be undone.`)) return;
  try {
    await fetchJson(`/api/message-sequences/${seq.id}`, { method: 'DELETE' });
    messageSeqState.activeId = null;
    await loadMessageSequences();
  } catch (err) {
    alert(`Could not delete sequence: ${err.message}`);
  }
});

loadNotifications();
