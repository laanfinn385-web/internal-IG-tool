const state = {
  profiles: [],      // parsed from URL input for the current session
  index: 0,           // current profile index
  results: [],         // {profile, status, template, message} for finished profiles this session
  viewsThreshold: 1000,  // overwritten from the server (Settings page) during init
  // Which session UI this is: 'ig_message' | 'li_message' (full swipeable
  // dashboard, with or without the IG-specific stats/suggestion UI) or
  // 'li_engagement' | 'li_connection' (the simple name+link+2-buttons card).
  sessionKind: 'ig_message',
  // Home's "reach N sent" flow vs the Leads page's "selected leads only" flow.
  // 'fixed' = exactly this list, no top-up (leads-selection). 'goal' = keep
  // fetching replacement leads on every disqualify until sentCount reaches
  // sessionTarget, or the available-leads pool runs dry.
  sessionMode: 'fixed',
  sessionTarget: null,
  sentCount: 0,
  outOfLeads: false,
  // Set only for a combi session: { liLeads } — the not-yet-started LinkedIn
  // batch, held here until the Instagram portion (state.profiles) finishes.
  combi: null,
  // True when this session was launched via "Start daily goal session" —
  // tags any resulting quit-save so Home can find it again and offer
  // "Continue" instead of "Start" (see loadHome/renderDailyGoal).
  isDailyGoal: false,
  // The Instagram account currently sending, and today's running count for
  // it — unused for LinkedIn session kinds. todaySentCount comes back from
  // each /api/outreach response so decide() never needs a second round-trip
  // just to check whether that send hit the account's daily cap.
  igAccountId: null,
  igAccountUsername: null,
  igAccountTodaySentCount: 0,
  // Set only while sitting on the "switching accounts" cooldown screen
  // (before it's been handed off to a saved session via "Go back to home") —
  // see showIgAccountLimitPause/renderIgCooldownBanner.
  igCooldownUntil: null,
  igCooldownAccountId: null,
  // In-session pacing (Instagram only) — real people don't send DMs
  // back-to-back for hours, so the active account's assigned Timing
  // sequence's pacing-block pattern (send N, pause, send N, pause...) is
  // walked throughout the session, looping once it reaches the end. Which
  // block is currently accumulating sends is tracked by index into that
  // pattern (looked up live via igAccountId, not duplicated into state);
  // currentBlockThreshold is picked fresh (randomized within that block's
  // min-max) whenever a new send-block starts.
  pacingBlockIndex: 0,
  sendsInCurrentBlock: 0,
  currentBlockThreshold: null,
  pacingBreakUntil: null,
  // Which pause block is currently showing (its label/message/range) — a
  // separate index from pacingBlockIndex, which is already pointing at
  // wherever sending resumes *after* this pause completes.
  activePauseBlockIndex: null,
  // "Always include at least one scroll break" (a Timing sequence setting)
  // — hadPacingBreakThisSession tracks whether any pause (natural or
  // forced) has happened yet, so shouldForceEndOfSessionBreak() only forces
  // one if the session is about to end without ever having had one.
  // pacingBreakIsFinal marks a forced end-of-session pause specifically, so
  // its own "Continue" ends the session instead of resuming the next lead.
  hadPacingBreakThisSession: false,
  pacingBreakIsFinal: false,
  // Where a pacing break's "Continue" should return to — 'session' (the
  // normal reach-out dashboard) or 'followups' (the Follow-ups queue, which
  // shares this same pacing clock — see recordIgSendForPacing). Reset back
  // to 'session' once consumed, same lifecycle as pacingBreakIsFinal.
  pacingBreakSource: 'session'
};

// ---------- WORKSPACES (profiles) ----------
// Client identity for a no-auth, single-user-per-browser app — "workspace"
// internally (variable/header/table names) to avoid colliding with this
// file's own unrelated state.profiles/currentProfile() (the queued leads in
// an active outreach session); the UI-facing label is "Profile", matching
// the sidebar switcher. Sent as the X-Workspace-Id header on every request
// (see fetchJson) — the server falls back to its own seeded default if this
// is ever null, so the app still works before loadWorkspaces() resolves it
// on first load.
const ACTIVE_WORKSPACE_KEY = 'outreach_active_workspace_id';
let activeWorkspaceId = localStorage.getItem(ACTIVE_WORKSPACE_KEY) || null;
let workspacesCache = [];

function setActiveWorkspaceId(id) {
  activeWorkspaceId = id;
  try { localStorage.setItem(ACTIVE_WORKSPACE_KEY, id); } catch (e) { /* storage unavailable — falls back to the server's own default next load */ }
}

function activeWorkspace() {
  return workspacesCache.find(w => w.id === activeWorkspaceId) || null;
}

// Called first thing in init() — resolves which profile is active before
// anything else loads (session restoration, account/sequence caches, etc.
// all key off activeWorkspaceId). If the stored id is stale (archived from
// another tab/device) or this is the very first load ever, falls back to
// whichever workspace the server considers its default.
async function loadWorkspaces() {
  try {
    const data = await fetchJson('/api/workspaces');
    workspacesCache = data.workspaces || [];
  } catch (e) {
    console.error('Could not load profiles', e);
    workspacesCache = [];
  }
  if (!activeWorkspace() && workspacesCache.length > 0) {
    setActiveWorkspaceId(workspacesCache[0].id);
  }
  return workspacesCache;
}

function workspacePhotoHtml(w) {
  if (w.pictureUrl) return `<img class="account-photo" src="${escapeHtml(w.pictureUrl)}" alt="">`;
  const letter = (w.name || '?').charAt(0).toUpperCase();
  return `<div class="account-photo account-photo-placeholder">${escapeHtml(letter)}</div>`;
}

// Replaces the sidebar's old static branding — shows the active profile's
// picture/name and lists every profile in the dropdown. Switching (or
// creating) a profile reloads the whole page rather than trying to
// surgically re-scope this app's many long-lived module-level caches
// (igAccountsCache, messageSequencesCache, leadsState, settingsState, etc.)
// — simplest way to guarantee nothing from the old profile lingers.
function renderSidebarProfileSwitcher() {
  const current = activeWorkspace();
  $('#profile-switcher-avatar').innerHTML = current ? workspacePhotoHtml(current) : '';
  $('#profile-switcher-name').textContent = current ? current.name : 'Choose a profile';
  $('#profile-switcher-list').innerHTML = workspacesCache.map(w => `
    <button type="button" class="profile-switcher-item${w.id === activeWorkspaceId ? ' active' : ''}" data-workspace-id="${w.id}">
      ${workspacePhotoHtml(w)}
      <span>${escapeHtml(w.name)}</span>
    </button>`).join('');

  // A client-account profile (permanent, decided at creation — see the
  // New profile modal) gets a completely different sidebar/nav shell —
  // not just one extra nav item bolted onto the standard one — per the
  // user's own explicit confirmation of the Backend design's full shell.
  const isClient = !!(current && current.isClientAccount);
  $('#sidebar').classList.toggle('hidden', isClient);
  $('#backend-sidebar').classList.toggle('hidden', !isClient);
  if (isClient) {
    const firstName = current.clientFirstName || current.name;
    $('#backend-sidebar-initial').textContent = (firstName[0] || '?').toUpperCase();
    $('#backend-sidebar-name').textContent = firstName + (current.clientLastName ? ` ${current.clientLastName}` : '');
    const rella = $('#backend-nav-rella');
    if (current.clientRellaUrl) { rella.href = current.clientRellaUrl; rella.classList.remove('hidden'); }
    else rella.classList.add('hidden');
    const landing = $('#backend-nav-landing');
    if (current.clientLandingUrl) {
      landing.href = /^https?:\/\//i.test(current.clientLandingUrl) ? current.clientLandingUrl : `https://${current.clientLandingUrl}`;
      landing.classList.remove('hidden');
    } else landing.classList.add('hidden');
  } else if (current) {
    // Remembered so "Exit Studio" (Backend sidebar) can return here
    // specifically, rather than guessing at whichever non-client profile
    // happens to come first.
    localStorage.setItem(LAST_OWN_WORKSPACE_KEY, current.id);
  }

  // "Enter Studio" only makes sense once at least one client-account
  // profile actually exists to jump into. Both it and the Backend
  // sidebar's own "Switch client" share the same richer row (avatar,
  // name, "Client since <month>", a checkmark on the active one).
  const clientWorkspaces = workspacesCache.filter(w => w.isClientAccount);
  $('#enter-studio-wrap').classList.toggle('hidden', clientWorkspaces.length === 0);
  const clientListHtml = clientWorkspaces.map(clientSwitcherItemHtml).join('');
  $('#enter-studio-list').innerHTML = clientListHtml;
  $('#client-switcher-list').innerHTML = clientListHtml;
}

function clientSwitcherItemHtml(w) {
  const firstName = w.clientFirstName || w.name;
  const since = w.clientSince ? new Date(w.clientSince).toLocaleDateString('en-GB', { month: 'long' }) : null;
  const active = w.id === activeWorkspaceId;
  return `
    <button type="button" class="profile-switcher-item${active ? ' active' : ''}" data-workspace-id="${w.id}">
      ${workspacePhotoHtml(w)}
      <span class="profile-switcher-item-text">
        <span class="name">${escapeHtml(firstName + (w.clientLastName ? ` ${w.clientLastName}` : ''))}</span>
        ${since ? `<span class="sub">Client since ${since}</span>` : ''}
      </span>
      ${active ? '<span class="profile-switcher-item-check">✓</span>' : ''}
    </button>`;
}

// Applied once, right after loadWorkspaces() resolves the active profile —
// switching profiles always reloads the whole page, so this never needs to
// re-run mid-session. Deliberately just hides the disabled platform's own
// option everywhere it appears (tabs, radios, checkboxes, Settings cards)
// rather than also trying to collapse "All"-style umbrella tabs or reset
// each page's own platform-filter default — those still work fine on
// whatever's left since there's nothing on the other platform to show
// anyway; this keeps the change a pure visibility pass, no risk of
// interfering with each page's own distinct filter-state logic.
function applyPlatformVisibility() {
  const ws = activeWorkspace();
  const igOn = !ws || ws.instagramEnabled;
  const liOn = !ws || ws.linkedinEnabled;
  if (igOn && liOn) return;

  $all('[data-platform="instagram"]').forEach(el => el.classList.toggle('hidden', !igOn));
  $all('[data-platform="linkedin"]').forEach(el => el.classList.toggle('hidden', !liOn));
  $all('[data-session-platform="instagram"]').forEach(el => el.classList.toggle('hidden', !igOn));
  $all('[data-session-platform="linkedin"]').forEach(el => el.classList.toggle('hidden', !liOn));
  $all('[data-session-platform="combi"]').forEach(el => el.classList.toggle('hidden', !(igOn && liOn)));
  $all('[data-type-filter="instagram"]').forEach(el => el.classList.toggle('hidden', !igOn));
  $all('[data-type-filter="linkedin"]').forEach(el => el.classList.toggle('hidden', !liOn));
  $all('[data-type-filter="combi"]').forEach(el => el.classList.toggle('hidden', !(igOn && liOn)));
  $all('[data-mode="openers"]').forEach(el => el.classList.toggle('hidden', !igOn)); // Analytics' opener A/B tab — Instagram only

  // Add-lead / CSV-mapping radios default to Instagram in the raw HTML —
  // hiding the disabled one isn't enough if it's also the one still checked.
  if (!igOn) {
    $('#add-platform-instagram').closest('.radio-label').classList.add('hidden');
    $('#add-platform-linkedin').checked = true;
    $('#mapping-platform-instagram').closest('.radio-label').classList.add('hidden');
    $('#mapping-platform-linkedin').checked = true;
  }
  if (!liOn) {
    $('#add-platform-linkedin').closest('.radio-label').classList.add('hidden');
    $('#mapping-platform-linkedin').closest('.radio-label').classList.add('hidden');
  }
  if (!igOn) $('#delete-platform-instagram').closest('.radio-label').classList.add('hidden');
  if (!liOn) $('#delete-platform-linkedin').closest('.radio-label').classList.add('hidden');

  // Settings cards — Instagram-only systems (accounts, Timing/Messaging
  // sequences) vs LinkedIn's own separate follow-up template system.
  if (!igOn) {
    $('#settings-accounts-card').classList.add('hidden');
    $('#open-timing-sequences-btn').classList.add('hidden');
    $('#open-message-sequences-btn').classList.add('hidden');
  }
  if (!liOn) {
    $('#settings-linkedin-followups-card').classList.add('hidden');
  }
}

// Every dropdown panel below (#profile-switcher-dropdown,
// #client-switcher-dropdown, #enter-studio-dropdown, #notif-dropdown in
// followups.js) lives as a position:fixed element OUTSIDE both sidebars
// (see index.html) — not nested inside #sidebar or #backend-sidebar —
// because a display:none ancestor hides its entire subtree regardless
// of a descendant's own classes, and exactly one of those two sidebars
// is always display:none. Each panel is positioned fresh against
// whichever trigger button opened it (their position differs between
// expanded/collapsed, and between the standard/Backend sidebar).
function positionDropdown(dropdown, anchorBtn) {
  const btnBox = anchorBtn.getBoundingClientRect();
  dropdown.style.left = `${btnBox.left}px`;
  dropdown.style.top = `${btnBox.bottom + 6}px`;
}

function toggleProfileSwitcherDropdown(show, anchorBtn) {
  const dropdown = $('#profile-switcher-dropdown');
  if (show) positionDropdown(dropdown, anchorBtn || $('#profile-switcher-btn'));
  dropdown.classList.toggle('hidden', !show);
}

function closeAllSwitcherDropdowns() {
  toggleProfileSwitcherDropdown(false);
  $('#client-switcher-dropdown').classList.add('hidden');
  $('#enter-studio-dropdown').classList.add('hidden');
}

$('#profile-switcher-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  const isHidden = $('#profile-switcher-dropdown').classList.contains('hidden');
  closeAllSwitcherDropdowns();
  if (isHidden) toggleProfileSwitcherDropdown(true, e.currentTarget);
});

// Since the panels no longer live inside .profile-switcher (see above),
// a click landing inside one of them no longer passes
// closest('.profile-switcher') either — checked directly by id instead.
document.addEventListener('click', (e) => {
  if (
    !e.target.closest('.profile-switcher') &&
    !e.target.closest('#profile-switcher-dropdown') &&
    !e.target.closest('#client-switcher-dropdown') &&
    !e.target.closest('#enter-studio-dropdown')
  ) closeAllSwitcherDropdowns();
});

$('#profile-switcher-list').addEventListener('click', (e) => {
  const item = e.target.closest('.profile-switcher-item');
  if (!item) return;
  const id = item.dataset.workspaceId;
  closeAllSwitcherDropdowns();
  if (id === activeWorkspaceId) return;
  setActiveWorkspaceId(id);
  location.reload();
});

// "Enter Studio" (standard sidebar) / "Exit Studio" (Backend sidebar) —
// a clean, explicit pair of doors between a normal outreach profile and
// a client's Backend shell, rather than relying on digging through the
// full profile-switcher list each time. outreach_last_own_workspace_id
// is kept up to date in renderSidebarProfileSwitcher() every time a
// non-client profile is the active one, so Exit Studio always returns
// to wherever the user actually came from.
const LAST_OWN_WORKSPACE_KEY = 'outreach_last_own_workspace_id';

$('#enter-studio-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  const dropdown = $('#enter-studio-dropdown');
  const isHidden = dropdown.classList.contains('hidden');
  closeAllSwitcherDropdowns();
  if (isHidden) {
    positionDropdown(dropdown, e.currentTarget);
    dropdown.classList.remove('hidden');
  }
});

$('#enter-studio-list').addEventListener('click', (e) => switchFromStudioList(e, '#enter-studio-dropdown'));

// Backend sidebar's own "Switch client" — opens a dedicated client-only
// dropdown (see index.html) instead of the generic all-profiles one.
$('#backend-profile-switcher-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  const dropdown = $('#client-switcher-dropdown');
  const isHidden = dropdown.classList.contains('hidden');
  closeAllSwitcherDropdowns();
  if (isHidden) {
    positionDropdown(dropdown, e.currentTarget);
    dropdown.classList.remove('hidden');
  }
});

$('#client-switcher-list').addEventListener('click', (e) => switchFromStudioList(e, '#client-switcher-dropdown'));

function switchFromStudioList(e, dropdownSel) {
  const item = e.target.closest('.profile-switcher-item');
  if (!item) return;
  const id = item.dataset.workspaceId;
  $(dropdownSel).classList.add('hidden');
  if (id === activeWorkspaceId) return;
  setActiveWorkspaceId(id);
  location.reload();
}

// "+ Make new client portal" — same New profile modal used everywhere
// else, just pre-set to a client account since that's clearly the
// intent of clicking this specific row.
$('#client-switcher-new-btn').addEventListener('click', () => {
  $('#client-switcher-dropdown').classList.add('hidden');
  resetNewProfileModal();
  $('#new-profile-is-client').checked = true;
  $('#new-profile-client-fields').classList.remove('hidden');
  $('#new-profile-modal').classList.remove('hidden');
});

$('#exit-studio-btn').addEventListener('click', () => {
  const lastId = localStorage.getItem(LAST_OWN_WORKSPACE_KEY);
  const lastStillValid = lastId && workspacesCache.some(w => w.id === lastId && !w.isClientAccount);
  const target = lastStillValid ? lastId : (workspacesCache.find(w => !w.isClientAccount) || {}).id;
  if (!target) { alert('No non-client profile to switch back to.'); return; }
  if (target === activeWorkspaceId) return;
  setActiveWorkspaceId(target);
  location.reload();
});

// ---------- New profile modal ----------
let pendingNewProfileImageUrl = null;

function resetNewProfileModal() {
  $('#new-profile-name').value = '';
  $('#new-profile-image').value = '';
  $('#new-profile-image-status').classList.add('hidden');
  $('#new-profile-instagram').checked = true;
  $('#new-profile-linkedin').checked = true;
  $('#new-profile-is-client').checked = false;
  $('#new-profile-client-first-name').value = '';
  $('#new-profile-client-last-name').value = '';
  $('#new-profile-client-fields').classList.add('hidden');
  $('#new-profile-error').classList.add('hidden');
  pendingNewProfileImageUrl = null;
}

$('#new-profile-is-client').addEventListener('change', (e) => {
  $('#new-profile-client-fields').classList.toggle('hidden', !e.target.checked);
});

$('#profile-switcher-new-btn').addEventListener('click', () => {
  toggleProfileSwitcherDropdown(false);
  resetNewProfileModal();
  $('#new-profile-modal').classList.remove('hidden');
});

$('#new-profile-cancel-btn').addEventListener('click', () => {
  $('#new-profile-modal').classList.add('hidden');
});

// fileToBase64 — defined in public/followups.js (already used there for an
// Instagram account's photo), reused here for a profile picture via the
// same shared-global-scope pattern the rest of this app already relies on.
$('#new-profile-image').addEventListener('change', async () => {
  const file = $('#new-profile-image').files[0];
  const statusEl = $('#new-profile-image-status');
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
    pendingNewProfileImageUrl = data.url;
    statusEl.textContent = '✓ Uploaded';
  } catch (e) {
    pendingNewProfileImageUrl = null;
    statusEl.textContent = `Could not upload (${e.message})`;
  }
});

$('#new-profile-create-btn').addEventListener('click', async () => {
  const name = $('#new-profile-name').value.trim();
  const errorEl = $('#new-profile-error');
  if (!name) {
    errorEl.textContent = 'A name is required.';
    errorEl.classList.remove('hidden');
    return;
  }
  const instagramEnabled = $('#new-profile-instagram').checked;
  const linkedinEnabled = $('#new-profile-linkedin').checked;
  if (!instagramEnabled && !linkedinEnabled) {
    errorEl.textContent = 'Select at least one platform.';
    errorEl.classList.remove('hidden');
    return;
  }
  const isClientAccount = $('#new-profile-is-client').checked;
  const btn = $('#new-profile-create-btn');
  btn.disabled = true;
  try {
    const data = await fetchJson('/api/workspaces', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name, pictureUrl: pendingNewProfileImageUrl, instagramEnabled, linkedinEnabled,
        isClientAccount,
        clientFirstName: isClientAccount ? $('#new-profile-client-first-name').value.trim() : undefined,
        clientLastName: isClientAccount ? $('#new-profile-client-last-name').value.trim() : undefined
      })
    });
    setActiveWorkspaceId(data.id);
    location.reload();
  } catch (e) {
    btn.disabled = false;
    errorEl.textContent = `Could not create profile: ${e.message}`;
    errorEl.classList.remove('hidden');
  }
});

// Both localStorage keys below fold in the active workspace id — each
// profile's in-progress session (and its opener/wording-rotation memory)
// is completely independent, exactly like everything else about a profile.
function sessionStorageKey() {
  return `outreach_session_v1__${activeWorkspaceId || 'default'}`;
}

// Persist the in-progress session so an accidental refresh/tab-close doesn't
// wipe unsaved profile data (already-decided profiles are safe server-side;
// this covers the one currently being filled in).
function saveSession() {
  try {
    localStorage.setItem(sessionStorageKey(), JSON.stringify({
      profiles: state.profiles,
      index: state.index,
      results: state.results,
      sessionKind: state.sessionKind,
      sessionMode: state.sessionMode,
      sessionTarget: state.sessionTarget,
      sentCount: state.sentCount,
      outOfLeads: state.outOfLeads,
      combi: state.combi,
      isDailyGoal: state.isDailyGoal,
      igAccountId: state.igAccountId,
      igAccountUsername: state.igAccountUsername,
      igAccountTodaySentCount: state.igAccountTodaySentCount,
      igCooldownUntil: state.igCooldownUntil,
      igCooldownAccountId: state.igCooldownAccountId,
      pacingBlockIndex: state.pacingBlockIndex,
      sendsInCurrentBlock: state.sendsInCurrentBlock,
      currentBlockThreshold: state.currentBlockThreshold,
      pacingBreakUntil: state.pacingBreakUntil,
      activePauseBlockIndex: state.activePauseBlockIndex,
      hadPacingBreakThisSession: state.hadPacingBreakThisSession,
      pacingBreakIsFinal: state.pacingBreakIsFinal
    }));
  } catch (e) { /* storage full or unavailable — non-fatal */ }
}

function loadSession() {
  try {
    const raw = localStorage.getItem(sessionStorageKey());
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function clearSession() {
  localStorage.removeItem(sessionStorageKey());
}

function $(sel) { return document.querySelector(sel); }
function $all(sel) { return Array.from(document.querySelectorAll(sel)); }

// ---------- Shared lead/account avatar tone (redesign-v2) ----------
// A deterministic hash → one of a fixed warm-beige palette, so the same
// lead/account always gets the same color without storing one — reused
// everywhere a circular initials avatar shows up (session, leads, saved
// sessions, follow-ups). Same palette/algorithm as the source Claude
// Design file's own TONES/hash(), for visual consistency with it.
const AVATAR_TONES = ['#E8E2DA', '#E9DACB', '#EFDDD0', '#DED6CD', '#E6DCD2', '#F0E3D6'];
function hashStr(str) {
  let h = 7;
  for (let i = 0; i < (str || '').length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return Math.abs(h);
}
function toneForId(id) { return AVATAR_TONES[hashStr(id) % AVATAR_TONES.length]; }
function initialsFor(name) {
  const words = (name || '?').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  return ((words[0][0] || '') + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
}

// ---------- Shared platform helpers ----------
// LinkedIn leads have no username (there's no equivalent handle concept) and
// no public DM deep-link scheme the way ig.me/m/ exists for Instagram — these
// two helpers are the one place that distinction lives, used everywhere the
// code would otherwise hardcode "@username" or an ig.me link (leads table,
// follow-up cards, end-screen/saved-session result lists, the dashboard DM
// button). `entry` is any lead-shaped object (a lead record, a session
// profile, a follow-up-due row) with platform/username/fullName/profileUrl.
function leadDisplayName(entry) {
  if (entry.platform === 'linkedin') return entry.fullName || entry.profileUrl || 'Unknown';
  return entry.username ? `@${entry.username}` : (entry.fullName || 'Unknown');
}

function leadDmUrl(entry) {
  if (entry.platform === 'linkedin') return entry.profileUrl || '#';
  // Threads has no public DM-deeplink scheme like ig.me/m/ — the profile
  // page itself is the best available link.
  if (entry.platform === 'threads') return entry.profileUrl || (entry.username ? `https://www.threads.net/@${entry.username}` : '#');
  return entry.username ? `https://ig.me/m/${entry.username}` : (entry.profileUrl || '#');
}

// ---------- Message composition & wording rotation ----------
// Instagram can flag near-identical DMs sent over and over. Each template
// category is split into 4 sentence slots — opener/hook/value/cta — each with
// several independently-worded versions written specifically for that
// category (see templates.js/pickPart's callers). A message is composed by
// drawing one version per slot, so a category with 4 versions per slot alone
// has 4^4 = 256 possible renderings — recombination does far more for
// variety than picking among whole pre-written messages ever could, while
// still keeping every slot's wording specific to its own category (an opener
// from one category can never end up in another).
//
// Each slot is drawn from its own shuffled "bag": every version in that slot
// gets used once before any repeat, and a repeat is never dealt back-to-back
// across a reshuffle. Persisted in localStorage (not sessionStorage) because
// the pattern Instagram sees spans every session you've ever sent from, not
// just today's batch.
function partRotationStorageKey() {
  return `template_part_rotation_v1__${activeWorkspaceId || 'default'}`;
}

function loadPartRotation() {
  try {
    return JSON.parse(localStorage.getItem(partRotationStorageKey())) || {};
  } catch (e) {
    return {};
  }
}

function savePartRotation(rotation) {
  try {
    localStorage.setItem(partRotationStorageKey(), JSON.stringify(rotation));
  } catch (e) { /* storage full or unavailable — non-fatal */ }
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Instagram no longer has an equivalent category system (see templates.js) —
// this only ever resolves LinkedIn's TEMPLATES_LINKEDIN now, but still takes
// a platform param since pickPart/renderMessageText are written generically.
function templatesFor(platform) {
  return platform === 'linkedin' ? TEMPLATES_LINKEDIN : {};
}

// Picks the next wording id for one slot (opener/hook/value/cta) of one
// template category, drawing from a shuffled "bag" that's refilled (and
// reshuffled) once emptied.
function pickPart(key, slot, platform) {
  const templates = templatesFor(platform);
  const parts = templates[key] && templates[key].parts && templates[key].parts[slot];
  if (!parts || parts.length === 0) return null;
  const allIds = parts.map(p => p.id);
  if (allIds.length === 1) return allIds[0];

  const rotation = loadPartRotation();
  const rotationKey = `${key}::${slot}`;
  let entry = rotation[rotationKey];
  if (!entry || !Array.isArray(entry.bag) || entry.bag.length === 0) {
    let bag = shuffle(allIds);
    // Avoid dealing the same wording twice in a row across a reshuffle boundary.
    if (entry && entry.last && bag[0] === entry.last) {
      [bag[0], bag[1]] = [bag[1], bag[0]];
    }
    entry = { bag, last: entry ? entry.last : null };
  }
  const id = entry.bag.shift();
  entry.last = id;
  rotation[rotationKey] = entry;
  savePartRotation(rotation);
  return id;
}

// Draws a fresh id for every slot of a template category — used whenever the
// category changes or the user asks for a different wording.
function pickAllParts(key, platform) {
  const partIds = {};
  MESSAGE_SLOTS.forEach(slot => { partIds[slot] = pickPart(key, slot, platform); });
  return partIds;
}

// Fetches JSON, applies a timeout, and throws a readable Error on any
// network failure, timeout, or non-2xx response (using the server's
// { error } message when present) instead of failing silently.
async function fetchJson(url, options, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // X-Workspace-Id scopes every request to the active profile — the one
    // change every one of this app's ~90 call sites gets for free, since
    // they all already funnel through here. Omitted when unknown (falls
    // back to the server's own seeded default) — never sent as an empty
    // string, which the server would just trim away anyway.
    const headers = { ...(options && options.headers) };
    if (activeWorkspaceId) headers['X-Workspace-Id'] = activeWorkspaceId;
    const res = await fetch(url, { ...(options || {}), headers, signal: controller.signal });
    let data = null;
    try { data = await res.json(); } catch (_) { /* empty or non-JSON body */ }
    if (!res.ok) {
      throw new Error((data && data.error) || `Server error (${res.status})`);
    }
    return data;
  } catch (e) {
    // The timeout/abort signal covers the whole request including body
    // parsing (a stalled body download used to slip past the old timeout).
    if (e.name === 'AbortError') throw new Error('Request timed out. Check your connection and try again.');
    if (e instanceof TypeError) throw new Error('Network error — check your connection and try again.');
    throw e; // already a descriptive Error (e.g. from the res.ok check above)
  } finally {
    clearTimeout(timer);
  }
}

const CP_ADMIN_VIEWS = ['cp-home', 'cp-scripting', 'cp-outreach', 'cp-scripts'];

function showView(name) {
  $all('.view').forEach(v => v.classList.add('hidden'));
  $(`#view-${name}`).classList.remove('hidden');
  $all('.navbtn').forEach(btn => btn.classList.toggle('active', btn.dataset.nav === name));
  // Shared "you're editing their portal" banner — only exists once, above
  // all four cp-* screens (see index.html), not nested inside any one of
  // them, so it isn't covered by the .view hide/show loop above.
  $('#cp-banner').classList.toggle('hidden', !CP_ADMIN_VIEWS.includes(name));
  if (name === 'home') { loadHome(); loadNotifications(); refreshHomeSessionAccountRow(); }
  if (name === 'leads') { loadLeads(); loadNotifications(); }
  if (name === 'analytics') loadAnalytics(currentRange);
  if (name === 'settings') loadSettingsPage();
  if (name === 'saved-sessions') loadSavedSessions();
  if (name === 'timing-sequences') loadTimingSequences();
  if (name === 'message-sequences') loadMessageSequences();
  if (CP_ADMIN_VIEWS.includes(name)) loadClientPortalAdmin(name);
}

$('#settings-btn').addEventListener('click', () => showView('settings'));

// Guarded on dataset.nav — #enter-studio-btn reuses .navbtn purely for
// its look (it opens a dropdown, not a view) and deliberately carries no
// data-nav; without this guard it would call showView(undefined), which
// hides every view and then throws trying to unhide "view-undefined".
$all('.navbtn').forEach(btn => {
  if (!btn.dataset.nav) return;
  btn.addEventListener('click', () => showView(btn.dataset.nav));
});

const SIDEBAR_COLLAPSED_KEY = 'outreach_sidebar_collapsed';
if (localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1') $('#sidebar').classList.add('collapsed');
$('#sidebar-toggle').addEventListener('click', () => {
  const collapsed = $('#sidebar').classList.toggle('collapsed');
  localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0');
});

const BACKEND_SIDEBAR_COLLAPSED_KEY = 'outreach_backend_sidebar_collapsed';
if (localStorage.getItem(BACKEND_SIDEBAR_COLLAPSED_KEY) === '1') $('#backend-sidebar').classList.add('collapsed');
$('#backend-sidebar-toggle').addEventListener('click', () => {
  const collapsed = $('#backend-sidebar').classList.toggle('collapsed');
  localStorage.setItem(BACKEND_SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0');
  $('#backend-sidebar-chev').innerHTML = collapsed ? '<path d="m9 18 6-6-6-6"></path>' : '<path d="m15 18-6-6 6-6"></path>';
});

// ---------- HOME ----------

function showOverviewTooltip(tooltipEl, wrapEl, x, y, html) {
  const wrapBox = wrapEl.getBoundingClientRect();
  tooltipEl.innerHTML = html;
  tooltipEl.style.left = `${x - wrapBox.left}px`;
  tooltipEl.style.top = `${y - wrapBox.top}px`;
  tooltipEl.classList.remove('hidden');
}

// A horizontal stacked bar (one flex segment per non-zero stage) plus a
// legend list underneath — same real stage data/colors the old donut used,
// just the flatter list-style treatment the redesign calls for.
function renderPipelineStackedBar(stageCounts) {
  const bar = $('#pipeline-stacked-bar');
  const legend = $('#pipeline-legend');
  const totalLabel = $('#pipeline-total-label');
  const counts = stageCounts || {};
  const stages = leadStagesCache || [];
  const total = stages.reduce((sum, s) => sum + (counts[s.key] || 0), 0);

  totalLabel.textContent = `${total.toLocaleString('en-US')} lead${total === 1 ? '' : 's'}`;

  bar.innerHTML = stages.filter(s => (counts[s.key] || 0) > 0).map(s => {
    const pct = total > 0 ? (counts[s.key] / total) * 100 : 0;
    return `<span class="home-pipeline-bar-seg" style="width:${pct}%;background:${s.color}" title="${escapeHtml(s.label)}: ${(counts[s.key] || 0).toLocaleString('en-US')}"></span>`;
  }).join('');

  legend.innerHTML = stages.map(s => {
    const count = counts[s.key] || 0;
    const pct = total > 0 ? Math.round((count / total) * 100) : 0;
    return `
      <div class="home-pipeline-legend-item">
        <span class="donut-legend-dot" style="background:${s.color}"></span>
        <span class="donut-legend-label">${escapeHtml(s.label)}</span>
        <span class="home-pipeline-legend-pct muted">${pct}%</span>
        <span class="donut-legend-count">${count.toLocaleString('en-US')}</span>
      </div>`;
  }).join('');
}

// Two independent rounded-pill bars per day (Instagram below, LinkedIn
// above, a 3px gap between them — not one fused stack), tallest-day-
// relative height, with today's x-axis label swapped for "Today".
function renderSendsBarChart(series) {
  const chart = $('#sends-bar-chart');
  if (!series || series.length === 0) { chart.innerHTML = ''; return; }
  const max = Math.max(1, ...series.map(s => s.count));
  chart.innerHTML = series.map((s, i) => {
    const isToday = i === series.length - 1;
    const igH = max > 0 ? (s.instagram / max) * 100 : 0;
    const liH = max > 0 ? (s.linkedin / max) * 100 : 0;
    const dayLabel = isToday ? 'Today' : new Date(s.date + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short' });
    return `
      <div class="home-bar-col" title="${escapeHtml(s.date)}: ${s.count} sent (${s.instagram} Instagram, ${s.linkedin} LinkedIn)">
        <span class="home-bar-value${isToday ? ' today' : ''}">${s.count || ''}</span>
        <div class="home-bar-stack">
          <span class="home-bar-seg li" style="height:${liH}%"></span>
          <span class="home-bar-seg ig${isToday ? ' today' : ''}" style="height:${igH}%"></span>
        </div>
        <span class="home-bar-day${isToday ? ' today' : ''}">${dayLabel}</span>
      </div>`;
  }).join('');
}

// Last-7-calendar-days day-dot strip on the streak pill — filled black for
// a day the goal was met, hollow (just a border) for one that wasn't, and
// today specifically turns the goal-reached red/orange when met (matching
// the ring/flame's own "hit it today" color) instead of plain black.
function renderStreakDots(streakDays) {
  const wrap = $('#home-streak-dots');
  if (!streakDays || streakDays.length === 0) { wrap.innerHTML = ''; return; }
  wrap.innerHTML = streakDays.map((d, i) => {
    const isToday = i === streakDays.length - 1;
    const isSunday = new Date(d.date + 'T00:00:00').getDay() === 0;
    const label = new Date(d.date + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'narrow' });
    let cls = '';
    if (d.met) {
      cls = d.frozen ? ' met frozen' : ' met';
      // The red "today, goal reached" treatment implies an actual send
      // happened — misleading on a Sunday, where it's just trivially met
      // (see goalMetOnDate) with nothing really sent. Reads as a plain
      // "met" dot like any other Sunday in the strip instead.
      if (isToday && !isSunday) cls += ' today';
    }
    return `
      <div class="home-streak-dot-col">
        <span class="home-streak-dot${cls}" title="${d.frozen ? 'Covered by a streak freeze' : ''}"></span>
        <span class="home-streak-dot-label muted">${label}</span>
      </div>`;
  }).join('');
}

// ---------- Streak history modal (click the streak pill on Home) ----------
let streakHistoryCache = null;

function formatStreakHistoryDate(dateStr) {
  return new Date(`${dateStr}T00:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

function renderStreakHistoryModal() {
  const cache = streakHistoryCache || { days: [], streak: 0, freezesAvailable: 0, freezeMax: 2 };
  $('#streak-history-title').textContent = `${cache.streak}-day streak`;
  $('#streak-history-sub').textContent = `${cache.freezesAvailable} of ${cache.freezeMax} streak freezes left — earn one back for every perfect 7-day run.`;
  const list = $('#streak-history-list');
  if (cache.days.length === 0) {
    list.innerHTML = '<p class="muted">No active streak yet — hit today\'s goal to start one.</p>';
    return;
  }
  // Newest first, easiest to scan "what happened most recently" first.
  list.innerHTML = cache.days.slice().reverse().map(d => {
    const cls = d.sunday ? (d.met ? ' met' : '') : (d.met ? (d.frozen ? ' met frozen' : ' met') : '');
    const tag = d.frozen ? '<span class="streak-history-row-tag">🧊 Freeze used</span>' : (d.sunday ? '<span class="streak-history-row-tag muted">Sunday — doesn\'t count either way</span>' : '');
    return `
      <div class="streak-history-row">
        <span class="home-streak-dot${cls}"></span>
        <span class="streak-history-row-date">${formatStreakHistoryDate(d.date)}</span>
        ${tag}
      </div>`;
  }).join('');
}

$('#home-streak-card').addEventListener('click', () => {
  renderStreakHistoryModal();
  $('#streak-history-modal').classList.remove('hidden');
});
$('#streak-history-close-btn').addEventListener('click', () => {
  $('#streak-history-modal').classList.add('hidden');
});

let homePlatformFilter = 'all';

$('#home-platform-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  $all('#home-platform-tabs .range-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  homePlatformFilter = btn.dataset.platform;
  loadHome();
});

// Purely presentational, computed client-side from the visitor's own clock
// — no server data needed, so it's set once per loadHome() call rather than
// living in /api/home's response.
function renderHomeGreeting() {
  const now = new Date();
  const weekday = now.toLocaleDateString('en-US', { weekday: 'long' });
  const month = now.toLocaleDateString('en-US', { month: 'long' });
  $('#home-date').textContent = `${weekday} ${now.getDate()} ${month}`;
  const hour = now.getHours();
  const greeting = hour < 5 ? 'Still up' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const ws = activeWorkspace();
  $('#home-greeting').textContent = ws ? `${greeting}, ${ws.name}.` : `${greeting}.`;
}

// Home's Conversion card is deliberately independent of the page's own
// platform filter tabs (always "All platforms", per its own label) and
// scoped to the current calendar month rather than all-time — reuses
// /api/analytics's existing range-scoped funnel instead of computing a
// second, differently-scoped version of the same rates server-side.
async function loadHomeConversion() {
  try {
    const data = await fetchJson('/api/analytics?range=month&platform=all');
    const f = data.funnel;
    $('#reply-rate-value').textContent = pctText(f.replyRate);
    $('#prr-value').textContent = pctText(f.prr);
    $('#asr-value').textContent = pctText(f.asr);
    $('#connections-sent-value').textContent = f.connectionsSent.toLocaleString('en-US');
    $('#connections-accepted-value').textContent = f.connectionsAccepted.toLocaleString('en-US');
    $('#car-value').textContent = pctText(f.car);
  } catch (e) {
    ['reply-rate-value', 'prr-value', 'asr-value', 'connections-sent-value', 'connections-accepted-value', 'car-value']
      .forEach(id => { $(`#${id}`).textContent = '–'; });
  }
}

async function loadHome() {
  renderHomeGreeting();
  try {
    const data = await fetchJson(`/api/home?platform=${homePlatformFilter}`);
    $('#streak-value').textContent = data.streak;
    $('#streak-stat-value').textContent = data.streak;
    // Sunday never breaks the streak (see goalMetOnDate, server-side) but
    // nothing was actually sent either — the flame lighting up and "today's
    // goal is hit" would both be misleading for a day that was never meant
    // to be worked, so it gets its own neutral message instead of either of
    // the normal hit/miss states.
    const isTodaySunday = !!(data.dailyGoal && data.dailyGoal.isTodaySunday);
    const todayMet = !isTodaySunday && !!data.streakTodayMet;
    $('#streak-flame').classList.toggle('lit', todayMet);
    $('#home-streak-flame-wrap').classList.toggle('lit', todayMet);
    $('#home-streak-sub').textContent = isTodaySunday
      ? 'Resting today — no reach-outs on Sundays.'
      : todayMet
        ? `Today's goal is hit — keep it going.`
        : `Hit today's goal to make it ${data.streak + 1}.`;
    const freezes = data.streakFreezesAvailable ?? 0;
    $('#home-streak-freezes').textContent = `🧊 ${freezes} freeze${freezes === 1 ? '' : 's'} left`;
    $('#longest-streak-sub').textContent = `Longest run: ${data.longestStreak} day${data.longestStreak === 1 ? '' : 's'}`;
    $('#week-value').textContent = data.last7Days;
    const weekSign = data.last7DaysPctChange > 0 ? '+' : '';
    $('#week-trend-sub').textContent = `${weekSign}${data.last7DaysPctChange}% on the week before`;
    $('#available-leads-value').textContent = data.availableLeads.toLocaleString('en-US');
    renderStreakDots(data.streakDays);
    streakHistoryCache = {
      days: data.streakHistoryDays || [],
      streak: data.streak,
      freezesAvailable: freezes,
      freezeMax: data.streakFreezeMax ?? 2
    };
    renderPipelineStackedBar(data.stageCounts);
    renderSendsBarChart(data.sendsTrend);
    renderDailyGoal(data.dailyGoal);
    const igReady = data.availableLeadsByPlatform ? data.availableLeadsByPlatform.instagram : 0;
    const liReady = data.availableLeadsByPlatform ? data.availableLeadsByPlatform.linkedin : 0;
    $('#home-session-subtitle').textContent = `${igReady.toLocaleString('en-US')} Instagram · ${liReady.toLocaleString('en-US')} LinkedIn leads ready`;
  } catch (e) {
    $('#streak-value').textContent = '–';
    $('#streak-stat-value').textContent = '–';
    $('#streak-flame').classList.remove('lit');
    $('#week-value').textContent = '–';
    $('#available-leads-value').textContent = '–';
  }
  loadHomeConversion();
}

// ---------- Daily goal ----------
let homeDailyGoalData = null;
const DAILY_GOAL_RING_CIRCUMFERENCE = 2 * Math.PI * 150; // r=150, matches the SVG circle in index.html

function renderDailyGoal(dailyGoal) {
  homeDailyGoalData = dailyGoal;
  const igGoal = dailyGoal.instagram;
  const liGoal = dailyGoal.linkedin;
  const totalGoal = igGoal + liGoal;
  const card = $('#daily-goal-card');
  const emptyState = $('#daily-goal-empty-state');
  const btn = $('#daily-goal-session-btn');
  const restEls = [$('.home-goal-ring-wrap'), $('#daily-goal-stats'), btn, $('#home-streak-card')];

  // totalGoal === 0 covers two very different situations: nothing's ever
  // been configured (the original "set one in Settings" empty state, where
  // there's genuinely no ring/streak to show), or "sync to accounts max
  // sends" IS on but every account's capacity is already fully spoken for
  // by today's follow-ups — a real, if surprising, outcome (see the
  // sync-goal subtraction logic server-side), not a blank slate. Only the
  // first case hides the ring and streak; the second still has a real
  // (if zero) goal and a real streak to show — the goal is trivially met
  // (see metThreshold server-side: goal <= 0 always counts as hit), so the
  // streak keeps extending on its own with nothing to send today.
  const zeroCapacityState = $('#daily-goal-zero-capacity-state');
  if (totalGoal === 0 && !dailyGoal.instagramSynced) {
    restEls.forEach(el => el && el.classList.add('hidden'));
    emptyState.classList.remove('hidden');
    zeroCapacityState.classList.add('hidden');
    return;
  }
  restEls.forEach(el => el && el.classList.remove('hidden'));
  emptyState.classList.add('hidden');
  zeroCapacityState.classList.toggle('hidden', totalGoal !== 0);

  const igDone = dailyGoal.todaySentInstagram;
  const liDone = dailyGoal.todayEngagedLinkedin;
  const totalDone = igDone + liDone;

  // No reach-outs go out on Sundays at all — showing a real "0 of 33 sent"
  // count, or worse the ring reading as "missed", would be misleading for a
  // day that was never meant to be worked. A plain dash instead, same spirit
  // as the streak not breaking on Sundays (see goalMetOnDate server-side).
  if (dailyGoal.isTodaySunday) {
    $('#daily-goal-ring-fill').style.strokeDashoffset = `${DAILY_GOAL_RING_CIRCUMFERENCE}`;
    $('#daily-goal-ring-done').textContent = '—';
    $('#daily-goal-ring-total').textContent = 'Sunday — no reach-outs';
    $('#daily-goal-ig-stat').classList.toggle('hidden', igGoal === 0);
    $('#daily-goal-ig-text').textContent = '—';
    $('#daily-goal-li-stat').classList.toggle('hidden', liGoal === 0);
    $('#daily-goal-li-text').textContent = '—';
    card.classList.remove('goal-reached');
    $('#daily-goal-ring-label').textContent = 'Daily goal';
    btn.disabled = false;
    btn.title = dailyGoal.savedSession ? 'Continue daily goal session' : 'Start daily goal session';
    return;
  }

  // A zero target (synced goal with no capacity left) reads as a complete
  // ring, not an empty one — there's nothing left to do, not 0% progress.
  const fraction = totalGoal > 0 ? Math.min(1, totalDone / totalGoal) : 1;
  $('#daily-goal-ring-fill').style.strokeDashoffset = `${DAILY_GOAL_RING_CIRCUMFERENCE * (1 - fraction)}`;
  $('#daily-goal-ring-done').textContent = totalDone.toLocaleString('en-US');
  $('#daily-goal-ring-total').textContent = `of ${totalGoal.toLocaleString('en-US')} sent`;

  $('#daily-goal-ig-stat').classList.toggle('hidden', igGoal === 0);
  $('#daily-goal-ig-text').textContent = `${igDone} of ${igGoal}${dailyGoal.instagramSynced ? ' (synced)' : ''}`;
  $('#daily-goal-li-stat').classList.toggle('hidden', liGoal === 0);
  $('#daily-goal-li-text').textContent = `${liDone} of ${liGoal}`;

  const igRemaining = Math.max(0, igGoal - igDone);
  const liRemaining = Math.max(0, liGoal - liDone);
  const goalReached = igRemaining === 0 && liRemaining === 0;
  card.classList.toggle('goal-reached', goalReached);
  $('#daily-goal-ring-label').textContent = goalReached ? 'Goal reached' : 'Daily goal';
  btn.disabled = goalReached;
  btn.title = goalReached ? 'Goal reached' : (dailyGoal.savedSession ? 'Continue daily goal session' : 'Start daily goal session');
}

// A daily-goal Instagram leg is sized to whichever is smaller: this
// account's share of the goal (the full remaining goal on a handoff, or an
// even split across every usable account on the first call — see
// beginOrContinueDailyGoalIg), or this one account's own remaining capacity
// for today — so a leg always ends exactly when one of those runs out,
// never partway through an oversized shared batch.
async function startLegForAccount(accountId, accountTarget, liRemaining, isHandoff) {
  const account = findIgAccount(accountId);
  const legTarget = Math.min(accountTarget, account ? account.effectiveRemainingForNewSends : accountTarget);
  if (liRemaining > 0) {
    await startCombiSession(legTarget, liRemaining, true, accountId, isHandoff);
  } else {
    await startSinglePlatformSession('instagram', legTarget, true, accountId, isHandoff);
  }
  // Both of the above silently write an insufficient-leads message into
  // #home-session-error and return (instead of throwing) when there aren't
  // enough leads — fine when called from the Home view itself, but this can
  // now also be called from the account-picker screen, where that banner is
  // invisible. Surface it as a real error so the caller can show it.
  const homeError = $('#home-session-error');
  if (!homeError.classList.contains('hidden')) {
    const message = homeError.textContent.trim();
    homeError.classList.add('hidden');
    throw new Error(message || 'Not enough leads available right now.');
  }
}

// Shared by the very first "Start daily goal session" click (isHandoff:
// false) and by finishInstagramPortion() once one account's own leg finishes
// (isHandoff: true) — decides whether the Instagram side of today's goal
// needs another leg at all, and if so, either auto-starts the one usable
// account (first click, single account — today's original one-click
// convenience) or shows the account-picker screen so the choice (or the
// "done, switching" handoff) is always visible. Returns true if this call
// handled things (started a leg, showed the picker, or showed the "no
// accounts" alert) — false only means "nothing more to do here", so the
// caller falls through to its own normal end screen.
async function beginOrContinueDailyGoalIg(liRemaining, isHandoff) {
  await loadHome();
  const igRemaining = Math.max(0, homeDailyGoalData.instagram - homeDailyGoalData.todaySentInstagram);
  if (igRemaining <= 0) return false;

  // Instagram-only — Threads accounts (and any custom-platform account)
  // don't participate in the daily-goal auto-leg flow (startLegForAccount
  // below always fetches Instagram leads), so only a real Instagram account
  // must ever be offered here even though others would otherwise pass
  // accountCanSendToday.
  const accounts = await loadIgAccounts(true);
  const usable = accounts.filter(a => (a.platform || 'instagram') === 'instagram' && accountCanSendToday(a));
  if (usable.length === 0) {
    if (isHandoff) return false;
    alert(accounts.length === 0
      ? 'Add an Instagram account in Settings before starting an Instagram session.'
      : "None of your Instagram accounts can send right now — they're either still warming up or already at today's limit.");
    return true;
  }
  // A saved session always goes through the picker (even with only one
  // usable account) instead of being auto-resumed — resuming silently,
  // with no way to instead start a different account or a fresh leg, is
  // exactly the "stuck on yesterday/last session with no way out" bug.
  const savedSession = !isHandoff ? homeDailyGoalData.savedSession : null;

  // Split the goal evenly across every usable account up front, rather than
  // one account absorbing the whole remaining target — a 30-send goal with
  // 2 usable accounts aims each at 15 (still capped by that account's own
  // remaining capacity, same as before). Only done on the *first* call: a
  // handoff after one leg finishes just offers whatever's actually left to
  // whichever account gets picked next, so an even split that already
  // played out as intended (each account naturally used up its own share)
  // doesn't get needlessly re-divided into smaller and smaller fractions.
  const perAccountTarget = isHandoff ? igRemaining : Math.ceil(igRemaining / usable.length);

  if (!isHandoff && usable.length === 1 && !savedSession) {
    await startLegForAccount(usable[0].id, perAccountTarget, liRemaining, false);
    return true;
  }
  showIgAccountPickerScreen({ isHandoff, igRemaining, perAccountTarget, liRemaining, usable, savedSession });
  return true;
}

// Stashed target numbers (+ the pending saved session, if any) for whichever
// account card gets clicked next — set fresh every time the picker is
// shown, read once by the click handler.
let igAccountPickerState = null;

function showIgAccountPickerScreen({ isHandoff, igRemaining, perAccountTarget, liRemaining, usable, savedSession }) {
  igAccountPickerState = { perAccountTarget, liRemaining, savedSession, isHandoff };
  const banner = $('#ig-account-picker-banner');
  const title = $('#ig-account-picker-title');
  const emoji = $('#ig-account-picker-emoji');
  const savedAccount = savedSession ? usable.find(a => a.id === savedSession.igCooldownAccountId) : null;
  if (isHandoff) {
    emoji.textContent = 'Switching accounts';
    title.textContent = 'Switching accounts';
    banner.textContent = `Finished with @${state.igAccountUsername || 'that account'} for today — ${state.sentCount} sent. ${igRemaining} more needed to hit today's Instagram goal.`;
    banner.classList.remove('hidden');
  } else if (savedSession) {
    emoji.textContent = 'Instagram';
    title.textContent = 'Continue where you left off, or start fresh';
    banner.textContent = savedAccount
      ? `You have a paused session for @${savedAccount.username} — resume it below, or pick a different account to start fresh instead.`
      : 'You have a paused session saved — resume it below, or pick an account to start fresh instead.';
    banner.classList.remove('hidden');
  } else {
    emoji.textContent = 'Instagram';
    title.textContent = 'Choose an account to start with';
    banner.classList.add('hidden');
  }
  // accountPhotoHtml/formatAccountAge — defined in followups.js, callable
  // here since every public/*.js file shares one global scope.
  $('#ig-account-picker-list').innerHTML = usable.map(a => {
    const seq = (messageSequencesCache || []).find(s => s.id === a.messageSequenceId);
    const seqName = seq ? seq.name : 'No sequence assigned';
    const isResumable = savedSession && savedSession.igCooldownAccountId === a.id;
    const legSize = Math.min(perAccountTarget, a.effectiveRemainingForNewSends);
    return `
      <button type="button" class="daily-goal-account-card" data-id="${a.id}">
        ${accountPhotoHtml(a)}
        <div class="daily-goal-account-card-main">
          <div class="daily-goal-account-card-username">@${escapeHtml(a.username)}</div>
          <div class="daily-goal-account-card-meta">
            ${escapeHtml(seqName)} · ${formatAccountAge(a.ageDays)}<br>
            ${isResumable ? 'Resume paused session →' : `${a.todaySentCount}/${a.dailyLimit} sent today · ${legSize} planned this leg`}
          </div>
        </div>
      </button>`;
  }).join('');
  showView('ig-account-picker');
}

$('#ig-account-picker-list').addEventListener('click', async (e) => {
  const card = e.target.closest('.daily-goal-account-card');
  if (!card || !igAccountPickerState) return;
  const { perAccountTarget, liRemaining, savedSession, isHandoff } = igAccountPickerState;
  if (savedSession && savedSession.igCooldownAccountId === card.dataset.id) {
    resumeSavedSession(savedSession);
    return;
  }
  $all('.daily-goal-account-card').forEach(c => c.disabled = true);
  try {
    await startLegForAccount(card.dataset.id, perAccountTarget, liRemaining, isHandoff);
  } catch (err) {
    alert(`Could not start this account's session: ${err.message}`);
    $all('.daily-goal-account-card').forEach(c => c.disabled = false);
  }
});

$('#ig-account-picker-home-btn').addEventListener('click', () => {
  igAccountPickerState = null;
  showView('home');
});

$('#daily-goal-session-btn').addEventListener('click', async () => {
  if (!homeDailyGoalData) return;
  const igRemaining = Math.max(0, homeDailyGoalData.instagram - homeDailyGoalData.todaySentInstagram);
  const liRemaining = Math.max(0, homeDailyGoalData.linkedin - homeDailyGoalData.todayEngagedLinkedin);
  if (igRemaining === 0 && liRemaining === 0) return;

  if (igRemaining > 0 && isIgCooldownActive()) {
    alert(`Instagram is on a switch cooldown for another ${formatCountdown(igCooldownState.until - Date.now())} — new Instagram sessions are blocked until then.`);
    return;
  }

  const btn = $('#daily-goal-session-btn');
  btn.disabled = true;
  try {
    if (igRemaining > 0) {
      // Goes through the account picker even when a saved session exists —
      // see beginOrContinueDailyGoalIg, which surfaces it as a "Resume"
      // option there instead of auto-resuming blind.
      await beginOrContinueDailyGoalIg(liRemaining, false);
    } else if (homeDailyGoalData.savedSession) {
      // Instagram's already done for today — only the saved session's
      // LinkedIn leftovers remain, nothing to pick an account for.
      resumeSavedSession(homeDailyGoalData.savedSession);
    } else {
      await startSinglePlatformSession('linkedin', liRemaining, true, null);
    }
  } catch (e) {
    alert(`Could not start the daily goal session: ${e.message}`);
  } finally {
    btn.disabled = false;
  }
});

// Tab-delimited tokenizer that understands spreadsheet-style quoting: a cell
// wrapped in "..." can contain literal tabs/newlines (e.g. a multi-line bio),
// and "" inside a quoted cell is an escaped literal quote. Without this, a
// bio with line breaks would get sliced into several bogus rows. Shared with
// leads.js for CSV parsing.
function parseDelimitedRows(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += char; i++; continue;
    }
    if (char === '"' && field === '') { inQuotes = true; i++; continue; }
    if (char === delimiter) { row.push(field); field = ''; i++; continue; }
    if (char === '\r') { i++; continue; }
    if (char === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; continue; }
    field += char; i++;
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

// ---------- Session start (home "next N" queue + leads-page selection) ----------

$all('.preset-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    $all('.preset-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    $('#session-size-input').value = btn.dataset.size;
  });
});
$('#session-size-input').addEventListener('input', () => {
  const val = $('#session-size-input').value;
  $all('.preset-btn').forEach(b => b.classList.toggle('active', b.dataset.size === val));
});

// The "Leads" mention in the home card's helper text is a real nav link.
$all('a[data-nav]').forEach(a => {
  a.addEventListener('click', e => { e.preventDefault(); showView(a.dataset.nav); });
});

function showHomeError(available, requested, customMessage) {
  const el = $('#home-session-error');
  if (customMessage) {
    el.textContent = customMessage;
    el.classList.remove('hidden');
    return;
  }
  el.innerHTML = `You only have <strong>${available}</strong> lead${available === 1 ? '' : 's'} ready to contact, but asked for ${requested}. `;
  const link = document.createElement('button');
  link.type = 'button';
  link.className = 'btn-secondary';
  link.textContent = 'Go to Leads →';
  link.addEventListener('click', () => showView('leads'));
  el.appendChild(link);
  el.classList.remove('hidden');
}
function hideHomeError() { $('#home-session-error').classList.add('hidden'); }

// Server clamps to this too (MAX_NEXT_COUNT in server.js) — mirrored here so
// the client can tell "you asked for more than the server ever hands back in
// one go" apart from "you genuinely don't have that many uncontacted leads".
const MAX_SESSION_SIZE = 500;

// ---------- Instagram accounts (rotation, daily limits) ----------
// Shared across the Home starter, the Leads-page selection-start modal, and
// the mid-session limit-hit pause screen — loaded once and cached, refreshed
// (loadIgAccounts(true)) whenever a send might have changed a count.
let igAccountsCache = null;

async function loadIgAccounts(force) {
  if (igAccountsCache && !force) return igAccountsCache;
  // Loaded alongside accounts (not lazily inside decide()) so an account's
  // pacing-block pattern and Messaging sequence are always ready
  // synchronously by the time a session actually needs to check them.
  try {
    const [data] = await Promise.all([
      fetchJson('/api/accounts'),
      loadTimingSequencesForSession(force),
      loadMessageSequencesForSession(force)
    ]);
    igAccountsCache = data.accounts || [];
  } catch (e) {
    console.error('Could not load accounts', e);
    igAccountsCache = [];
  }
  return igAccountsCache;
}

// ---------- Lead stages (customizable) ----------
// Shared across Home's pipeline bar and every stage render on the Leads
// tab (chips, the per-row stage <select>, labels/colors) — the effective
// list already merges system-stage overrides and custom stages server-
// side (see loadEffectiveStages in server.js), so this is the single
// source of truth for "what stages exist and what do they look like."
// Refetched (loadLeadStages(true)) after any add/rename/recolor/delete.
let leadStagesCache = null;

async function loadLeadStages(force) {
  if (leadStagesCache && !force) return leadStagesCache;
  try {
    const data = await fetchJson('/api/lead-stages');
    leadStagesCache = data.stages || [];
  } catch (e) {
    console.error('Could not load lead stages', e);
    leadStagesCache = [];
  }
  return leadStagesCache;
}

function findIgAccount(id) {
  return (igAccountsCache || []).find(a => a.id === id) || null;
}

// Populates a <select> with every account not in excludeIds, showing each
// one's live today/limit count so a maxed-out account is obvious before
// picking it. Returns the list actually shown (so callers can tell if it's
// empty).
function populateAccountSelect(selectEl, accounts, excludeIds = []) {
  const usable = accounts.filter(a => !excludeIds.includes(a.id) && a.enabled !== false);
  selectEl.innerHTML = usable.map(a => {
    const followupNote = a.pendingPhase1FollowupCount > 0 ? `, ${a.pendingPhase1FollowupCount} follow-up${a.pendingPhase1FollowupCount === 1 ? '' : 's'} due` : '';
    return `<option value="${a.id}">@${escapeHtml(a.username)} (${a.todaySentCount}/${a.dailyLimit} today${followupNote})</option>`;
  }).join('');
  return usable;
}

// True only once the account is past its warmup (dailyLimit is still 0
// during warmup, which already fails this the same way a maxed-out account
// does — no separate phase check needed), and there's still room for a new
// send once today's already-sent count *and* today's still-pending phase-1
// follow-ups (which will also draw from this same daily cap) are accounted
// for — otherwise the account looks available right up until the follow-up
// backlog for the day pushes it over.
function accountCanSendToday(account) {
  return !!account && account.enabled !== false && account.effectiveRemainingForNewSends > 0;
}

function accountBlockedReason(account) {
  if (!account) return '';
  if (account.dailyLimit === 0) {
    return `@${account.username} is still warming up${account.warmupDay != null ? ` (day ${account.warmupDay} of ${account.warmupDays})` : ''} and can't send yet.`;
  }
  if (account.pendingPhase1FollowupCount > 0 && account.effectiveRemainingForNewSends === 0) {
    return `@${account.username} has ${account.todaySentCount}/${account.dailyLimit} sent today plus ${account.pendingPhase1FollowupCount} follow-up${account.pendingPhase1FollowupCount === 1 ? '' : 's'} still due — no room left for new sends today.`;
  }
  return `@${account.username} has already hit its daily limit today (${account.todaySentCount}/${account.dailyLimit}).`;
}

// Shared by every "pick an account, then start/continue" spot (Home, the
// Leads-page selection modal, the mid-session limit pause screen) — keeps
// the action button disabled with an inline reason until the currently
// selected account can actually send today, rather than only checking once
// the button's already been clicked.
function applyAccountSelectionValidation(selectEl, btnEl, errorEl) {
  const account = findIgAccount(selectEl.value);
  const canSend = accountCanSendToday(account);
  btnEl.disabled = !canSend;
  if (account && !canSend) {
    errorEl.textContent = accountBlockedReason(account);
    errorEl.classList.remove('hidden');
  } else {
    errorEl.classList.add('hidden');
  }
  return canSend;
}

// Which of the three "Start new session" tabs is active. LinkedIn always
// means an engagement session (per the user's spec — connection/message
// sessions are notification- or selection-driven, never started from here).
let homeSessionPlatform = 'instagram';

// Home's "Send from" picker is a list of selectable rows (every account
// visible at once, each showing its own warmup/capacity status) rather
// than a <select> — the mid-session account-limit picker elsewhere still
// uses the dropdown version (populateAccountSelect/applyAccountSelectionValidation
// above), since only this one spot in the redesign shows the full list.
let selectedHomeAccountId = null;

function homeAccountRowHtml(a) {
  const seq = timingSequenceForAccount(a);
  const selected = a.id === selectedHomeAccountId;
  const left = a.effectiveRemainingForNewSends;
  const label = a.dailyLimit === 0 ? 'Warming up' : left === 0 ? 'Limit reached' : `${left} left today`;
  const dimmed = left === 0 && !selected;
  return `
    <button type="button" class="home-account-row${selected ? ' selected' : ''}" data-account-id="${a.id}" style="opacity:${dimmed ? 0.6 : 1}">
      <span class="lc-avatar" style="background:${toneForId(a.id)}">${escapeHtml(initialsFor(a.username))}</span>
      <span class="home-account-row-text">
        <strong>@${escapeHtml(a.username)}</strong>
        <span class="muted">Day ${a.ageDays + 1} · ${escapeHtml(seq ? seq.name : 'No timing sequence')}</span>
      </span>
      <span class="home-account-row-status${left === 0 ? ' warming' : ''}">${label}</span>
    </button>`;
}

function applyHomeAccountValidation() {
  const account = findIgAccount(selectedHomeAccountId);
  const startBtn = $('#start-session-btn');
  const errorEl = $('#home-session-account-error');
  const canSend = accountCanSendToday(account);
  startBtn.disabled = !canSend;
  if (account && !canSend) {
    errorEl.textContent = accountBlockedReason(account);
    errorEl.classList.remove('hidden');
  } else {
    errorEl.classList.add('hidden');
  }
  return canSend;
}

async function refreshHomeSessionAccountRow() {
  const needsAccount = homeSessionPlatform === 'instagram' || homeSessionPlatform === 'threads' || homeSessionPlatform === 'combi';
  $('#home-session-account-row').classList.toggle('hidden', !needsAccount);
  const startBtn = $('#start-session-btn');
  if (!needsAccount) {
    startBtn.disabled = false;
    $('#home-session-account-error').classList.add('hidden');
    return;
  }
  // Combi's Instagram leg is still Instagram-only (no Threads+LinkedIn
  // combo exists) — only the dedicated Threads tab targets Threads accounts.
  const targetPlatform = homeSessionPlatform === 'threads' ? 'threads' : 'instagram';
  // Disabled up front (not just once the account list resolves) — the button
  // should never look clickable before a usable account is actually
  // confirmed selected, not even for the brief moment while this loads.
  startBtn.disabled = true;
  // Disabled accounts are excluded from the render list entirely here, not
  // just left unselectable — "I won't see it anywhere when starting a
  // session" means never rendered, matching every other session-start
  // picker (accountCanSendToday/populateAccountSelect enforce the same
  // rule for the pickers that already filter their own list).
  // force:true, matching every other "pick an account to start a session
  // with" picker (daily-goal, switch-accounts, limit-reached) — capacity
  // and enabled-state both need to be current, not whatever was cached
  // from an earlier page load.
  const accounts = (await loadIgAccounts(true)).filter(a => a.enabled !== false && (a.platform || 'instagram') === targetPlatform);
  const listEl = $('#home-session-account-list');
  $('#home-session-no-accounts').classList.toggle('hidden', accounts.length > 0);
  listEl.classList.toggle('hidden', accounts.length === 0);
  if (accounts.length === 0) {
    $('#home-session-account-error').classList.add('hidden');
    return;
  }
  if (!accounts.some(a => a.id === selectedHomeAccountId)) {
    selectedHomeAccountId = accounts[0].id;
  }
  listEl.innerHTML = accounts.map(homeAccountRowHtml).join('');
  applyHomeAccountValidation();
}

$('#home-session-account-list').addEventListener('click', (e) => {
  const row = e.target.closest('.home-account-row');
  if (!row) return;
  selectedHomeAccountId = row.dataset.accountId;
  $all('#home-session-account-list .home-account-row').forEach(r => r.classList.toggle('selected', r === row));
  applyHomeAccountValidation();
});

$('#home-session-platform-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  $all('#home-session-platform-tabs .range-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  homeSessionPlatform = btn.dataset.sessionPlatform;
  $('#home-session-single').classList.toggle('hidden', homeSessionPlatform === 'combi');
  $('#home-session-combi').classList.toggle('hidden', homeSessionPlatform !== 'combi');
  hideHomeError();
  refreshHomeSessionAccountRow();
});

async function startSinglePlatformSession(platform, explicitCount, isDailyGoal, accountId, isHandoff) {
  // `|| 15` would treat an explicit "0" in the field as unset and silently
  // start a 15-profile session instead of rejecting/clamping it.
  const rawCount = explicitCount ?? Number($('#session-size-input').value);
  const count = Math.max(1, Number.isFinite(rawCount) && rawCount > 0 ? Math.round(rawCount) : 15);
  const data = await fetchJson('/api/leads/next', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ count, platform, stage: entryStageForWorkspace() })
  });
  const leads = data.leads || [];
  if (leads.length < count) {
    if (count > MAX_SESSION_SIZE && leads.length === MAX_SESSION_SIZE) {
      showHomeError(`${MAX_SESSION_SIZE}+ (capped at ${MAX_SESSION_SIZE} per session)`, count);
    } else {
      showHomeError(leads.length, count);
    }
    return;
  }
  // Home means "reach N sent/engaged", not "show me N profiles" — decide()/
  // decideSimple() keeps topping this session up with fresh leads on every
  // disqualify until sentCount hits `count`, or the available-leads pool
  // runs dry.
  await beginSessionWithLeads(leads, { mode: 'goal', target: count, kind: platform === 'linkedin' ? 'li_engagement' : 'ig_message', isDailyGoal, accountId, isHandoff });
}

// Fetches both batches up front (rather than pulling LinkedIn leads only once
// the Instagram portion finishes) so "Save LinkedIn leads for later" on the
// interstitial screen has concrete leads to save — not just a number.
async function startCombiSession(explicitIgCount, explicitLiCount, isDailyGoal, accountId, isHandoff) {
  const rawIgCount = explicitIgCount ?? Number($('#combi-ig-size-input').value);
  const igCount = Math.max(1, Number.isFinite(rawIgCount) && rawIgCount > 0 ? Math.round(rawIgCount) : 15);
  const rawLiCount = explicitLiCount ?? Number($('#combi-li-size-input').value);
  const liCount = Math.max(1, Number.isFinite(rawLiCount) && rawLiCount > 0 ? Math.round(rawLiCount) : 15);

  const stage = entryStageForWorkspace();
  const [igData, liData] = await Promise.all([
    fetchJson('/api/leads/next', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ count: igCount, platform: 'instagram', stage }) }),
    fetchJson('/api/leads/next', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ count: liCount, platform: 'linkedin', stage }) })
  ]);
  const igLeads = igData.leads || [];
  const liLeads = liData.leads || [];
  if (igLeads.length < igCount) {
    showHomeError(igLeads.length, igCount);
    return;
  }
  if (liLeads.length < liCount) {
    showHomeError(liLeads.length, liCount);
    return;
  }

  // The LinkedIn batch sits here — already converted to profile shape, same
  // shape every other state.combi.liLeads consumer expects (see
  // resumeSavedSession's 'combi' branch, which reconstructs this same shape
  // from a saved session) — untouched until the Instagram portion ends (see
  // the goalReached/hasNext branch in decide()).
  state.combi = { liLeads: liLeads.map(leadToProfile) };
  await beginSessionWithLeads(igLeads, { mode: 'goal', target: igCount, kind: 'ig_message', isDailyGoal, accountId, isHandoff });
}

$('#start-session-btn').addEventListener('click', async () => {
  hideHomeError();
  const needsAccount = homeSessionPlatform === 'instagram' || homeSessionPlatform === 'threads' || homeSessionPlatform === 'combi';
  const platformLabel = homeSessionPlatform === 'threads' ? 'Threads' : 'Instagram';
  if (needsAccount && isIgCooldownActive()) {
    showHomeError(0, 0, `${platformLabel} is on a switch cooldown for another ${formatCountdown(igCooldownState.until - Date.now())} — new ${platformLabel} sessions are blocked until then. LinkedIn sessions are unaffected.`);
    return;
  }
  let accountId = null;
  if (needsAccount) {
    accountId = selectedHomeAccountId;
    if (!accountId) {
      showHomeError(0, 0, `Add a ${platformLabel} account in Settings before starting a ${platformLabel} session.`);
      return;
    }
  }
  const btn = $('#start-session-btn');
  btn.disabled = true;
  // No tab reservation here (there used to be one) — no tab opens anywhere
  // until the video preload's "GO!" button is clicked, so reserving one
  // this early would just sit there unused, which is exactly the stray
  // about:blank tab this used to leave behind.
  try {
    if (homeSessionPlatform === 'combi') {
      await startCombiSession(undefined, undefined, false, accountId);
    } else {
      await startSinglePlatformSession(homeSessionPlatform, undefined, false, accountId);
    }
  } catch (e) {
    alert(`Could not start session: ${e.message}`);
  } finally {
    btn.disabled = false;
  }
});

function leadToProfile(l) {
  return {
    leadId: l.id,
    platform: l.platform || 'instagram',
    username: l.username,
    profileUrl: l.profileUrl,
    fullName: l.fullName,
    headline: l.headline || '',
    bio: l.bio,
    followers: l.followers ?? '',
    lastPostWeeks: '',
    postsPerWeek: '',
    avgViews: '',
    template: '',
    message: '',
    done: false,
    status: null,
    videoUrl: l.personalizedVideoUrl || null,
    videoStatus: l.personalizedVideoStatus || null,
    videoError: l.personalizedVideoError || null,
    videoName: l.personalizedVideoName || '',
    notes: l.notes || '',
    notesSavedValue: l.notes || '',
    // Always starts on for a freshly-shown profile — reassessed per lead,
    // not remembered from whatever the last profile was left at.
    canReceiveMessages: true
  };
}

// 'message' kinds (ig_message/li_message) go through the video-preload
// screen (if applicable) then the full swipeable dashboard. 'simple' kinds
// (LinkedIn engagement/connection, and a client workspace's qualifying
// session) skip straight to the lightweight swipeable card — neither
// renders a video or composes a message.
const SIMPLE_SESSION_KINDS = ['li_engagement', 'li_connection', 'qualify'];

// A client-account workspace's leads need to clear the qualifying session
// before they're "available to send" — see SYSTEM_STAGE_DEFAULTS
// (server.js) and SIMPLE_SESSION_CONFIG.qualify below. Everyone else keeps
// using 'new' exactly as before.
function entryStageForWorkspace() {
  const ws = activeWorkspace();
  return (ws && ws.isClientAccount) ? 'qualified' : 'new';
}

// Shared by the home "next N" flow (goal mode — opts = {mode:'goal', target})
// and the Leads page's "start session with selected" flow (fixed mode —
// opts omitted, exactly this list, no top-up). opts.kind selects which UI
// this session uses (default ig_message, the original/only kind before
// LinkedIn support existed). opts.alreadyProfiles skips the leadToProfile
// mapping for callers that already have profile-shaped objects (the combi
// "move on to LinkedIn" transition — see state.combi.liLeads).
// In-session pacing (Instagram sends only) — see the state object's
// comment. Driven by the active account's assigned Timing sequence's
// pacing-block pattern rather than a fixed global range, so different
// accounts (or the same account after a sequence edit) can behave
// differently — randomized fresh within each block's own min-max so there's
// no fixed, inferable count.
function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

// Separate small cache from followups.js's own timingSeqState (that one's
// scoped to the Timing-sequences settings page) — this is just what the
// session engine needs to look up an account's pacing pattern.
let timingSequencesCache = null;
async function loadTimingSequencesForSession(force) {
  if (timingSequencesCache && !force) return timingSequencesCache;
  try {
    const data = await fetchJson('/api/timing-sequences');
    timingSequencesCache = data.sequences || [];
  } catch (e) {
    console.error('Could not load timing sequences', e);
    timingSequencesCache = [];
  }
  return timingSequencesCache;
}

function pacingBlocksForAccount(account) {
  if (!account || !account.timingSequenceId || !timingSequencesCache) return [];
  const seq = timingSequencesCache.find(s => s.id === account.timingSequenceId);
  return seq ? seq.pacingBlocks : [];
}

// Whole sequence (not just its blocks) — needed for guaranteeMinOnePause,
// see shouldForceEndOfSessionBreak().
function timingSequenceForAccount(account) {
  if (!account || !account.timingSequenceId || !timingSequencesCache) return null;
  return timingSequencesCache.find(s => s.id === account.timingSequenceId) || null;
}

// Same pattern as timingSequencesCache — the active account's assigned
// Messaging sequence (first message text/video flag + follow-up steps),
// used by updateMessage() to render an Instagram lead's first message.
let messageSequencesCache = null;
async function loadMessageSequencesForSession(force) {
  if (messageSequencesCache && !force) return messageSequencesCache;
  try {
    const data = await fetchJson('/api/message-sequences');
    messageSequencesCache = data.sequences || [];
  } catch (e) {
    console.error('Could not load message sequences', e);
    messageSequencesCache = [];
  }
  return messageSequencesCache;
}

function messageSequenceForAccount(account) {
  if (!account || !account.messageSequenceId || !messageSequencesCache) return null;
  return messageSequencesCache.find(s => s.id === account.messageSequenceId) || null;
}

// Next block of the given type at or after fromIndex, wrapping — -1 if the
// pattern has none of that type at all (a misconfigured/edited-mid-session
// sequence shouldn't hang the session, just skip pacing until it's fixed).
function findNextBlockOfType(blocks, fromIndex, type) {
  for (let i = 0; i < blocks.length; i++) {
    const idx = (fromIndex + i) % blocks.length;
    if (blocks[idx].blockType === type) return idx;
  }
  return -1;
}

// Records one real Instagram send against the pacing clock and returns
// whether a scroll break is now due — shared by decide() (a fresh cold
// send) and the Follow-ups page's "Done" button (a follow-up DM counts
// just as much toward looking human as a cold send does, and shares the
// same continuous clock — see beginSessionWithLeads' isHandoff note).
// Walks the given account's assigned Timing sequence's pacing-block
// pattern (send N, pause, send N, pause...), looping once it reaches the
// end. No account/sequence/blocks assigned (e.g. a misconfigured sequence,
// or somehow no account at all) just means no pacing gets enforced rather
// than a broken session. Also syncs state.igAccountId to accountId, since
// the pacing-break screen itself (activePauseBlock) reads the active
// account from there — needed for Follow-ups, which otherwise has no
// reason to ever set it.
function recordIgSendForPacing(accountId) {
  state.igAccountId = accountId;
  const pacingBlocks = pacingBlocksForAccount(findIgAccount(accountId));
  if (pacingBlocks.length === 0) return false;
  const sendIdx = pacingBlocks[state.pacingBlockIndex]?.blockType === 'send'
    ? state.pacingBlockIndex
    : findNextBlockOfType(pacingBlocks, state.pacingBlockIndex, 'send');
  if (sendIdx === -1) return false;
  state.pacingBlockIndex = sendIdx;
  if (state.currentBlockThreshold == null) {
    const block = pacingBlocks[sendIdx];
    state.currentBlockThreshold = randomInt(block.minValue, block.maxValue);
  }
  state.sendsInCurrentBlock++;
  if (state.sendsInCurrentBlock < state.currentBlockThreshold) return false;
  const pauseIdx = findNextBlockOfType(pacingBlocks, sendIdx + 1, 'pause');
  state.sendsInCurrentBlock = 0;
  state.currentBlockThreshold = null;
  if (pauseIdx === -1) return false;
  state.activePauseBlockIndex = pauseIdx;
  const nextSendIdx = findNextBlockOfType(pacingBlocks, pauseIdx + 1, 'send');
  state.pacingBlockIndex = nextSendIdx !== -1 ? nextSendIdx : sendIdx;
  return true;
}

async function beginSessionWithLeads(leads, opts = {}) {
  state.profiles = opts.alreadyProfiles ? leads : leads.map(leadToProfile);
  state.index = 0;
  state.results = [];
  state.sessionKind = opts.kind || 'ig_message';
  // Force-refresh accounts + Timing/Messaging sequences right as a real
  // session begins — igAccountsCache/timingSequencesCache/messageSequencesCache
  // are otherwise only reloaded on a full page load or an account-limit
  // event, so an opener/pacing edit made in Settings earlier in the same
  // tab would silently keep being ignored (always using whatever was
  // cached at page-load) without this.
  if (state.sessionKind === 'ig_message') {
    await loadIgAccounts(true);
  }
  state.sessionMode = opts.mode || 'fixed';
  state.sessionTarget = opts.target || null;
  state.sentCount = 0;
  state.outOfLeads = false;
  state.isDailyGoal = !!opts.isDailyGoal;
  state.igCooldownUntil = null;
  state.igCooldownAccountId = null;
  // A handoff to the next account within the same daily-goal session keeps
  // the pacing clock running instead of restarting it at 0 — otherwise,
  // with each account's leg now sized to its even split of the goal (often
  // close to the pacing pattern's own send-block range), a leg could
  // easily end before ever reaching its threshold, and the next leg would
  // just restart the countdown from scratch — the real bug behind "went
  // 13 sends with zero scroll breaks" despite an 8-12 pattern. The pacing
  // pattern is meant to simulate one continuous human session regardless
  // of which account is currently sending, not reset per account.
  if (!opts.isHandoff) {
    state.pacingBlockIndex = 0;
    state.sendsInCurrentBlock = 0;
    state.currentBlockThreshold = null;
    state.pacingBreakUntil = null;
    state.activePauseBlockIndex = null;
    state.hadPacingBreakThisSession = false;
    state.pacingBreakIsFinal = false;
  }
  if (opts.accountId && state.sessionKind === 'ig_message') {
    const account = findIgAccount(opts.accountId);
    state.igAccountId = opts.accountId;
    state.igAccountUsername = account ? account.username : null;
    state.igAccountTodaySentCount = account ? account.todaySentCount : 0;
  } else {
    state.igAccountId = null;
    state.igAccountUsername = null;
    state.igAccountTodaySentCount = 0;
  }
  saveSession();
  if (SIMPLE_SESSION_KINDS.includes(state.sessionKind)) {
    // The qualifying session is a fast, high-volume triage pass — opening
    // each profile by hand would undo the whole point of making it quick.
    // Safe to call here (no `await` has run yet on this path, so user-
    // gesture activation from the "Start session" click is still live) —
    // li_engagement/li_connection are unchanged, still manual-open-only.
    if (state.sessionKind === 'qualify') openFirstProfileTab();
    enterSimpleSession();
    return;
  }
  // No tab is opened here at all — preloadSessionVideos() shows a "GO!"
  // button once rendering is actually ready, and that click (a fresh,
  // direct user gesture) is what opens the first profile's tab. Opening
  // anything eagerly, even a placeholder tab, was still visibly happening
  // before the user was ready for it.
  preloadSessionVideos();
}

// ---------- DASHBOARD ----------
function currentProfile() {
  return state.profiles[state.index];
}

// Reuses a single named tab for every profile instead of piling up a new one
// per lead. Must be called synchronously from a click handler (not after an
// `await`) or browsers will treat it as a popup and block it.
function openProfileTab(url) {
  if (!url) return;
  window.open(url, 'ig_preview');
}

// One pill segment per lead in the session (dark = decided, accent = the
// one currently on screen, light = still ahead) instead of a single fill
// bar — in goal mode (no fixed-length queue) it's sized to the target
// count instead, with "done" tracking sends rather than raw decisions.
function renderSessionProgressDots(containerId, total, doneCount) {
  const el = $(`#${containerId}`);
  const safeTotal = Math.max(1, total);
  let html = '';
  for (let i = 0; i < safeTotal; i++) {
    const cls = i < doneCount ? 'done' : i === doneCount ? 'current' : '';
    html += `<span class="session-progress-dot${cls ? ' ' + cls : ''}"></span>`;
  }
  el.innerHTML = html;
}

// Shown whenever the session involves Instagram sends (not a pure LinkedIn
// engagement/connection session) — the active account's handle and today's
// remaining capacity, same data the Home account rows already show.
function renderSessionAccountBadge(badgeId) {
  const badge = $(`#${badgeId}`);
  if (!badge) return;
  if (!state.igAccountId || !state.igAccountUsername) { badge.classList.add('hidden'); return; }
  const account = findIgAccount(state.igAccountId);
  badge.classList.remove('hidden');
  const avatar = badge.querySelector('.session-account-badge-avatar');
  avatar.textContent = initialsFor(state.igAccountUsername);
  avatar.style.background = toneForId(state.igAccountId);
  badge.querySelector('.session-account-badge-handle').textContent = `@${state.igAccountUsername}`;
  badge.querySelector('.session-account-badge-left').textContent = account ? `· ${account.effectiveRemainingForNewSends} left today` : '';
}

function renderProfile() {
  const p = currentProfile();
  if (!p) return;
  const isLinkedin = p.platform === 'linkedin';

  // Goal mode's profile count grows as the queue tops itself up, so "current
  // / total profiles" would be a moving, confusing target — show progress
  // toward the actual goal (sent / target) instead.
  if (state.sessionMode === 'goal') {
    $('#progress-current').textContent = state.sentCount;
    $('#progress-total').textContent = state.sessionTarget;
    renderSessionProgressDots('dashboard-progress-dots', state.sessionTarget, state.sentCount);
  } else {
    $('#progress-current').textContent = state.index + 1;
    $('#progress-total').textContent = state.profiles.length;
    renderSessionProgressDots('dashboard-progress-dots', state.profiles.length, state.index);
  }
  renderSessionAccountBadge('dashboard-account-badge');

  $('#profile-link').href = p.profileUrl;
  $('#profile-link').textContent = isLinkedin ? 'Open profile on LinkedIn ↗' : 'Open profile on Instagram ↗';
  const avatar = $('#dashboard-avatar');
  avatar.textContent = initialsFor(p.fullName || p.username);
  avatar.style.background = toneForId(p.leadId || p.username || '');
  $('#f-fullname').value = p.fullName;
  $('#f-username').value = p.username || '';
  $('#f-headline').value = p.headline || '';
  $('#f-bio').value = p.bio;
  $('#f-bio-label').textContent = isLinkedin ? 'Additional info' : 'Bio';
  autoResizeTextarea($('#f-bio'));
  $('#f-followers').value = p.followers;
  $('#f-lastpost').value = p.lastPostWeeks;
  $('#f-postsperweek').value = p.postsPerWeek;
  $('#f-avgviews').value = p.avgViews;

  // LinkedIn leads have no username/stats/multi-template-suggestion —
  // Instagram's fields for those don't apply, so the rows are hidden rather
  // than shown empty. See leadDmUrl/leadDisplayName (app.js) for the same
  // per-platform split applied everywhere else in the app.
  $('#f-username-row').classList.toggle('hidden', isLinkedin);
  $('#f-headline-row').classList.toggle('hidden', !isLinkedin);
  $('.stats-card').classList.toggle('hidden', isLinkedin);
  // No public LinkedIn DM deep link exists (see leadDmUrl) — "Open DM" would
  // just duplicate the profile-link button above for a LinkedIn profile.
  $('#dm-link').classList.toggle('hidden', isLinkedin);

  updateMessage();
  // The video card only makes sense for Instagram, and only when the active
  // account's assigned Messaging sequence actually calls for a video — no
  // point offering video generation for a sequence that's text-only.
  const seq = isLinkedin ? null : messageSequenceForAccount(findIgAccount(state.igAccountId));
  $('.video-card').classList.toggle('hidden', !seq || !seq.firstMessageHasVideo);
  renderVideoSection();
  renderLeadStatusSection();
  updateSwitchAccountsButtonVisibility();

  $('#prev-btn').disabled = state.index === 0;
  $('#next-btn').disabled = state.index === state.profiles.length - 1;
}

function buildPlaceholders(p) {
  const naam = (p.fullName || p.username || '').trim().split(' ')[0] || p.username;
  const months = p.lastPostWeeks ? Math.max(1, Math.round(Number(p.lastPostWeeks) / 4.345)) : '[X]';
  // `? :` on the raw number would treat a deliberate threshold of 0 as unset
  // and print the literal placeholder text "[X]" straight into a real DM.
  const views = state.viewsThreshold != null ? state.viewsThreshold.toLocaleString('en-US') : '[X]';
  return { naam, months, views };
}

function updateMessage() {
  const p = currentProfile();
  if (!p) return;

  // LinkedIn has exactly one template and no stats to suggest from — always
  // that one key.
  if (p.platform === 'linkedin') {
    const key = Object.keys(TEMPLATES_LINKEDIN)[0];
    p.template = key;
    if (key && (p.partsKey !== key || !p.partIds)) {
      p.partIds = pickAllParts(key, 'linkedin');
      p.partsKey = key;
    }
    renderMessageText();
    return;
  }

  // Instagram — the first message comes from the active account's assigned
  // Messaging sequence (Settings → Messaging sequences): a uniform-random
  // pick among up to 4 opening-line variants, for A/B testing. Picked once
  // per profile and cached (p.openerId) so revisiting the same lead mid-
  // session doesn't re-roll the wording out from under you — the exact
  // caching approach p.template/p.partIds used before this system replaced
  // the old category logic. decide() sends p.openerId along with the
  // phase1-entry PATCH so which variant this lead got is a permanent record.
  const seq = messageSequenceForAccount(findIgAccount(state.igAccountId));
  const openers = seq && seq.openers && seq.openers.length ? seq.openers : null;
  if (openers && (!p.openerId || !openers.some(o => o.id === p.openerId))) {
    p.openerId = openers[randomInt(0, openers.length - 1)].id;
    p.resolvedOpenerTemplate = null; // a new opener was just picked — needs a fresh spintax roll
  } else if (!openers) {
    p.openerId = null;
    p.resolvedOpenerTemplate = null;
  }
  const opener = openers && p.openerId ? openers.find(o => o.id === p.openerId) : null;
  // Spintax ({option1|option2|...} — see Messaging sequences' opener editor)
  // resolves once per opener pick, not on every render, so the specific
  // wording a lead ends up with stays fixed while paging back and forth —
  // same reasoning p.openerId itself is cached for. {naam}/{views}/{months}
  // placeholders resolve fresh every render on top of that (so editing the
  // name field still live-updates the message), via renderTemplateString.
  // Also re-resolves if the opener's own raw text changed since the cached
  // resolve — PUT /api/message-sequences/:id/openers updates a kept variant
  // in place (same id, new text) so leads already assigned it stay correctly
  // attributed, which means an id match alone doesn't mean "still the same
  // wording": a session quit-saved before an in-place wording edit (or a
  // sequence swap that happens to reuse an id) would otherwise keep showing
  // the pre-edit text forever once resumed.
  if (opener && (p.resolvedOpenerTemplate == null || p.resolvedOpenerSourceText !== opener.text)) {
    p.resolvedOpenerTemplate = resolveSpintax(opener.text);
    p.resolvedOpenerSourceText = opener.text;
  }
  const text = opener ? renderTemplateString(p.resolvedOpenerTemplate, buildPlaceholders(p)) : '';
  p.message = text;
  $('#f-message').value = text;
  $('#dm-link').href = leadDmUrl(p);
  const variantIdx = openers && p.openerId ? openers.findIndex(o => o.id === p.openerId) : -1;
  const chip = $('#f-variant-chip');
  if (variantIdx >= 0) {
    chip.textContent = `${ANALYTICS_OPENER_LABELS[variantIdx] || `Variant ${variantIdx + 1}`}${seq ? ' · ' + seq.name : ''}`;
    chip.classList.remove('hidden');
  } else {
    chip.classList.add('hidden');
  }
  $('#reword-btn').classList.toggle('hidden', !opener);
  updateMessageCharCount();
  saveSession();
}

function updateMessageCharCount() {
  const el = $('#f-char-count');
  if (el) el.textContent = `${$('#f-message').value.length} characters`;
}

// "Reword" re-rolls the spintax resolution for the lead's already-assigned
// opener (doesn't pick a different opener/variant — just a fresh wording
// within it), same spintax engine the opener itself already uses.
$('#reword-btn').addEventListener('click', () => {
  const p = currentProfile();
  if (!p || p.platform === 'linkedin') return;
  const seq = messageSequenceForAccount(findIgAccount(state.igAccountId));
  const opener = seq && seq.openers ? seq.openers.find(o => o.id === p.openerId) : null;
  if (!opener) return;
  p.resolvedOpenerTemplate = resolveSpintax(opener.text);
  const text = renderTemplateString(p.resolvedOpenerTemplate, buildPlaceholders(p));
  p.message = text;
  $('#f-message').value = text;
  updateMessageCharCount();
  saveSession();
});

// Renders p.template + p.partIds into #f-message by composing one wording per
// slot (opener/hook/value/cta). Split out from updateMessage() so the
// "different wording" button can re-render without re-running the suggestion
// or touching which category is selected.
function renderMessageText() {
  const p = currentProfile();
  if (!p) return;
  const key = p.template;
  const placeholders = buildPlaceholders(p);
  const templates = templatesFor(p.platform);
  const parts = templates[key] && templates[key].parts;
  // Guards against TEMPLATES_LINKEDIN still being {} if loadTemplatesFromServer()
  // hasn't resolved yet (or failed), or a cached part id no longer existing —
  // without this a stray click during that window throws mid-render and
  // leaves the message/template UI broken. Falls back to each slot's first
  // available wording.
  const text = parts
    ? MESSAGE_SLOTS
        .map(slot => {
          const options = parts[slot] || [];
          const chosen = options.find(o => p.partIds && o.id === p.partIds[slot]) || options[0];
          return chosen ? chosen.render(placeholders) : '';
        })
        .filter(Boolean)
        .join(' ')
    : '';
  p.message = text;
  $('#f-message').value = text;

  // Hidden for LinkedIn (see renderProfile) — nothing to point it at anyway.
  if (p.platform !== 'linkedin') {
    $('#dm-link').href = leadDmUrl(p);
  } else {
    // No A/B-tested opener variants or manual reroll on LinkedIn's single
    // always-the-same template — same reasoning the design itself only
    // shows these in the Instagram session screen.
    $('#f-variant-chip').classList.add('hidden');
    $('#reword-btn').classList.add('hidden');
  }
  updateMessageCharCount();
  saveSession();
}

// field listeners -> keep state + message in sync
['f-bio', 'f-followers', 'f-headline'].forEach(id => {
  $(`#${id}`).addEventListener('input', syncFieldsToState);
});
$('#f-bio').addEventListener('input', (e) => autoResizeTextarea(e.target));
// naam placeholder in the message depends on these two, so re-render the message text
['f-fullname', 'f-username'].forEach(id => {
  $(`#${id}`).addEventListener('input', () => { syncFieldsToState(); updateMessage(); });
});
// {months} in a message depends on lastPostWeeks — postsPerWeek/avgViews no
// longer feed any placeholder (they used to only feed the now-removed
// category suggestion) but stay as plain lead metadata, still worth tracking
// even though nothing recomposes from them anymore.
$('#f-lastpost').addEventListener('input', () => { syncFieldsToState(); updateMessage(); });
$('#f-postsperweek').addEventListener('input', syncFieldsToState);
$('#f-avgviews').addEventListener('input', syncFieldsToState);
$('#f-message').addEventListener('input', () => { currentProfile().message = $('#f-message').value; updateMessageCharCount(); saveSession(); });

function syncFieldsToState() {
  const p = currentProfile();
  if (!p) return;
  p.fullName = $('#f-fullname').value;
  p.username = $('#f-username').value;
  p.headline = $('#f-headline').value;
  p.bio = $('#f-bio').value;
  p.followers = $('#f-followers').value;
  p.lastPostWeeks = $('#f-lastpost').value;
  p.postsPerWeek = $('#f-postsperweek').value;
  p.avgViews = $('#f-avgviews').value;
  saveSession();
}

$('#copy-btn').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('#f-message').value);
  const btn = $('#copy-btn');
  const original = btn.textContent;
  btn.textContent = '✓ Copied!';
  setTimeout(() => { btn.textContent = original; }, 1200);
});

// ---------- Personalized video ----------

function renderVideoSection() {
  const p = currentProfile();
  if (!p) return;

  // Only seed the field the first time this profile is shown — once the
  // user's edited it (or a render has set it), navigating away and back
  // shouldn't silently discard that in favor of the auto-detected name.
  if (!p.videoName) p.videoName = buildPlaceholders(p).naam || '';
  $('#f-video-name').value = p.videoName;

  const statusEl = $('#video-status');
  const preview = $('#video-preview');
  const downloadLink = $('#video-download-link');
  const generateBtn = $('#video-generate-btn');

  statusEl.classList.remove('is-error');
  if (p.videoStatus === 'rendering') {
    statusEl.textContent = 'Rendering…';
    generateBtn.disabled = true;
  } else if (p.videoStatus === 'error') {
    statusEl.textContent = `Render failed: ${p.videoError || 'unknown error'}`;
    statusEl.classList.add('is-error');
    generateBtn.disabled = false;
  } else if (p.videoUrl) {
    statusEl.textContent = `Ready (as "${p.videoName}").`;
    generateBtn.disabled = false;
  } else {
    statusEl.textContent = 'Not generated yet.';
    generateBtn.disabled = false;
  }
  generateBtn.textContent = p.videoUrl ? '🎬 Regenerate' : '🎬 Generate video';

  if (p.videoUrl) {
    preview.src = p.videoUrl;
    preview.classList.remove('hidden');
    downloadLink.href = p.videoUrl;
    downloadLink.classList.remove('hidden');
  } else {
    preview.removeAttribute('src');
    preview.classList.add('hidden');
    downloadLink.classList.add('hidden');
  }
}

// Resolves the name to put in the video without assuming p is the profile
// currently on screen — batch/preload rendering calls this for profiles
// that have never been displayed yet, so their p.videoName is still empty
// (that only gets seeded by renderVideoSection when a profile is actually
// shown). Falls back to the same auto-detected first name the message's
// {naam} placeholder uses.
function resolveVideoName(p) {
  if (p === currentProfile()) {
    const live = $('#f-video-name').value.trim();
    if (live) return live;
  }
  if (p.videoName && p.videoName.trim()) return p.videoName.trim();
  return (buildPlaceholders(p).naam || '').trim();
}

async function renderVideoForProfile(p) {
  const name = resolveVideoName(p);
  if (!name) {
    p.videoStatus = 'error';
    p.videoError = 'No name to put in the video.';
    if (p === currentProfile()) renderVideoSection();
    return;
  }
  if (!p.leadId) {
    p.videoStatus = 'error';
    p.videoError = 'This profile has no lead record to attach a video to.';
    if (p === currentProfile()) renderVideoSection();
    return;
  }

  p.videoName = name;
  p.videoStatus = 'rendering';
  p.videoError = null;
  if (p === currentProfile()) renderVideoSection();

  try {
    const data = await fetchJson(`/api/leads/${p.leadId}/render-video`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name })
    }, 280000);
    if (data.discarded) {
      // This lead was already decided (sent/disqualified) by the time the
      // render finished — the server already deleted the blob rather than
      // leave an orphaned video behind. Nothing to show here, same as if
      // generation had never been triggered.
      p.videoUrl = null;
      p.videoStatus = null;
      p.videoError = null;
    } else {
      p.videoUrl = data.url;
      p.videoStatus = 'done';
      p.videoError = null;
    }
  } catch (e) {
    p.videoStatus = 'error';
    p.videoError = e.message;
  }
  saveSession();
  if (p === currentProfile()) renderVideoSection();
}

$('#f-video-name').addEventListener('input', () => {
  const p = currentProfile();
  if (!p) return;
  p.videoName = $('#f-video-name').value;
  saveSession();
});

$('#video-generate-btn').addEventListener('click', () => {
  const p = currentProfile();
  if (p) renderVideoForProfile(p);
});

// How many renders to have in flight at once during a batch. Vercel/Blob's
// rate limits are far above this, so the ceiling here is really "how many
// concurrent ffmpeg cold starts is reasonable" rather than any hard limit.
const VIDEO_BATCH_CONCURRENCY = 4;

// Used by the automatic preload screen shown when a session starts. Simple
// concurrency-limited worker pool: each worker pulls the next profile off
// the shared queue as soon as it finishes its own render.
async function renderVideoBatch(targets, onProgress) {
  let done = 0;
  let failed = 0;
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < targets.length) {
      const p = targets[nextIndex++];
      await renderVideoForProfile(p);
      if (p.videoStatus === 'error') failed++; else done++;
      if (onProgress) onProgress(done, failed, targets.length);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(VIDEO_BATCH_CONCURRENCY, targets.length) }, worker)
  );
  return { done, failed };
}

// Shown between starting a session and the dashboard appearing — renders
// every profile's video up front (with the auto-detected name, right most of
// the time per the user) so they're already sitting there once the session
// actually starts, rather than making the user wait mid-session per profile.
let videoPreloadSkipped = false;

// Rough warm-instance average with the current preset — used only for the
// up-front estimate shown before any real timing data exists. A cold start
// (ffmpeg binary re-download) runs well past this; the estimate corrects
// itself using actual elapsed time as soon as the first video finishes.
const ASSUMED_SECONDS_PER_VIDEO = 8;

function formatDuration(totalSeconds) {
  const s = Math.max(0, Math.round(totalSeconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
}

function openFirstProfileTab() {
  const first = state.profiles[0];
  if (first) openProfileTab(first.profileUrl);
}

// Opens the first profile's tab and moves into the dashboard — called only
// from a direct click (either "Skip waiting" mid-render or "GO!" once
// rendering's done), never automatically. A `window.open` call outside a
// fresh, direct user gesture like this either gets popup-blocked or (if
// pre-opened as a blank placeholder) is itself premature visible tab
// activity the user didn't ask for yet — both tried before this and both
// were wrong. A real click sidesteps the problem entirely.
function enterDashboard() {
  videoPreloadSkipped = true;
  openFirstProfileTab();
  showView('dashboard');
  renderProfile();
}

async function preloadSessionVideos() {
  // Video is a per-Messaging-sequence choice (the "with/without video"
  // toggle next to the opener variants) — a session whose assigned account's
  // sequence has it off (or a LinkedIn session, which never has video at
  // all — see the isLinkedin check in renderProfile) has nothing to
  // preload, full stop, regardless of what leads are in the queue.
  const seq = messageSequenceForAccount(findIgAccount(state.igAccountId));
  const videoEnabled = !!(seq && seq.firstMessageHasVideo);
  const targets = videoEnabled
    ? state.profiles.filter(p => p.leadId && p.platform === 'instagram' && p.videoStatus !== 'done' && p.videoStatus !== 'rendering')
    : [];
  if (targets.length === 0) {
    // Nothing to wait for — same fast path as before this feature existed,
    // no button needed since there's no rendering delay to protect against.
    openFirstProfileTab();
    showView('dashboard');
    renderProfile();
    return;
  }

  videoPreloadSkipped = false;
  showView('video-preload');
  const fillEl = $('#preload-progress-fill');
  const textEl = $('#preload-progress-text');
  const etaEl = $('#preload-eta-text');
  const continueBtn = $('#preload-continue-btn');
  fillEl.style.width = '0%';
  textEl.textContent = `Generating 0/${targets.length}`;
  continueBtn.textContent = 'Skip waiting →';
  continueBtn.classList.remove('btn-primary');
  continueBtn.classList.add('btn-secondary');
  const initialEstimateSec = Math.ceil((targets.length / VIDEO_BATCH_CONCURRENCY) * ASSUMED_SECONDS_PER_VIDEO);
  etaEl.textContent = `Estimated time: about ${formatDuration(initialEstimateSec)}`;

  const batchStart = Date.now();
  await renderVideoBatch(targets, (done, failed, total) => {
    const completed = done + failed;
    fillEl.style.width = `${Math.round((completed / total) * 100)}%`;
    textEl.textContent = `Generating ${completed}/${total}`;

    const remainingCount = total - completed;
    if (completed > 0 && remainingCount > 0) {
      // Replaces the up-front guess with a live estimate from actual timing
      // once there's real data to base it on. elapsed/completed is already
      // a concurrency-adjusted rate (with 4 running in parallel, 4
      // completions land in ~1 video's worth of wall-clock time, not 4x
      // that) — dividing by VIDEO_BATCH_CONCURRENCY again here was double
      // counting it, shrinking the estimate down to roughly a single
      // video's render time instead of the true remaining total.
      const secPerCompletionWallClock = (Date.now() - batchStart) / 1000 / completed;
      const remainingSec = secPerCompletionWallClock * remainingCount;
      etaEl.textContent = `About ${formatDuration(remainingSec)} left`;
    }
  });

  // Already left via "Skip waiting" — don't yank them back or overwrite a
  // button they're not looking at anymore (possibly a different session
  // entirely by now).
  if (videoPreloadSkipped) return;

  etaEl.textContent = 'All done.';
  continueBtn.textContent = '✅ GO! →';
  continueBtn.classList.remove('btn-secondary');
  continueBtn.classList.add('btn-primary');
}

$('#preload-continue-btn').addEventListener('click', enterDashboard);

// ---------- Lead status: "can receive messages" toggle + notes ----------

function renderLeadStatusSection() {
  const p = currentProfile();
  if (!p) return;
  $('#f-can-receive').checked = p.canReceiveMessages !== false;
  $('#f-session-notes').value = p.notes || '';
  autoResizeTextarea($('#f-session-notes'));
  updateDecisionButtons();
}

// Swaps the normal Sent/Not qualified pair for a single grey Next button
// when the lead can't receive messages at all — there's no outreach
// decision to make on an account you can't message.
function updateDecisionButtons() {
  const p = currentProfile();
  if (!p) return;
  const canReceive = p.canReceiveMessages !== false;
  $('#accept-btn').classList.toggle('hidden', !canReceive);
  $('#reject-btn').classList.toggle('hidden', !canReceive);
  $('#next-unreachable-btn').classList.toggle('hidden', canReceive);
}

$('#f-can-receive').addEventListener('change', () => {
  const p = currentProfile();
  if (!p) return;
  p.canReceiveMessages = $('#f-can-receive').checked;
  saveSession();
  updateDecisionButtons();
});

$('#f-session-notes').addEventListener('input', (e) => {
  autoResizeTextarea(e.target);
  const p = currentProfile();
  if (!p) return;
  p.notes = e.target.value;
  saveSession();
});

// Fires on blur-after-edit (matches the Leads page's own notes field), and
// also called explicitly from decide() so a note typed but not yet blurred
// isn't lost — especially for "not qualified", which soft-deletes the lead
// right after and would otherwise silently drop it (PATCH requires
// deleted_at IS NULL).
async function saveNotesForProfile(p) {
  if (!p || !p.leadId || p.notes === p.notesSavedValue) return;
  try {
    await fetchJson(`/api/leads/${p.leadId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: p.notes })
    });
    p.notesSavedValue = p.notes;
  } catch (e) {
    console.error('Could not save notes', e);
  }
}

$('#f-session-notes').addEventListener('change', () => {
  const p = currentProfile();
  if (p) saveNotesForProfile(p);
});

$('#prev-btn').addEventListener('click', () => {
  syncFieldsToState();
  if (state.index > 0) {
    state.index--;
    openProfileTab(currentProfile().profileUrl);
    renderProfile();
  }
});
$('#next-btn').addEventListener('click', () => {
  syncFieldsToState();
  if (state.index < state.profiles.length - 1) {
    state.index++;
    openProfileTab(currentProfile().profileUrl);
    renderProfile();
  }
});

async function decide(status) {
  syncFieldsToState();
  const p = currentProfile();
  p.status = status;
  p.done = true;

  // Flush any note typed but not yet blurred — matters most for "not
  // qualified", which soft-deletes the lead right after (a PATCH sent after
  // that would silently no-op, since it requires deleted_at IS NULL).
  await saveNotesForProfile(p);

  // Goal mode (home's "reach N sent") tops the queue back up whenever we're
  // about to run out of queued profiles and haven't hit the target yet —
  // that's true whether THIS decision was a disqualify (doesn't count toward
  // the target, so the queue needs to grow to make up for it) or an accept
  // that just happens to be the last profile already queued (still need a
  // next profile to show). If it's the last profile already queued we don't
  // know the replacement's URL yet — that needs an async fetch below. We
  // still have to reserve the shared tab synchronously (before any await)
  // or the popup blocker silently swallows it once user-gesture activation
  // lapses; we just navigate it later once we know where.
  const sentCountAfterThis = state.sentCount + (status === 'sent' ? 1 : 0);
  const willNeedTopUp = state.sessionMode === 'goal'
    && state.index >= state.profiles.length - 1
    && sentCountAfterThis < state.sessionTarget;
  const knownNext = state.profiles[state.index + 1];
  let reservedTab = null;
  if (knownNext) {
    openProfileTab(knownNext.profileUrl);
  } else if (willNeedTopUp) {
    reservedTab = window.open('', 'ig_preview');
  }

  // Guard against a double-click firing this twice before the first request
  // resolves — that would insert two outreach rows and skip a profile.
  const acceptBtn = $('#accept-btn');
  const rejectBtn = $('#reject-btn');
  const nextUnreachableBtn = $('#next-unreachable-btn');
  acceptBtn.disabled = true;
  rejectBtn.disabled = true;
  nextUnreachableBtn.disabled = true;

  // "Can't receive messages" means no message was ever sent — there's
  // nothing real to log in outreach analytics for it.
  let hitAccountLimit = false;
  if (status !== 'cant_message') {
    try {
      const outreachData = await fetchJson('/api/outreach', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          leadId: p.leadId,
          platform: p.platform,
          // Threads reuses the exact same ig_message session/account
          // pipeline as Instagram — state.igAccountId holds whichever of
          // the two is actually active, so it must flow through for both,
          // not just 'instagram'. (p.platform === 'linkedin' is the only
          // real exclusion — LinkedIn has no account concept at all.)
          accountId: p.platform !== 'linkedin' ? state.igAccountId : null,
          username: p.username,
          profileUrl: p.profileUrl,
          fullName: p.fullName,
          bio: p.bio,
          followers: p.followers,
          lastPostWeeks: p.lastPostWeeks,
          postsPerWeek: p.postsPerWeek,
          avgViews: p.avgViews,
          template: p.template,
          message: p.message,
          status
        })
      });
      // Server returns the account's live today-count in the same response —
      // no second round-trip just to check whether this send hit the cap.
      if (outreachData.accountTodaySentCount !== null && outreachData.accountTodaySentCount !== undefined) {
        state.igAccountTodaySentCount = outreachData.accountTodaySentCount;
        const account = findIgAccount(state.igAccountId);
        if (account && state.igAccountTodaySentCount >= account.dailyLimit) hitAccountLimit = true;
      }
    } catch (e) {
      console.error('Could not save outreach', e);
      alert(`This one didn't save to your analytics (${e.message}). The decision still went through locally — you may want to note it down.`);
    }
  }

  // In-session pacing — only real Instagram sends count (matches what an
  // outside observer would actually see as DM activity), not disqualifies or
  // "can't message" decisions.
  const needsPacingBreak = status === 'sent' && p.platform === 'instagram' && recordIgSendForPacing(state.igAccountId);
  acceptBtn.disabled = false;
  rejectBtn.disabled = false;
  nextUnreachableBtn.disabled = false;

  // Keep the underlying lead in sync: sent -> enters Phase 1 follow-up
  // tracking (and any in-session edits saved back); not qualified -> the
  // lead is removed from the list entirely (soft-deleted, so the leads-page
  // undo toast still covers it); can't receive messages -> tagged with its
  // own stage but kept around (it's not a rejection, just unreachable for now).
  if (p.leadId) {
    if (status === 'sent') {
      fetchJson(`/api/leads/${p.leadId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profileUrl: p.profileUrl,
          username: p.username,
          fullName: p.fullName,
          headline: p.headline,
          bio: p.bio,
          followers: p.followers,
          stage: 'phase1',
          // Same instagram-or-threads reasoning as the /api/outreach call
          // just above — both share the real account/opener system, only
          // LinkedIn has neither.
          accountId: p.platform !== 'linkedin' ? state.igAccountId : undefined,
          openerId: p.platform !== 'linkedin' ? p.openerId : undefined
        })
      }).then(() => loadNotifications()).catch(e => console.error('Could not update lead stage', e));
    } else if (status === 'cant_message') {
      fetchJson(`/api/leads/${p.leadId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stage: 'cant_message' })
      }).catch(e => console.error('Could not update lead stage', e));
    } else {
      deleteLeads([p.leadId]);
    }
  }

  state.results.push({
    platform: p.platform,
    username: p.username,
    fullName: p.fullName,
    profileUrl: p.profileUrl,
    template: p.template,
    status
  });
  if (status === 'sent') state.sentCount++;

  if (willNeedTopUp) {
    try {
      // Exclude every lead already in this session (decided or not) — they're
      // all still `stage = 'new'` in the DB until their own PATCH/delete
      // resolves, so without this the same lead could get queued twice.
      const excludeIds = state.profiles.map(pr => pr.leadId).filter(Boolean);
      const data = await fetchJson('/api/leads/next', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: 1, excludeIds, platform: p.platform, stage: entryStageForWorkspace() })
      });
      const newLeads = data.leads || [];
      if (newLeads.length > 0) {
        const newProfile = leadToProfile(newLeads[0]);
        state.profiles.push(newProfile);
        openProfileTab(newProfile.profileUrl); // navigates the reserved tab
        // Not awaited — starts rendering in the background so the video is
        // likely ready by the time the user gets here, without a second
        // loading screen interrupting the session for just one profile.
        renderVideoForProfile(newProfile);
      } else {
        state.outOfLeads = true;
        if (reservedTab) reservedTab.close();
      }
    } catch (e) {
      console.error('Could not fetch more leads to keep this session going', e);
      state.outOfLeads = true;
      if (reservedTab) reservedTab.close();
    }
  }

  // Takes priority over everything below — even if the goal was also just
  // reached, or this was the last queued profile, the account being maxed
  // out for the day is the more urgent fact to surface.
  if (hitAccountLimit) {
    showIgAccountLimitPause();
    return;
  }

  const goalReached = state.sessionMode === 'goal' && state.sentCount >= state.sessionTarget;
  const hasNext = state.index < state.profiles.length - 1;
  // Advance to the next profile *before* a pacing break might interrupt —
  // otherwise Continue re-rendered the lead that was just decided (index
  // never moved), which looked like nothing happened and, if re-decided,
  // quietly ate the pacing counters' next natural threshold along with it.
  // That's also why this used to only ever show one break per session.
  if (!goalReached && hasNext) state.index++;

  // Lower priority than the account limit (a maxed-out account is the more
  // urgent fact either way) but still ahead of the normal end-of-session
  // branching — a pacing break can land on what would otherwise have been
  // the very last profile too, in which case there's nothing left to
  // resume to once it's over.
  if (needsPacingBreak) {
    if (goalReached || !hasNext) state.pacingBreakIsFinal = true;
    showSendPacingBreak();
    return;
  }

  if (!goalReached && hasNext) {
    renderProfile();
  } else if (shouldForceEndOfSessionBreak()) {
    // The session's about to end without ever having naturally hit the
    // pacing pattern's send-block threshold — force one pause in before it
    // actually ends, so a low-volume session (warming up, a small daily
    // goal) still gets at least one "go be a real person" gap.
    state.pacingBreakIsFinal = true;
    showSendPacingBreak();
  } else {
    finishInstagramPortion();
  }
}

// What decide() does once the Instagram portion of a session is truly done
// (goal reached, ran out of leads, and — if guaranteeMinOnePause applies —
// the forced final break already happened). Also what a forced final
// break's own "Continue" click falls through to, instead of resuming the
// next lead like a mid-session break does.
async function finishInstagramPortion() {
  // A daily-goal leg that reached its own target (not one that simply ran
  // dry — switching accounts wouldn't conjure up more leads) may still have
  // more of today's combined Instagram goal left to send, from a different
  // account. liRemaining is always 0 here: a combi session's LinkedIn half,
  // if any, is already sitting untouched in state.combi.liLeads and only
  // gets picked up once Instagram is *truly* done (goal met, or no account
  // left that can send) — never re-derived at each handoff.
  if (state.isDailyGoal && state.sessionKind === 'ig_message' && !state.outOfLeads) {
    try {
      const handled = await beginOrContinueDailyGoalIg(0, true);
      if (handled) return;
    } catch (e) {
      alert(`Could not start the next account's session: ${e.message}`);
    }
  }
  if (state.combi && state.sessionKind === 'ig_message') {
    // Instagram portion of a combi session just ended (goal reached, or ran
    // out of Instagram leads) — the LinkedIn batch is already fetched and
    // waiting in state.combi.liLeads (see startCombiSession).
    showCombiInterstitial();
  } else {
    showEndScreen();
  }
}

// "Always include at least one scroll break" (a Timing sequence setting) —
// only forces one if this specific session had real sends to begin with
// (nothing to "act human" around otherwise), the active account's sequence
// actually has the setting on, no pause (natural or forced) has already
// happened this session, and there's actually a pause block in the pattern
// to use.
function shouldForceEndOfSessionBreak() {
  if (state.sessionKind !== 'ig_message' || state.hadPacingBreakThisSession || state.sentCount === 0) return false;
  const seq = timingSequenceForAccount(findIgAccount(state.igAccountId));
  if (!seq || !seq.guaranteeMinOnePause) return false;
  const pauseIdx = findNextBlockOfType(seq.pacingBlocks, 0, 'pause');
  if (pauseIdx === -1) return false;
  state.activePauseBlockIndex = pauseIdx;
  return true;
}

$('#accept-btn').addEventListener('click', () => decide('sent'));
$('#reject-btn').addEventListener('click', () => decide('not_qualified'));
$('#next-unreachable-btn').addEventListener('click', () => decide('cant_message'));

// Keyboard shortcuts for the two live-session screens — new in the redesign
// (the buttons now show their key as a small badge, so they need to
// actually work). Only fires against whichever of the two decision buttons
// is currently visible, so it respects the existing canReceiveMessages
// gating (view-dashboard shows either [Not qualified, Sent] or
// [Next→/can't message], never a mix) rather than reimplementing it.
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target && /TEXTAREA|INPUT|SELECT/.test(e.target.tagName)) return;
  const activeView = document.querySelector('.view:not(.hidden)');
  if (!activeView) return;
  const k = e.key.toLowerCase();
  if (activeView.id === 'view-dashboard') {
    if (k === 's' && !$('#accept-btn').classList.contains('hidden')) decide('sent');
    else if (k === 'n' && !$('#reject-btn').classList.contains('hidden')) decide('not_qualified');
    else if (k === 'x' && !$('#next-unreachable-btn').classList.contains('hidden')) decide('cant_message');
  } else if (activeView.id === 'view-simple-session') {
    const cfg = currentSimpleConfig();
    if (k === cfg.positiveKey) decideSimple(true);
    else if (k === cfg.negativeKey) decideSimple(false);
  }
});

// ---------- END SCREEN ----------
function showEndScreen(opts = {}) {
  const sent = state.results.filter(r => r.status === 'sent');
  const rejected = state.results.filter(r => r.status === 'not_qualified');
  const cantMessage = state.results.filter(r => r.status === 'cant_message');

  clearSession();
  $('#end-sent-count').textContent = sent.length;
  $('#end-rejected-count').textContent = rejected.length;
  $('#end-cant-message-count').textContent = cantMessage.length;

  let lines;
  if (opts.combiLinkedInSaved) {
    lines = [
      `Instagram portion done — ${sent.length} message${sent.length === 1 ? '' : 's'} sent.`,
      `Your LinkedIn leads are saved — pick them up anytime from Saved Sessions.`
    ];
  } else if (opts.savedForLater) {
    lines = [
      `Here's what you got through before quitting — ${state.results.length} profile${state.results.length === 1 ? '' : 's'} decided.`,
      `The rest of this session is saved — pick it up anytime from Saved Sessions.`
    ];
  } else if (state.sessionMode === 'goal' && state.sentCount >= state.sessionTarget) {
    lines = [
      `Goal reached — you sent ${state.sentCount} of your target ${state.sessionTarget}.`,
      `${rejected.length} profile${rejected.length === 1 ? '' : 's'} along the way didn't qualify.`
    ];
  } else if (state.sessionMode === 'goal' && state.outOfLeads) {
    lines = [
      `Ran out of available leads before reaching your target — sent ${state.sentCount} of ${state.sessionTarget}.`,
      `Import more leads to keep going.`
    ];
  } else {
    lines = [
      `You've made it through all ${state.results.length} profiles.`,
      sent.length > 0 ? `${sent.length} message${sent.length === 1 ? '' : 's'} sent — nice work.` : `No messages sent today — sometimes the quality just isn't there.`
    ];
  }
  $('#end-summary-line').textContent = lines.join(' ');

  // username/fullName come from freely-editable dashboard fields (and can
  // originate from an imported CSV), so they're escaped here exactly like
  // every other place in the app that renders lead-supplied text.
  const sentList = $('#end-sent-list');
  sentList.innerHTML = sent.length
    ? sent.map(r => {
        // Instagram no longer has a template category to show (one fixed
        // first message per Messaging sequence now) — only LinkedIn still
        // has a label worth surfacing here.
        const templateLabel = r.platform === 'linkedin' ? (templatesFor('linkedin')[r.template]?.label || r.template) : null;
        return `<li><strong>${escapeHtml(leadDisplayName(r))}</strong> ${r.fullName && r.platform !== 'linkedin' ? `(${escapeHtml(r.fullName)})` : ''}${templateLabel ? ` — ${escapeHtml(templateLabel)}` : ''}</li>`;
      }).join('')
    : '<li class="muted">None</li>';

  const rejList = $('#end-rejected-list');
  rejList.innerHTML = rejected.length
    ? rejected.map(r => `<li><strong>${escapeHtml(leadDisplayName(r))}</strong> ${r.fullName && r.platform !== 'linkedin' ? `(${escapeHtml(r.fullName)})` : ''}</li>`).join('')
    : '<li class="muted">None</li>';

  const cantMessageList = $('#end-cant-message-list');
  cantMessageList.innerHTML = cantMessage.length
    ? cantMessage.map(r => `<li><strong>${escapeHtml(leadDisplayName(r))}</strong> ${r.fullName && r.platform !== 'linkedin' ? `(${escapeHtml(r.fullName)})` : ''}</li>`).join('')
    : '<li class="muted">None</li>';

  showView('end');
}

// ---------- COMBI INTERSTITIAL ----------
// Shown once the Instagram half of a combi session ends (goal reached or ran
// out of Instagram leads) — the LinkedIn batch is already sitting fetched in
// state.combi.liLeads, waiting for one of these two choices.
function showCombiInterstitial() {
  const liCount = state.combi.liLeads.length;
  $('#combi-interstitial-summary').textContent =
    `${state.sentCount} sent on Instagram. ${liCount} LinkedIn lead${liCount === 1 ? '' : 's'} ready to go whenever you are.`;
  showView('combi-interstitial');
}

$('#combi-continue-li-btn').addEventListener('click', () => {
  const liProfiles = state.combi.liLeads; // already profile-shaped — see startCombiSession
  const target = liProfiles.length;
  // Captured before beginSessionWithLeads resets state.isDailyGoal — a
  // daily-goal combi session's LinkedIn half is still part of that same goal.
  const wasDailyGoal = state.isDailyGoal;
  state.combi = null;
  beginSessionWithLeads(liProfiles, { mode: 'goal', target, kind: 'li_engagement', alreadyProfiles: true, isDailyGoal: wasDailyGoal });
});

$('#combi-save-li-btn').addEventListener('click', async () => {
  const btn = $('#combi-save-li-btn');
  btn.disabled = true;
  try {
    await fetchJson('/api/saved-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionKind: 'li_engagement',
        sessionMode: 'goal',
        sessionTarget: state.combi.liLeads.length,
        sentCount: 0,
        results: [],
        remainingProfiles: state.combi.liLeads,
        isDailyGoal: state.isDailyGoal
      })
    });
  } catch (e) {
    btn.disabled = false;
    alert(`Could not save the LinkedIn leads for later (${e.message}). Try again.`);
    return;
  }
  state.combi = null;
  btn.disabled = false;
  showEndScreen({ combiLinkedInSaved: true });
});

// ---------- IG account daily-limit pause + switch cooldown ----------

const IG_COOLDOWN_MS = 2 * 60 * 60 * 1000;

function formatCountdown(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

// The single source of truth for "is Instagram blocked from starting a new
// session right now" — populated by loadNotifications() (followups.js)
// piggybacking on the /api/notifications call every view change already
// makes, not a separate poll.
let igCooldownState = null;
let igCooldownBannerInterval = null;

function isIgCooldownActive() {
  return !!(igCooldownState && !igCooldownState.expired);
}

function renderIgCooldownBanner() {
  const banner = $('#ig-cooldown-banner');
  clearInterval(igCooldownBannerInterval);
  if (!igCooldownState) {
    banner.classList.add('hidden');
    document.body.classList.remove('has-ig-cooldown-banner');
    return;
  }
  banner.classList.remove('hidden');
  document.body.classList.add('has-ig-cooldown-banner');
  const continueBtn = $('#ig-cooldown-banner-continue-btn');
  const username = igCooldownState.accountUsername || 'your account';

  function tick() {
    const remaining = new Date(igCooldownState.until).getTime() - Date.now();
    if (remaining <= 0) {
      $('#ig-cooldown-banner-text').textContent = `✅ Ready to continue with @${username}`;
      continueBtn.classList.remove('hidden');
      clearInterval(igCooldownBannerInterval);
    } else {
      $('#ig-cooldown-banner-text').textContent = `⏳ Switching Instagram accounts — @${username} ready in ${formatCountdown(remaining)}`;
      continueBtn.classList.add('hidden');
    }
  }
  tick();
  igCooldownBannerInterval = setInterval(tick, 1000);
}

async function resumeIgCooldownSession(savedSessionId) {
  try {
    const data = await fetchJson('/api/saved-sessions');
    const session = (data.sessions || []).find(s => s.id === savedSessionId);
    if (!session) {
      alert("Could not find that saved session — it may already have been resumed elsewhere.");
      return;
    }
    resumeSavedSession(session);
  } catch (e) {
    alert(`Could not resume: ${e.message}`);
  }
}

$('#ig-cooldown-banner-continue-btn').addEventListener('click', () => {
  if (igCooldownState && igCooldownState.savedSessionId) resumeIgCooldownSession(igCooldownState.savedSessionId);
});

$('#ig-cooldown-banner-skip-btn').addEventListener('click', () => {
  if (!confirm('Skipping this makes account-switching look automated — Instagram may notice the pattern. Skip anyway?')) return;
  if (igCooldownState && igCooldownState.savedSessionId) resumeIgCooldownSession(igCooldownState.savedSessionId);
});

// Shown instead of the normal goalReached/hasNext/combi-interstitial/
// end-screen branch in decide() once an Instagram send pushes the active
// account to its daily cap.
function showIgAccountLimitPause() {
  const account = findIgAccount(state.igAccountId);
  const username = account ? account.username : (state.igAccountUsername || 'This account');
  const limit = account ? account.dailyLimit : state.igAccountTodaySentCount;
  $('#ig-limit-title').textContent = 'Daily limit reached';
  $('#ig-limit-summary').textContent = `@${username} has hit its ${limit}/day limit. Pick a different account to keep going.`;
  $('#ig-limit-picker-card').classList.remove('hidden');
  $('#ig-limit-cooldown-card').classList.add('hidden');
  $('#ig-limit-continue-li-btn').classList.toggle('hidden', !state.combi);

  // Only ever offer an account on the same platform — this picker swaps
  // state.igAccountId without refetching state.profiles, so a cross-platform
  // pick would send the wrong platform's leads through the new account.
  const currentPlatform = account && account.platform === 'threads' ? 'threads' : 'instagram';
  $('#ig-limit-continue-btn').disabled = true;
  loadIgAccounts(true).then(accounts => {
    const select = $('#ig-limit-account-select');
    const samePlatform = accounts.filter(a => (a.platform || 'instagram') === currentPlatform);
    const usable = populateAccountSelect(select, samePlatform, [state.igAccountId]);
    $('#ig-limit-no-accounts').classList.toggle('hidden', usable.length > 0);
    select.classList.toggle('hidden', usable.length === 0);
    const errorEl = $('#ig-limit-account-error');
    if (usable.length === 0) {
      errorEl.classList.add('hidden');
      // Truly nothing left to switch to. A combi session still has its
      // LinkedIn leg waiting ("Continue to LinkedIn leads" above already
      // handles that one) — but a plain Instagram session had no escape
      // hatch here at all otherwise, leaving the user stuck on this screen
      // forever instead of the session finishing the same way it would if
      // the daily goal had simply been reached with no account left.
      if (!state.combi) finishInstagramPortion();
      return;
    }
    applyAccountSelectionValidation(select, $('#ig-limit-continue-btn'), errorEl);
  });

  showView('ig-account-limit');
}

$('#ig-limit-account-select').addEventListener('change', () => {
  applyAccountSelectionValidation($('#ig-limit-account-select'), $('#ig-limit-continue-btn'), $('#ig-limit-account-error'));
});

let igLimitCountdownInterval = null;
function startIgLimitCountdown() {
  clearInterval(igLimitCountdownInterval);
  function tick() {
    const remaining = state.igCooldownUntil - Date.now();
    if (remaining <= 0) {
      clearInterval(igLimitCountdownInterval);
      $('#ig-limit-countdown').textContent = 'Ready!';
      return;
    }
    $('#ig-limit-countdown').textContent = formatCountdown(remaining);
  }
  tick();
  igLimitCountdownInterval = setInterval(tick, 1000);
}

$('#ig-limit-continue-btn').addEventListener('click', () => {
  const newAccountId = $('#ig-limit-account-select').value;
  if (!newAccountId) return;
  const account = findIgAccount(newAccountId);
  state.igAccountId = newAccountId;
  state.igAccountUsername = account ? account.username : null;
  state.igAccountTodaySentCount = account ? account.todaySentCount : 0;
  state.igCooldownUntil = Date.now() + IG_COOLDOWN_MS;
  state.igCooldownAccountId = newAccountId;
  // A different account may have a different (or no) Timing sequence
  // assigned — its pacing pattern is independent, so progress against the
  // old account's blocks doesn't carry over.
  state.pacingBlockIndex = 0;
  state.sendsInCurrentBlock = 0;
  state.currentBlockThreshold = null;
  saveSession();

  $('#ig-limit-title').textContent = 'Switching accounts';
  $('#ig-limit-summary').textContent = `Ready to continue with @${state.igAccountUsername}.`;
  $('#ig-limit-picker-card').classList.add('hidden');
  $('#ig-limit-cooldown-card').classList.remove('hidden');
  startIgLimitCountdown();
});

// Bypasses the cooldown entirely — the account-limit system is Instagram-
// only, so a mid-combi pause doesn't need to hold the LinkedIn half hostage.
$('#ig-limit-continue-li-btn').addEventListener('click', () => {
  const liProfiles = state.combi.liLeads;
  const target = liProfiles.length;
  const wasDailyGoal = state.isDailyGoal;
  state.combi = null;
  beginSessionWithLeads(liProfiles, { mode: 'goal', target, kind: 'li_engagement', alreadyProfiles: true, isDailyGoal: wasDailyGoal });
});

$('#ig-limit-skip-btn').addEventListener('click', () => {
  if (!confirm('Skipping this makes account-switching look automated — Instagram may notice the pattern. Skip anyway?')) return;
  clearInterval(igLimitCountdownInterval);
  state.igCooldownUntil = null;
  state.igCooldownAccountId = null;
  saveSession();
  showView('dashboard');
  renderProfile();
});

$('#ig-limit-home-btn').addEventListener('click', async () => {
  const btn = $('#ig-limit-home-btn');
  btn.disabled = true;
  const remainingProfiles = state.combi
    ? state.profiles.slice(state.index).map(p => ({ ...p, sessionKind: 'ig_message' }))
        .concat(state.combi.liLeads.map(p => ({ ...p, sessionKind: 'li_engagement' })))
    : state.profiles.slice(state.index);
  try {
    await fetchJson('/api/saved-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionKind: state.combi ? 'combi' : state.sessionKind,
        sessionMode: state.sessionMode,
        sessionTarget: state.sessionTarget,
        sentCount: state.sentCount,
        results: state.results,
        remainingProfiles,
        isDailyGoal: state.isDailyGoal,
        igCooldownUntil: new Date(state.igCooldownUntil).toISOString(),
        igCooldownAccountId: state.igCooldownAccountId
      })
    });
  } catch (e) {
    btn.disabled = false;
    alert(`Could not save the session (${e.message}). Nothing was lost — you're still where you were, try again.`);
    return;
  }
  clearInterval(igLimitCountdownInterval);
  resetSessionState();
  clearSession();
  showView('home');
  loadNotifications();
});

// ---------- Send pacing break (Instagram only) ----------

let pacingBreakCountdownInterval = null;

// The active pause block's own label/message/range drives this screen —
// falls back to generic copy if a block somehow has neither set (a bare
// "pause" block with no custom text).
function activePauseBlock() {
  const blocks = pacingBlocksForAccount(findIgAccount(state.igAccountId));
  return state.activePauseBlockIndex != null ? blocks[state.activePauseBlockIndex] : null;
}

function showSendPacingBreak() {
  state.hadPacingBreakThisSession = true;
  const block = activePauseBlock();
  const minutes = block ? randomInt(block.minValue, block.maxValue) : randomInt(8, 12);
  state.pacingBreakUntil = Date.now() + minutes * 60 * 1000;
  saveSession();
  showView('send-pacing-break');
  startPacingBreakCountdown();
}

function startPacingBreakCountdown() {
  clearInterval(pacingBreakCountdownInterval);
  const continueBtn = $('#pacing-break-continue-btn');
  const block = activePauseBlock();
  function tick() {
    const remaining = state.pacingBreakUntil - Date.now();
    if (remaining <= 0) {
      clearInterval(pacingBreakCountdownInterval);
      $('#pacing-break-countdown').textContent = 'Ready!';
      $('#pacing-break-status').textContent = "Whenever you're ready — hit continue.";
      continueBtn.classList.remove('hidden');
    } else {
      $('#pacing-break-countdown').textContent = formatCountdown(remaining);
    }
  }
  continueBtn.classList.add('hidden');
  $('#pacing-break-title').textContent = (block && block.label) ? block.label : 'Take a quick break';
  $('#pacing-break-status').textContent = (block && block.message)
    ? block.message
    : 'Go scroll your feed, check a few stories, like a couple posts — anything that isn\'t sending another DM.';
  const fromFollowups = state.pacingBreakSource === 'followups';
  continueBtn.textContent = fromFollowups ? 'Continue follow-ups →' : 'Continue session →';
  $('#pacing-break-home-btn').textContent = fromFollowups ? '← Back to follow-ups' : '← Go back to home';
  tick();
  pacingBreakCountdownInterval = setInterval(tick, 1000);
}

$('#pacing-break-continue-btn').addEventListener('click', () => {
  clearInterval(pacingBreakCountdownInterval);
  state.pacingBreakUntil = null;
  const wasFinal = state.pacingBreakIsFinal;
  const source = state.pacingBreakSource;
  state.pacingBreakIsFinal = false;
  state.pacingBreakSource = 'session';
  saveSession();
  if (source === 'followups') {
    // Nothing "final" about a Follow-ups-triggered break — there's no
    // session to finish, just a queue to keep working through.
    showView('followup');
  } else if (wasFinal) {
    // This was the forced "guarantee at least one break" pause at the very
    // end of the session (see shouldForceEndOfSessionBreak) — there's no
    // next lead to resume to, finish the session the same way decide()
    // would have if the break hadn't been needed.
    finishInstagramPortion();
  } else {
    showView('dashboard');
    renderProfile();
  }
});

$('#pacing-break-home-btn').addEventListener('click', async () => {
  // A Follow-ups-triggered break has no "session" to save — the queue
  // itself is just today's due leads, re-fetched on demand, not something
  // quit-and-saved. Bailing out early just means heading straight back
  // without waiting out the rest of the countdown.
  if (state.pacingBreakSource === 'followups') {
    clearInterval(pacingBreakCountdownInterval);
    state.pacingBreakUntil = null;
    state.pacingBreakSource = 'session';
    saveSession();
    showView('followup');
    return;
  }
  const btn = $('#pacing-break-home-btn');
  btn.disabled = true;
  const remainingProfiles = state.combi
    ? state.profiles.slice(state.index).map(p => ({ ...p, sessionKind: 'ig_message' }))
        .concat(state.combi.liLeads.map(p => ({ ...p, sessionKind: 'li_engagement' })))
    : state.profiles.slice(state.index);
  try {
    await fetchJson('/api/saved-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionKind: state.combi ? 'combi' : state.sessionKind,
        sessionMode: state.sessionMode,
        sessionTarget: state.sessionTarget,
        sentCount: state.sentCount,
        results: state.results,
        remainingProfiles,
        isDailyGoal: state.isDailyGoal,
        igCooldownAccountId: state.igAccountId || null
      })
    });
  } catch (e) {
    btn.disabled = false;
    alert(`Could not save the session (${e.message}). Nothing was lost — you're still where you were, try again.`);
    return;
  }
  clearInterval(pacingBreakCountdownInterval);
  resetSessionState();
  clearSession();
  btn.disabled = false;
  showView('home');
  loadNotifications();
});

// ---------- Warmup engagement session (scroll & engage, warmup-phase accounts only) ----------
//
// Deliberately isolated from the big lead-swiping `state` object (like
// igCooldownState/pacingBreakCountdownInterval above) — this is a standalone
// per-task timer, not a session over a list of leads. Time genuinely accrues
// server-side (accumulated_seconds + now-run_started_at), so there's no need
// to keep a background ticker running once you navigate away — reopening the
// notification just re-fetches the current computed state.

let warmupEngageState = { taskId: null };
let warmupEngageTickerInterval = null;

async function openWarmupEngageSession(taskId) {
  warmupEngageState.taskId = taskId;
  showView('warmup-engage');
  try {
    const task = await fetchJson(`/api/warmup-tasks/${taskId}`);
    renderWarmupEngageTask(task);
  } catch (e) {
    alert(`Could not load that session: ${e.message}`);
    showView('home');
  }
}

function renderWarmupEngageTask(task) {
  clearInterval(warmupEngageTickerInterval);
  $('#warmup-engage-title').textContent = `Scroll & engage — @${task.accountUsername}`;
  const startBtn = $('#warmup-engage-start-btn');
  const pauseBtn = $('#warmup-engage-pause-btn');
  const doneEl = $('#warmup-engage-done');
  const countdownEl = $('#warmup-engage-countdown');

  if (task.completed) {
    countdownEl.textContent = '';
    startBtn.classList.add('hidden');
    pauseBtn.classList.add('hidden');
    doneEl.classList.remove('hidden');
    return;
  }
  doneEl.classList.add('hidden');

  if (task.running) {
    startBtn.classList.add('hidden');
    pauseBtn.classList.remove('hidden');
    startWarmupEngageTicker(task);
  } else {
    pauseBtn.classList.add('hidden');
    startBtn.classList.remove('hidden');
    startBtn.textContent = task.elapsedSeconds > 0 ? 'Resume scrolling session →' : 'Start scrolling session →';
    countdownEl.textContent = formatCountdown((task.targetSeconds - task.elapsedSeconds) * 1000);
  }
}

function startWarmupEngageTicker(task) {
  clearInterval(warmupEngageTickerInterval);
  const deadline = Date.now() + (task.targetSeconds - task.elapsedSeconds) * 1000;
  const countdownEl = $('#warmup-engage-countdown');
  function tick() {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      clearInterval(warmupEngageTickerInterval);
      countdownEl.textContent = 'Done!';
      fetchJson(`/api/warmup-tasks/${warmupEngageState.taskId}/pause`, { method: 'POST' })
        .then(renderWarmupEngageTask)
        .catch(() => {});
      return;
    }
    countdownEl.textContent = formatCountdown(remaining);
  }
  tick();
  warmupEngageTickerInterval = setInterval(tick, 1000);
}

$('#warmup-engage-start-btn').addEventListener('click', async () => {
  const btn = $('#warmup-engage-start-btn');
  btn.disabled = true;
  try {
    const task = await fetchJson(`/api/warmup-tasks/${warmupEngageState.taskId}/start`, { method: 'POST' });
    renderWarmupEngageTask(task);
  } catch (e) {
    alert(`Could not start: ${e.message}`);
  } finally {
    btn.disabled = false;
  }
});

$('#warmup-engage-pause-btn').addEventListener('click', async () => {
  const btn = $('#warmup-engage-pause-btn');
  btn.disabled = true;
  clearInterval(warmupEngageTickerInterval);
  try {
    const task = await fetchJson(`/api/warmup-tasks/${warmupEngageState.taskId}/pause`, { method: 'POST' });
    renderWarmupEngageTask(task);
  } catch (e) {
    alert(`Could not pause: ${e.message}`);
  } finally {
    btn.disabled = false;
  }
});

$('#warmup-engage-home-btn').addEventListener('click', () => {
  // Deliberately doesn't pause — if it's running, it keeps genuinely
  // accruing server-side while you're away, same as actually going to
  // scroll Instagram in another tab.
  clearInterval(warmupEngageTickerInterval);
  showView('home');
  loadNotifications();
});

function resetSessionState() {
  state.profiles = [];
  state.results = [];
  state.index = 0;
  state.sessionKind = 'ig_message';
  state.sessionMode = 'fixed';
  state.sessionTarget = null;
  state.sentCount = 0;
  state.outOfLeads = false;
  state.combi = null;
  state.isDailyGoal = false;
  state.igAccountId = null;
  state.igAccountUsername = null;
  state.igAccountTodaySentCount = 0;
  state.igCooldownUntil = null;
  state.igCooldownAccountId = null;
  state.pacingBlockIndex = 0;
  state.sendsInCurrentBlock = 0;
  state.currentBlockThreshold = null;
  state.pacingBreakUntil = null;
  state.activePauseBlockIndex = null;
  state.hadPacingBreakThisSession = false;
  state.pacingBreakIsFinal = false;
}

$('#back-home-btn').addEventListener('click', () => {
  resetSessionState();
  showView('home');
});

// ---------- QUIT & SAVE ----------

// Persists whatever's left of the active Instagram-dashboard session,
// combi-aware (bundling any untouched LinkedIn batch in alongside it) — used
// by #quit-save-btn itself, a genuine exit where nothing keeps running.
// NOT used by the "Switch accounts" flow below: that flow keeps one half of
// a combi live (either the new Instagram account, or LinkedIn) while only
// the OTHER half gets parked, so it needs savePartialInstagramLeg's
// narrower, non-bundling save instead — bundling here too would let the
// still-live half get resumed a second time later and worked twice.
async function saveCurrentDashboardLeg() {
  // Mid-combi, "remaining" spans two different session kinds: whatever's
  // left of the Instagram portion, plus the LinkedIn batch that hasn't
  // started at all yet. Each profile is tagged with its own sessionKind so
  // resumeSavedSession can split them back apart later — see the 'combi'
  // branch there.
  const remainingProfiles = state.combi
    ? state.profiles.slice(state.index).map(p => ({ ...p, sessionKind: 'ig_message' }))
        .concat(state.combi.liLeads.map(p => ({ ...p, sessionKind: 'li_engagement' }))) // already profile-shaped — see startCombiSession
    : state.profiles.slice(state.index);
  if (remainingProfiles.length === 0) return { saved: false };
  await fetchJson('/api/saved-sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionKind: state.combi ? 'combi' : state.sessionKind,
      sessionMode: state.sessionMode,
      sessionTarget: state.sessionTarget,
      sentCount: state.sentCount,
      results: state.results,
      remainingProfiles,
      isDailyGoal: state.isDailyGoal,
      // Doubles as "resume with this account" even without an actual
      // cooldown — see resumeSavedSession, which passes it straight
      // through to enterResumedSession either way.
      igCooldownAccountId: state.igAccountId || null
    })
  });
  return { saved: true };
}

// Used by "Switch accounts" when leaving the Instagram dashboard (to
// another Instagram account, or to LinkedIn) — only the not-yet-decided
// Instagram leads for the account being left, never bundled with
// state.combi.liLeads, since that batch is about to keep going (either
// carried over into the new account's leg, or started live as its own
// LinkedIn session) rather than being parked too.
async function savePartialInstagramLeg() {
  const remainingProfiles = state.profiles.slice(state.index);
  if (remainingProfiles.length === 0) return { saved: false };
  await fetchJson('/api/saved-sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionKind: 'ig_message',
      sessionMode: state.sessionMode,
      sessionTarget: state.sessionTarget,
      sentCount: state.sentCount,
      results: state.results,
      remainingProfiles,
      isDailyGoal: state.isDailyGoal,
      igCooldownAccountId: state.igAccountId || null
    })
  });
  return { saved: true };
}

$('#quit-save-btn').addEventListener('click', async () => {
  // Nothing decided yet — there's nothing worth saving, and nothing should
  // be touched. Just leave.
  if (state.results.length === 0) {
    resetSessionState();
    clearSession();
    showView('home');
    return;
  }

  const btn = $('#quit-save-btn');
  btn.disabled = true;
  let result;
  try {
    result = await saveCurrentDashboardLeg();
  } catch (e) {
    btn.disabled = false;
    alert(`Could not save the rest of this session (${e.message}). Nothing was lost — you're still where you were, try again.`);
    return;
  }
  btn.disabled = false;
  showEndScreen({ savedForLater: result.saved });
});

// ---------- SIMPLE SESSION (LinkedIn engagement / connection) ----------
// Both kinds share this exact same UI (name + clickable link + two buttons)
// — only the labels and the stage the positive button targets differ. The
// negative button is always a soft-delete, same "not qualified" semantics
// the message-session dashboard already uses.
const SIMPLE_SESSION_CONFIG = {
  li_engagement: {
    title: 'Engagement session', positiveLabel: 'Engaged', positiveKey: 'e', negativeLabel: 'Not qualified', negativeKey: 'n', positiveStage: 'engaged',
    engageLabel: 'Engage before you connect',
    steps: () => [
      'Open the profile and read the latest post.',
      'Leave a genuine comment or reaction — no pitch.',
      `Mark as engaged. A connection-request reminder appears in ${state.liConnectionDelayDays} day${state.liConnectionDelayDays === 1 ? '' : 's'}.`
    ]
  },
  li_connection: {
    title: 'Connection session', positiveLabel: 'Connected', positiveKey: 'c', negativeLabel: 'Delete', negativeKey: 'n', positiveStage: 'connection_sent',
    engageLabel: 'Ready to connect', steps: () => []
  },
  // Client-account workspaces only — triages freshly imported leads before
  // they're eligible for a real outreach session at all (see
  // entryStageForWorkspace and SYSTEM_STAGE_DEFAULTS in server.js). A for
  // qualified, N for not qualified (deleted) — same two-key swipe pattern
  // as the two LinkedIn kinds above, just without the profile-prep steps.
  qualify: {
    title: 'Qualifying session', positiveLabel: 'Qualified', positiveKey: 'a', negativeLabel: 'Not qualified', negativeKey: 'n', positiveStage: 'qualified',
    engageLabel: 'Does this lead fit?', steps: () => []
  }
};

function currentSimpleConfigFor(kind) {
  return SIMPLE_SESSION_CONFIG[kind] || SIMPLE_SESSION_CONFIG.li_engagement;
}
function currentSimpleConfig() {
  return currentSimpleConfigFor(state.sessionKind);
}

function enterSimpleSession() {
  showView('simple-session');
  renderSimpleSessionProfile();
}

function renderSimpleSessionProfile() {
  const p = currentProfile();
  if (!p) return;
  const cfg = currentSimpleConfig();

  if (state.sessionMode === 'goal') {
    $('#simple-progress-current').textContent = state.sentCount;
    $('#simple-progress-total').textContent = state.sessionTarget;
    renderSessionProgressDots('simple-progress-dots', state.sessionTarget, state.sentCount);
  } else {
    $('#simple-progress-current').textContent = state.index + 1;
    $('#simple-progress-total').textContent = state.profiles.length;
    renderSessionProgressDots('simple-progress-dots', state.profiles.length, state.index);
  }

  // Hardcoded "...on LinkedIn" made sense while every simple-session kind
  // was LinkedIn-only (li_engagement/li_connection) — the qualifying
  // session can carry leads of any platform, so this now reads off the
  // actual lead the same way the main dashboard's #profile-link does.
  const isLinkedin = p.platform === 'linkedin';
  $('#simple-session-title').textContent = cfg.title;
  $('#simple-session-fullname').textContent = p.fullName || 'Unknown';
  $('#simple-session-link').href = p.profileUrl || '#';
  $('#simple-session-link').textContent = isLinkedin ? 'Open profile on LinkedIn ↗' : 'Open profile on Instagram ↗';
  $('#simple-session-avatar-link').href = p.profileUrl || '#';
  $('#simple-session-avatar-link').title = isLinkedin ? 'Open profile on LinkedIn' : 'Open profile on Instagram';
  const avatar = $('#simple-session-avatar');
  avatar.textContent = initialsFor(p.fullName || p.username);
  avatar.style.background = toneForId(p.leadId || p.username || p.fullName || '');
  $('#simple-session-headline').textContent = p.headline || '';
  $('#simple-session-headline').classList.toggle('hidden', !p.headline);
  $('#simple-session-bio').textContent = p.bio || '';
  $('#simple-session-bio').classList.toggle('hidden', !p.bio);
  $('#simple-session-engage-label').textContent = cfg.engageLabel;
  const steps = cfg.steps();
  const stepsEl = $('#simple-session-steps');
  stepsEl.classList.toggle('hidden', steps.length === 0);
  stepsEl.innerHTML = steps.map((text, i) => `
    <div class="session-li-step">
      <span class="session-li-step-n">${i + 1}</span>
      <span class="session-li-step-text">${escapeHtml(text)}</span>
    </div>`).join('');
  $('#simple-positive-btn').innerHTML = `${escapeHtml(cfg.positiveLabel)} <kbd>${cfg.positiveKey.toUpperCase()}</kbd>`;
  $('#simple-negative-btn').innerHTML = `${escapeHtml(cfg.negativeLabel)} <kbd>${cfg.negativeKey.toUpperCase()}</kbd>`;
  updateSwitchAccountsButtonVisibility();
}

async function decideSimple(positive) {
  const p = currentProfile();
  if (!p) return;
  const cfg = currentSimpleConfig();
  const status = positive ? cfg.positiveStage : 'not_qualified';

  // Must happen here, synchronously (before any `await` below), or the
  // browser treats it as a popup once the A/N key's user-gesture
  // activation lapses — same reasoning as decide()'s knownNext handling.
  // Only the qualifying session auto-opens at all (li_engagement/
  // li_connection stay manual-open, unchanged) — see beginSessionWithLeads.
  // Goal-mode top-up (no known next profile yet) never applies to
  // qualifying sessions in practice, so there's nothing to reserve here.
  if (state.sessionKind === 'qualify') {
    const knownNext = state.profiles[state.index + 1];
    if (knownNext) openProfileTab(knownNext.profileUrl);
  }

  const positiveBtn = $('#simple-positive-btn');
  const negativeBtn = $('#simple-negative-btn');
  positiveBtn.disabled = true;
  negativeBtn.disabled = true;

  // Goal mode (Home's "reach N engaged") tops the queue back up on a
  // disqualify the same way the message-session dashboard's decide() does —
  // see the comment there for why the tab-reservation dance isn't needed
  // here (no tab is opened automatically in a simple session at all,
  // except the qualifying session above).
  const sentCountAfterThis = state.sentCount + (positive ? 1 : 0);
  const willNeedTopUp = state.sessionMode === 'goal'
    && state.index >= state.profiles.length - 1
    && sentCountAfterThis < state.sessionTarget;

  if (p.leadId) {
    try {
      if (positive) {
        await fetchJson(`/api/leads/${p.leadId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ stage: cfg.positiveStage })
        });
      } else {
        await deleteLeads([p.leadId]);
      }
    } catch (e) {
      alert(`Could not save that: ${e.message}`);
      positiveBtn.disabled = false;
      negativeBtn.disabled = false;
      return;
    }
  }
  loadNotifications();

  state.results.push({ platform: p.platform, fullName: p.fullName, profileUrl: p.profileUrl, status });
  if (positive) state.sentCount++;

  if (willNeedTopUp) {
    try {
      const excludeIds = state.profiles.map(pr => pr.leadId).filter(Boolean);
      // The qualifying session tops up from the raw 'new' pool it's
      // triaging — every other simple-session kind wants whatever's
      // actually sendable (entryStageForWorkspace).
      const stage = state.sessionKind === 'qualify' ? 'new' : entryStageForWorkspace();
      const data = await fetchJson('/api/leads/next', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: 1, excludeIds, platform: p.platform, stage })
      });
      const newLeads = data.leads || [];
      if (newLeads.length > 0) {
        state.profiles.push(leadToProfile(newLeads[0]));
      } else {
        state.outOfLeads = true;
      }
    } catch (e) {
      console.error('Could not fetch more leads to keep this session going', e);
      state.outOfLeads = true;
    }
  }

  positiveBtn.disabled = false;
  negativeBtn.disabled = false;

  const goalReached = state.sessionMode === 'goal' && state.sentCount >= state.sessionTarget;
  const hasNext = state.index < state.profiles.length - 1;
  if (!goalReached && hasNext) {
    state.index++;
    saveSession();
    renderSimpleSessionProfile();
  } else {
    showSimpleSessionEndScreen();
  }
}

$('#simple-positive-btn').addEventListener('click', () => decideSimple(true));
$('#simple-negative-btn').addEventListener('click', () => decideSimple(false));

function showSimpleSessionEndScreen(opts = {}) {
  const cfg = currentSimpleConfig();
  const positive = state.results.filter(r => r.status === cfg.positiveStage);
  const negative = state.results.filter(r => r.status !== cfg.positiveStage);

  clearSession();
  $('#simple-end-positive-count').textContent = positive.length;
  $('#simple-end-positive-label').textContent = cfg.positiveLabel.replace(/^[^\w]*/, '').toLowerCase();
  $('#simple-end-negative-count').textContent = negative.length;
  $('#simple-end-negative-label').textContent = cfg.negativeLabel.replace(/^[^\w]*/, '').toLowerCase();

  let line;
  if (opts.savedForLater) {
    line = `Here's what you got through before quitting — ${state.results.length} lead${state.results.length === 1 ? '' : 's'} decided. The rest of this session is saved — pick it up anytime from Saved Sessions.`;
  } else if (state.sessionMode === 'goal' && state.sentCount >= state.sessionTarget) {
    line = `Goal reached — ${cfg.positiveLabel.replace(/^[^\w]*/, '').toLowerCase()} ${state.sentCount} of your target ${state.sessionTarget}.`;
  } else if (state.sessionMode === 'goal' && state.outOfLeads) {
    line = `Ran out of available leads before reaching your target — ${cfg.positiveLabel.replace(/^[^\w]*/, '').toLowerCase()} ${state.sentCount} of ${state.sessionTarget}. Import more leads to keep going.`;
  } else {
    line = `You've made it through all ${state.results.length} lead${state.results.length === 1 ? '' : 's'}.`;
  }
  $('#simple-end-summary-line').textContent = line;

  showView('simple-end');
}

// Shared by #simple-quit-save-btn and "Switch accounts" when leaving the
// LinkedIn simple session (always to Instagram — see
// updateSwitchAccountsButtonVisibility, LinkedIn has no further "switch"
// destination of its own).
async function saveCurrentSimpleLeg() {
  const remainingProfiles = state.profiles.slice(state.index);
  if (remainingProfiles.length === 0) return { saved: false };
  await fetchJson('/api/saved-sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionKind: state.sessionKind,
      sessionMode: state.sessionMode,
      sessionTarget: state.sessionTarget,
      sentCount: state.sentCount,
      results: state.results,
      remainingProfiles,
      isDailyGoal: state.isDailyGoal
    })
  });
  return { saved: true };
}

$('#simple-quit-save-btn').addEventListener('click', async () => {
  if (state.results.length === 0) {
    resetSessionState();
    clearSession();
    showView('home');
    return;
  }
  const btn = $('#simple-quit-save-btn');
  btn.disabled = true;
  let result;
  try {
    result = await saveCurrentSimpleLeg();
  } catch (e) {
    btn.disabled = false;
    alert(`Could not save the rest of this session (${e.message}). Nothing was lost — you're still where you were, try again.`);
    return;
  }
  btn.disabled = false;
  showSimpleSessionEndScreen({ savedForLater: result.saved });
});

$('#simple-end-back-btn').addEventListener('click', () => {
  resetSessionState();
  showView('home');
});

// ---------- SWITCH ACCOUNTS (mid-session, deliberate — no anti-detection
// cooldown, unlike the reactive "daily limit reached" flow) ----------
// Reachable from both the Instagram dashboard (switch to another due
// Instagram account, or to LinkedIn if this is a combi session) and the
// LinkedIn simple session (switch to a due Instagram account). Whichever
// leg is active gets saved for later first, exactly like "Quit & save"
// already does, so nothing is ever lost.

// account id -> its pending saved_sessions row, refreshed every time the
// modal opens.
let switchAccountsPendingByAccount = {};
// { accountId } while the leads-count step is showing, cleared once
// confirmed/cancelled/backed-out-of.
let switchAccountsSizeStepFor = null;
// Set fresh every time the modal opens, read by switchToInstagramAccount —
// which platform's leads to fetch once a card is picked (this modal doesn't
// refetch state.profiles itself, so the new account must match the session
// that was already running).
let switchAccountsCurrentPlatform = 'instagram';

async function openSwitchAccountsModal() {
  const accounts = await loadIgAccounts(true);
  const currentAccountId = state.sessionKind === 'ig_message' ? state.igAccountId : null;
  const currentAccount = currentAccountId ? findIgAccount(currentAccountId) : null;
  switchAccountsCurrentPlatform = currentAccount && currentAccount.platform === 'threads' ? 'threads' : 'instagram';
  const usable = accounts.filter(a => a.id !== currentAccountId && (a.platform || 'instagram') === switchAccountsCurrentPlatform && accountCanSendToday(a));

  switchAccountsPendingByAccount = {};
  try {
    const data = await fetchJson('/api/saved-sessions');
    (data.sessions || []).forEach(s => {
      if (s.sessionKind === 'ig_message' && s.igCooldownAccountId) {
        switchAccountsPendingByAccount[s.igCooldownAccountId] = s;
      }
    });
  } catch (e) {
    console.error('Could not check for pending saved sessions', e);
  }

  const showLinkedInOption = state.sessionKind === 'ig_message' && !!state.combi;
  const cards = [];
  if (showLinkedInOption) {
    const liCount = state.combi.liLeads.length;
    cards.push(`
      <button type="button" class="daily-goal-account-card" data-switch-li="1">
        <div class="account-photo account-photo-placeholder">in</div>
        <div class="daily-goal-account-card-main">
          <div class="daily-goal-account-card-username">Switch to LinkedIn</div>
          <div class="daily-goal-account-card-meta">${liCount} lead${liCount === 1 ? '' : 's'} ready to go</div>
        </div>
      </button>`);
  }
  // accountPhotoHtml/formatAccountAge — defined in followups.js, callable
  // here since every public/*.js file shares one global scope (same reuse
  // already relied on by the daily-goal account picker).
  usable.forEach(a => {
    const seq = (messageSequencesCache || []).find(s => s.id === a.messageSequenceId);
    const seqName = seq ? seq.name : 'No sequence assigned';
    const pending = switchAccountsPendingByAccount[a.id];
    cards.push(`
      <button type="button" class="daily-goal-account-card" data-account-id="${a.id}">
        ${accountPhotoHtml(a)}
        <div class="daily-goal-account-card-main">
          <div class="daily-goal-account-card-username">@${escapeHtml(a.username)}</div>
          <div class="daily-goal-account-card-meta">
            ${escapeHtml(seqName)} · ${formatAccountAge(a.ageDays)}<br>
            ${pending ? 'Resume paused session →' : `${a.todaySentCount}/${a.dailyLimit} sent today · ${a.effectiveRemainingForNewSends} left today`}
          </div>
        </div>
      </button>`);
  });

  $('#switch-accounts-list').innerHTML = cards.join('');
  $('#switch-accounts-list').classList.toggle('hidden', cards.length === 0);
  $('#switch-accounts-empty').classList.toggle('hidden', cards.length > 0);
  $('#switch-accounts-size-step').classList.add('hidden');
  switchAccountsSizeStepFor = null;
  $('#switch-accounts-modal').classList.remove('hidden');
}

$('#switch-accounts-btn').addEventListener('click', openSwitchAccountsModal);
$('#simple-switch-accounts-btn').addEventListener('click', openSwitchAccountsModal);

$('#switch-accounts-list').addEventListener('click', (e) => {
  if (e.target.closest('[data-switch-li]')) {
    switchToLinkedIn();
    return;
  }
  const card = e.target.closest('[data-account-id]');
  if (!card) return;
  const accountId = card.dataset.accountId;
  const pending = switchAccountsPendingByAccount[accountId];
  if (pending) {
    switchToInstagramAccount(accountId, null, pending);
    return;
  }
  switchAccountsSizeStepFor = accountId;
  const account = findIgAccount(accountId);
  $('#switch-accounts-size-title').textContent = `How many leads for @${account ? account.username : 'this account'}?`;
  $('#switch-accounts-list').classList.add('hidden');
  $('#switch-accounts-empty').classList.add('hidden');
  $('#switch-accounts-size-step').classList.remove('hidden');
});

$('#switch-accounts-size-back-btn').addEventListener('click', () => {
  switchAccountsSizeStepFor = null;
  $('#switch-accounts-size-step').classList.add('hidden');
  $('#switch-accounts-list').classList.remove('hidden');
});

$all('.switch-size-preset-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    $all('.switch-size-preset-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    $('#switch-accounts-size-input').value = btn.dataset.size;
  });
});
$('#switch-accounts-size-input').addEventListener('input', () => {
  const val = $('#switch-accounts-size-input').value;
  $all('.switch-size-preset-btn').forEach(b => b.classList.toggle('active', b.dataset.size === val));
});

$('#switch-accounts-size-confirm-btn').addEventListener('click', async () => {
  if (!switchAccountsSizeStepFor) return;
  const rawCount = Number($('#switch-accounts-size-input').value);
  const count = Math.max(1, Number.isFinite(rawCount) && rawCount > 0 ? Math.round(rawCount) : 15);
  const accountId = switchAccountsSizeStepFor;
  switchAccountsSizeStepFor = null;
  await switchToInstagramAccount(accountId, count, null);
});

$('#switch-accounts-cancel-btn').addEventListener('click', () => {
  switchAccountsSizeStepFor = null;
  $('#switch-accounts-modal').classList.add('hidden');
});

function closeSwitchAccountsModal() {
  $('#switch-accounts-modal').classList.add('hidden');
}

async function switchToInstagramAccount(accountId, count, existingSession) {
  try {
    if (SIMPLE_SESSION_KINDS.includes(state.sessionKind)) {
      await saveCurrentSimpleLeg();
    } else {
      await savePartialInstagramLeg();
    }
  } catch (e) {
    alert(`Could not save your progress before switching (${e.message}). Nothing was lost — you're still where you were, try again.`);
    return;
  }
  closeSwitchAccountsModal();
  try {
    if (existingSession) {
      resumeSavedSession(existingSession);
    } else {
      // Manually switching accounts is still the same continuous sending
      // session from a pacing standpoint — isHandoff:true keeps the pacing
      // clock running instead of restarting it at 0 for the new account.
      await startSinglePlatformSession(switchAccountsCurrentPlatform, count, state.isDailyGoal, accountId, true);
      // startSinglePlatformSession silently writes an insufficient-leads
      // message into #home-session-error and returns (rather than
      // throwing) when there aren't enough leads — invisible here since
      // Home isn't the active view. Surface it as a real error instead of
      // leaving the screen stuck on the leg that was just saved away (same
      // fix as the daily-goal account picker's startLegForAccount).
      const homeError = $('#home-session-error');
      if (!homeError.classList.contains('hidden')) {
        const message = homeError.textContent.trim();
        homeError.classList.add('hidden');
        throw new Error(message || 'Not enough leads available right now.');
      }
    }
  } catch (e) {
    alert(`Could not switch accounts: ${e.message}`);
  }
}

async function switchToLinkedIn() {
  try {
    await savePartialInstagramLeg();
  } catch (e) {
    alert(`Could not save your progress before switching (${e.message}). Nothing was lost — you're still where you were, try again.`);
    return;
  }
  closeSwitchAccountsModal();
  // Same three steps #combi-continue-li-btn's handler runs.
  const liProfiles = state.combi.liLeads;
  const target = liProfiles.length;
  const wasDailyGoal = state.isDailyGoal;
  state.combi = null;
  await beginSessionWithLeads(liProfiles, { mode: 'goal', target, kind: 'li_engagement', alreadyProfiles: true, isDailyGoal: wasDailyGoal });
}

// Toggles #switch-accounts-btn (dashboard) / #simple-switch-accounts-btn
// (LinkedIn simple session) based on the already-cached account list — no
// forced network call on every render; the modal itself force-refreshes
// when actually opened.
function updateSwitchAccountsButtonVisibility() {
  const accounts = igAccountsCache || [];
  if (state.sessionKind === 'ig_message') {
    const currentAccount = findIgAccount(state.igAccountId);
    const currentPlatform = currentAccount && currentAccount.platform === 'threads' ? 'threads' : 'instagram';
    const hasOtherAccount = accounts.some(a => a.id !== state.igAccountId && (a.platform || 'instagram') === currentPlatform && accountCanSendToday(a));
    $('#switch-accounts-btn').classList.toggle('hidden', !(hasOtherAccount || !!state.combi));
  } else if (SIMPLE_SESSION_KINDS.includes(state.sessionKind)) {
    const hasAnyAccount = accounts.some(a => accountCanSendToday(a));
    $('#simple-switch-accounts-btn').classList.toggle('hidden', !hasAnyAccount);
  }
}

// ---------- SAVED SESSIONS ----------
const savedSessionsState = { sessions: [], viewingId: null, typeFilter: 'all' };

// Maps the persisted sessionKind to the display type the user asked for
// ("whether it was an Instagram session, a LinkedIn session or a combi
// session"). li_message/li_engagement/li_connection are all "LinkedIn" here
// — the distinction between them only matters once you're inside resuming it.
function savedSessionTypeCategory(session) {
  if (session.sessionKind === 'combi') return 'combi';
  if (session.sessionKind === 'ig_message') return 'instagram';
  return 'linkedin';
}
function savedSessionTypeLabel(session) {
  const cat = savedSessionTypeCategory(session);
  return cat === 'combi' ? 'Combi' : cat === 'instagram' ? 'Instagram' : 'LinkedIn';
}

function savedSessionSummary(session) {
  const parts = [];
  // Simple sessions (engagement/connection) never have a 'sent' status —
  // decideSimple() records the platform-specific positive stage instead
  // (engaged/connection_sent), so they need their own bucket labels rather
  // than the message-session sent/not-qualified/can't-message ones.
  if (SIMPLE_SESSION_KINDS.includes(session.sessionKind)) {
    const cfg = currentSimpleConfigFor(session.sessionKind);
    const positive = session.results.filter(r => r.status === cfg.positiveStage).length;
    const negative = session.results.length - positive;
    if (positive) parts.push(`${positive} ${cfg.positiveLabel.replace(/^[^\w]*/, '').toLowerCase()}`);
    if (negative) parts.push(`${negative} ${cfg.negativeLabel.replace(/^[^\w]*/, '').toLowerCase()}`);
  } else {
    const sent = session.results.filter(r => r.status === 'sent').length;
    const rejected = session.results.filter(r => r.status === 'not_qualified').length;
    const cantMessage = session.results.filter(r => r.status === 'cant_message').length;
    if (sent) parts.push(`${sent} sent`);
    if (rejected) parts.push(`${rejected} not qualified`);
    if (cantMessage) parts.push(`${cantMessage} can't message`);
  }
  parts.push(`${session.remainingProfiles.length} remaining`);
  return parts.join(' · ');
}

async function loadSavedSessions() {
  try {
    const data = await fetchJson('/api/saved-sessions');
    savedSessionsState.sessions = data.sessions || [];
  } catch (e) {
    console.error('Could not load saved sessions', e);
    alert(`Could not load saved sessions: ${e.message}`);
  }
  renderSavedSessionsList();
}

$('#saved-sessions-type-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  $all('#saved-sessions-type-tabs .range-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  savedSessionsState.typeFilter = btn.dataset.typeFilter;
  renderSavedSessionsList();
});

function renderSavedSessionsList() {
  const list = $('#saved-sessions-list');
  const empty = $('#saved-sessions-empty');
  const emptyCard = $('#saved-sessions-empty-card');
  const filtered = savedSessionsState.typeFilter === 'all'
    ? savedSessionsState.sessions
    : savedSessionsState.sessions.filter(s => savedSessionTypeCategory(s) === savedSessionsState.typeFilter);

  if (filtered.length === 0) {
    list.innerHTML = '';
    empty.textContent = savedSessionsState.sessions.length === 0
      ? 'Use "Quit & save" mid-session to pick one up later.'
      : 'No saved sessions match this filter.';
    emptyCard.classList.remove('hidden');
    return;
  }
  emptyCard.classList.add('hidden');
  // username/fullName are freely-editable, possibly CSV-imported text —
  // escaped here like everywhere else this app renders lead-supplied text.
  list.innerHTML = filtered.map(s => {
    const total = s.results.length + s.remainingProfiles.length;
    const pct = total > 0 ? Math.round((s.results.length / total) * 100) : 0;
    const faces = s.remainingProfiles.slice(0, 4).map(p => {
      const name = leadDisplayName(p);
      return `<span class="saved-session-face" style="background:${toneForId(p.leadId || name)}">${escapeHtml(initialsFor(p.fullName || p.username))}</span>`;
    }).join('');
    const moreCount = s.remainingProfiles.length - 4;
    const more = moreCount > 0 ? `<span class="saved-session-face saved-session-face-more">+${moreCount}</span>` : '';
    return `
    <div class="saved-session-card" data-id="${s.id}">
      <div class="saved-session-card-top">
        <div class="saved-session-main">
          <span class="saved-session-summary">${escapeHtml(savedSessionSummary(s))}</span>
          <span class="muted">${escapeHtml(timeAgo(s.createdAt))}</span>
        </div>
        <span class="saved-session-type-badge saved-session-type-${savedSessionTypeCategory(s)}">${escapeHtml(savedSessionTypeLabel(s))}</span>
      </div>
      <div class="saved-session-faces">${faces}${more}</div>
      <div class="saved-session-progress-track"><div class="saved-session-progress-fill" style="width:${pct}%"></div></div>
      <div class="saved-session-card-actions">
        <button type="button" class="saved-session-continue-btn" data-id="${s.id}">Continue →</button>
        <button type="button" class="saved-session-view-btn" data-id="${s.id}">View leads</button>
      </div>
    </div>`;
  }).join('');
}

// Deleting a saved session only discards the saved copy of the queue — the
// leads in it are untouched (still sit at stage='new', same as any other
// undecided lead) and can be picked up again through a normal session.
async function deleteSavedSession(id) {
  if (!confirm("Delete this saved session? The leads in it aren't affected — they'll stay as they are and can still be reached through a normal session.")) return;
  try {
    await fetchJson(`/api/saved-sessions/${id}`, { method: 'DELETE' });
  } catch (e) {
    alert(`Could not delete: ${e.message}`);
    return;
  }
  savedSessionsState.sessions = savedSessionsState.sessions.filter(s => s.id !== id);
  renderSavedSessionsList();
  if (savedSessionsState.viewingId === id) {
    savedSessionsState.viewingId = null;
    showView('saved-sessions');
  }
}

$('#saved-sessions-list').addEventListener('click', (e) => {
  const continueBtn = e.target.closest('.saved-session-continue-btn');
  if (continueBtn) {
    e.stopPropagation();
    const session = savedSessionsState.sessions.find(s => s.id === continueBtn.dataset.id);
    if (session) resumeSavedSession(session);
    return;
  }
  // "View leads" has no handler of its own — it (and clicking anywhere
  // else on the card) falls through to the same open-detail action below.
  const card = e.target.closest('.saved-session-card');
  if (card) showSavedSessionDetail(card.dataset.id);
});

function showSavedSessionDetail(id) {
  const session = savedSessionsState.sessions.find(s => s.id === id);
  if (!session) return;
  savedSessionsState.viewingId = id;
  $('#saved-session-summary').innerHTML = `
    <div style="display:flex;flex-direction:column;gap:10px;">
      <h1 style="margin:0;font-size:2.6rem;line-height:1.05;letter-spacing:-0.02em;font-weight:500;">${escapeHtml(savedSessionTypeLabel(session))} session</h1>
      <p class="muted" style="margin:0;">${escapeHtml(timeAgo(session.createdAt))} · ${escapeHtml(savedSessionSummary(session))}</p>
    </div>
  `;
  const list = $('#saved-session-remaining-list');
  list.innerHTML = session.remainingProfiles.length
    ? session.remainingProfiles.map(p => {
        const name = leadDisplayName(p);
        return `
        <li class="saved-session-lead-row">
          <span class="saved-session-face" style="background:${toneForId(p.leadId || name)}">${escapeHtml(initialsFor(p.fullName || p.username))}</span>
          <span class="saved-session-lead-name">${escapeHtml(name)}</span>
          <span class="muted">${p.platform === 'linkedin' ? 'LinkedIn' : 'Instagram'}</span>
          <span class="saved-session-lead-followers">${p.followers ? Number(p.followers).toLocaleString('en-US') : ''}</span>
        </li>`;
      }).join('')
    : '<li class="muted saved-session-lead-row">None</li>';
  $('#saved-session-combi-actions').classList.toggle('hidden', session.sessionKind !== 'combi');
  showView('saved-session-detail');
}

$('#saved-session-back-btn').addEventListener('click', () => showView('saved-sessions'));

$('#saved-session-continue-btn').addEventListener('click', () => {
  const session = savedSessionsState.sessions.find(s => s.id === savedSessionsState.viewingId);
  if (session) resumeSavedSession(session);
});

$('#saved-session-delete-btn').addEventListener('click', () => {
  if (savedSessionsState.viewingId) deleteSavedSession(savedSessionsState.viewingId);
});

// Combi detail view only — resumes just one half of a saved combi session.
// The other half (if any profiles remain on that side) is re-saved as its
// own fresh saved session first, so choosing "only IG" never silently drops
// the LinkedIn leads still sitting there.
async function resumeSavedSessionPortion(kind) {
  const session = savedSessionsState.sessions.find(s => s.id === savedSessionsState.viewingId);
  if (!session) return;
  const chosen = session.remainingProfiles.filter(p => p.sessionKind === kind);
  const other = session.remainingProfiles.filter(p => p.sessionKind !== kind);
  if (chosen.length === 0) {
    alert("There's nothing on that side to continue.");
    return;
  }

  if (other.length > 0) {
    const otherKind = other[0].sessionKind;
    // The Instagram side may already have partial progress from before this
    // was quit-saved (session.sentCount/sessionTarget/results always refer
    // to the Instagram portion — see the quit-save-btn handler); the
    // LinkedIn side never does, since it hadn't started yet.
    const otherIsIg = otherKind === 'ig_message';
    try {
      await fetchJson('/api/saved-sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionKind: otherKind,
          sessionMode: 'goal',
          sessionTarget: otherIsIg ? session.sessionTarget : other.length,
          sentCount: otherIsIg ? session.sentCount : 0,
          results: otherIsIg ? session.results : [],
          remainingProfiles: other,
          isDailyGoal: session.isDailyGoal
        })
      });
    } catch (e) {
      alert(`Could not save the other portion (${e.message}). Nothing was changed — try again.`);
      return;
    }
  }

  try {
    await fetchJson(`/api/saved-sessions/${session.id}`, { method: 'DELETE' });
  } catch (e) {
    console.error('Could not remove the original combi saved session', e);
  }

  const chosenIsIg = kind === 'ig_message';
  state.results = chosenIsIg ? (session.results || []) : [];
  enterResumedSession(
    chosen, kind, 'goal',
    chosenIsIg ? session.sessionTarget : chosen.length,
    chosenIsIg ? (session.sentCount || 0) : 0,
    session.isDailyGoal,
    session.igCooldownAccountId
  );
}

$('#saved-session-continue-ig-btn').addEventListener('click', () => resumeSavedSessionPortion('ig_message'));
$('#saved-session-continue-li-btn').addEventListener('click', () => resumeSavedSessionPortion('li_engagement'));

// Resumes a plain (non-combi) saved session — always exactly one kind, so
// this is the shared tail end of resumeSavedSession/resumeSavedSessionPortion.
// A saved/paused session's queued-but-undecided leads are a snapshot from
// whenever it was saved — if it sat unconsumed long enough for one of
// those leads to get legitimately contacted in the meantime (a different
// session, a different account), resuming blind would re-present it as if
// still fresh. Re-checks every queued lead against its real current stage
// right before the resume is applied, dropping anything that's moved on.
// Profiles still queued in `profiles[0..index)` (shouldn't happen — a
// resume always starts at index 0 — but guarded defensively) are left
// alone since they're not about to be re-presented.
async function dropStaleProfiles(profiles, sessionKind) {
  const leadIds = profiles.map(p => p.leadId).filter(Boolean);
  if (leadIds.length === 0) return profiles;
  // Only ig_message/li_engagement (and the qualifying session itself) pull
  // from the 'new'-vs-'qualified' pool this distinction is about — every
  // other kind (li_connection, li_message, combi) keeps the prior
  // behavior (defaults to 'new' server-side, unchanged by this param).
  const stage = sessionKind === 'qualify' ? 'new'
    : (sessionKind === 'ig_message' || sessionKind === 'li_engagement') ? entryStageForWorkspace()
    : undefined;
  let availableIds;
  try {
    const data = await fetchJson('/api/leads/still-available', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leadIds, stage })
    });
    availableIds = new Set(data.availableIds || []);
  } catch (e) {
    console.error('Could not validate saved-session leads, resuming unfiltered', e);
    return profiles;
  }
  const fresh = profiles.filter(p => !p.leadId || availableIds.has(p.leadId));
  const staleCount = profiles.length - fresh.length;
  if (staleCount > 0) {
    alert(`${staleCount} lead${staleCount === 1 ? '' : 's'} in this saved session ${staleCount === 1 ? 'has' : 'have'} already been contacted elsewhere since this was saved, so ${staleCount === 1 ? "it's" : "they're"} been skipped.`);
  }
  return fresh;
}

async function enterResumedSession(profiles, sessionKind, sessionMode, sessionTarget, sentCount, isDailyGoal, accountId) {
  profiles = await dropStaleProfiles(profiles, sessionKind);
  if (profiles.length === 0) {
    // Every queued lead turned out to already be handled elsewhere — same
    // "nothing left to resume" outcome resumeSavedSession already shows for
    // a save that was empty to begin with, just discovered one step later.
    showView('home');
    return;
  }
  state.profiles = profiles;
  state.index = 0;
  state.sessionKind = sessionKind;
  state.sessionMode = sessionMode;
  state.sessionTarget = sessionTarget;
  state.sentCount = sentCount;
  state.outOfLeads = false;
  state.isDailyGoal = !!isDailyGoal;
  state.igCooldownUntil = null;
  state.igCooldownAccountId = null;
  state.pacingBlockIndex = 0;
  state.sendsInCurrentBlock = 0;
  state.currentBlockThreshold = null;
  state.pacingBreakUntil = null;
  state.activePauseBlockIndex = null;
  state.hadPacingBreakThisSession = false;
  state.pacingBreakIsFinal = false;
  if (accountId && sessionKind === 'ig_message') {
    // force:true — see beginSessionWithLeads for why a resumed session can't
    // just trust whatever Timing/Messaging sequence data happened to be
    // cached since the last full page load.
    const accounts = await loadIgAccounts(true);
    const account = accounts.find(a => a.id === accountId);
    state.igAccountId = accountId;
    state.igAccountUsername = account ? account.username : null;
    state.igAccountTodaySentCount = account ? account.todaySentCount : 0;
  } else {
    state.igAccountId = null;
    state.igAccountUsername = null;
    state.igAccountTodaySentCount = 0;
  }
  saveSession();
  if (SIMPLE_SESSION_KINDS.includes(sessionKind)) {
    enterSimpleSession();
    return;
  }
  // No tab opened here — see the note in beginSessionWithLeads. The re-run
  // preload's "GO!" button is what opens it once ready.
  preloadSessionVideos();
}

function resumeSavedSession(session) {
  if (!session.remainingProfiles || session.remainingProfiles.length === 0) {
    fetchJson(`/api/saved-sessions/${session.id}`, { method: 'DELETE' }).catch(() => {});
    showView('home');
    return;
  }
  state.results = session.results || [];
  // Consumed — remove it so it doesn't linger in the list while it's being
  // worked on again. Best-effort/not awaited: a failure here just leaves an
  // unused row behind (harmless clutter), not worth blocking on.
  fetchJson(`/api/saved-sessions/${session.id}`, { method: 'DELETE' }).catch(e => console.error('Could not remove saved session', e));

  if (session.sessionKind === 'combi') {
    // Split back apart by the per-profile sessionKind tag set when this was
    // quit-saved (see the quit-save-btn handler) — resume straight into
    // whatever's left of the Instagram portion, with the LinkedIn batch
    // stashed for the interstitial once that finishes, exactly like a fresh
    // combi session.
    const igProfiles = session.remainingProfiles.filter(p => p.sessionKind === 'ig_message');
    const liProfiles = session.remainingProfiles.filter(p => p.sessionKind === 'li_engagement');
    state.combi = { liLeads: liProfiles };
    enterResumedSession(igProfiles, 'ig_message', session.sessionMode || 'goal', session.sessionTarget ?? null, session.sentCount || 0, session.isDailyGoal, session.igCooldownAccountId);
    return;
  }

  // igCooldownAccountId doubles as "the account this saved ig_message
  // session should resume with" whether or not an actual cooldown applied —
  // see the quit-save-btn handler, which sets it on every Instagram save,
  // not just cooldown-forced ones.
  enterResumedSession(session.remainingProfiles, session.sessionKind || 'ig_message', session.sessionMode || 'fixed', session.sessionTarget ?? null, session.sentCount || 0, session.isDailyGoal, session.igCooldownAccountId);
}

// ---------- ANALYTICS ----------
let currentRange = 'today';

// Matches followups.js's own OPENER_LABELS (used on the Messaging sequences
// editor) — duplicated with a distinct name rather than shared across files,
// since plain <script> tags share one global scope and two `const`s with the
// same name across files would be a SyntaxError, not a silent overwrite.
const ANALYTICS_OPENER_LABELS = ['Variant A', 'Variant B', 'Variant C', 'Variant D'];

// Scoped to #range-tabs specifically (not a blanket $all('.range-tab')) —
// that class is now reused by every platform/type toggle across the app
// (Leads, Home, Saved Sessions, Settings' phase tabs), and a page-wide
// selector here would attach this click handler to all of them too.
$('#range-tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('.range-tab');
  if (!tab) return;
  $all('#range-tabs .range-tab').forEach(t => t.classList.remove('active'));
  tab.classList.add('active');
  currentRange = tab.dataset.range;
  loadAnalytics(currentRange);
});

const RANGE_LABELS = {
  today: 'vs yesterday',
  week: 'vs last week',
  month: 'vs last month',
  '3months': 'vs previous 3 months',
  year: 'vs last year',
  all: ''
};

let analyticsPlatformFilter = 'all';

$('#analytics-platform-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  $all('#analytics-platform-tabs .range-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  analyticsPlatformFilter = btn.dataset.platform;
  loadAnalytics(currentRange);
});

// "Overview" (the existing date-ranged funnel/chart) vs "Opener A/B test" —
// the latter is deliberately its own tab bar, independent of the
// range/platform tabs above, since opener performance is a cumulative
// all-time comparison, not something scoped to a period (see
// GET /api/analytics/openers).
$('#analytics-mode-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  $all('#analytics-mode-tabs .range-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  const mode = btn.dataset.mode;
  $('#analytics-overview-section').classList.toggle('hidden', mode !== 'overview');
  $('#analytics-send-times-section').classList.toggle('hidden', mode !== 'send-times');
  $('#analytics-openers-section').classList.toggle('hidden', mode !== 'openers');
  $('#analytics-accounts-section').classList.toggle('hidden', mode !== 'accounts');
  $('#analytics-audience-section').classList.toggle('hidden', mode !== 'audience');
  if (mode === 'send-times') loadAnalyticsSendTimes();
  if (mode === 'openers') loadAnalyticsOpeners();
  if (mode === 'accounts') loadAnalyticsAccounts();
  if (mode === 'audience') loadAnalyticsAudience();
});

$('#an-weekday-cta-btn').addEventListener('click', () => {
  $('#analytics-mode-tabs [data-mode="send-times"]').click();
});

let stRange = 'week';
let stPlatform = 'all';

$('#st-range-tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('.range-tab');
  if (!tab) return;
  $all('#st-range-tabs .range-tab').forEach(t => t.classList.remove('active'));
  tab.classList.add('active');
  stRange = tab.dataset.range;
  loadAnalyticsSendTimes();
});

$('#st-platform-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  $all('#st-platform-tabs .range-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  stPlatform = btn.dataset.platform;
  loadAnalyticsSendTimes();
});

let stLastData = null;

async function loadAnalyticsSendTimes() {
  try {
    const data = await fetchJson(`/api/analytics/send-times?range=${stRange}&platform=${stPlatform}`);
    stLastData = data;
    $('#st-sub').textContent = `Every number here comes from ${data.totalSends} sends in this period. Hours are in your own time zone. A reply counts when the lead answers any message of the sequence.`;

    if (data.bestWindow) {
      const endHour = (data.bestWindow.startHour + 3) % 24;
      $('#st-best-window').textContent = `${String(data.bestWindow.startHour).padStart(2, '0')}:00 – ${String(endHour).padStart(2, '0')}:00`;
      $('#st-best-window-sub').textContent = `${pctText(data.bestWindow.replyRate)} reply rate, ${data.avgReplyRate != null ? Math.round((data.bestWindow.replyRate / data.avgReplyRate) * 10) / 10 : '–'}× your ${pctText(data.avgReplyRate)} average`;
    } else {
      $('#st-best-window').textContent = '–';
      $('#st-best-window-sub').textContent = '';
    }
    if (data.busiestWindow) {
      const endHour = (data.busiestWindow.startHour + 3) % 24;
      $('#st-busiest-window').textContent = `${String(data.busiestWindow.startHour).padStart(2, '0')}:00 – ${String(endHour).padStart(2, '0')}:00`;
      $('#st-busiest-window-sub').textContent = `${pctText(data.busiestWindow.replyRate)} reply rate on ${pctText(rateOfClient(data.busiestWindow.sends, data.totalSends))} of your sends`;
    }
    $('#st-pct-best-window').textContent = pctText(data.pctInBestWindow);

    renderHourChart(data.hourBuckets, data.avgReplyRate);
    renderHeatmap(data.heatmap);
    renderHistoryChart(data.sendingHistory);
    renderDailyReplyChart(data.dailyReplyRate);
    renderBucketCards(data.bucketStats, data.avgReplyRate);
    renderWeekdayChart(data.replyRateByWeekday, data.bestWeekday, 'st-weekday-chart');
    renderRecommendations('st-recommendations', data.recommendations);
  } catch (e) {
    console.error('Failed to load send times', e);
  }
}

function rateOfClient(num, denom) { return denom > 0 ? Math.round((num / denom) * 1000) / 10 : null; }

// Shared two-line rule-based list (bold title + lighter detail) — each
// string is "{title} — {detail}", the same em-dash separator every
// rule-based string this tab generates already uses. `bulletFn` draws
// either a numbered circle (Send times' "What to change") or a small dot
// (Account health's "What the data says").
function renderRuleBasedList(targetId, items, bulletFn) {
  const el = $('#' + targetId);
  if (!items || items.length === 0) {
    el.innerHTML = '<p class="muted">Not enough data yet to call anything out.</p>';
    return;
  }
  el.innerHTML = items.map((r, i) => {
    const sep = r.indexOf(' — ');
    const title = sep === -1 ? r : r.slice(0, sep);
    const detail = sep === -1 ? '' : r.slice(sep + 3);
    return `
      <div class="st-rec-row">
        ${bulletFn(i)}
        <div class="st-rec-body">
          <span class="st-rec-title">${escapeHtml(title)}</span>
          ${detail ? `<span class="st-rec-detail">${escapeHtml(detail)}</span>` : ''}
        </div>
      </div>`;
  }).join('');
}

function renderRecommendations(targetId, recommendations) {
  renderRuleBasedList(targetId, recommendations, i => `<span class="st-rec-badge">${i + 1}</span>`);
}

function renderHourChart(hourBuckets, avgReplyRate) {
  const el = $('#st-hour-chart');
  const volumeEl = $('#st-hour-volume-row');
  const legendEl = $('#st-hour-legend');
  const lineEl = $('#st-avg-line');
  if (!hourBuckets) { el.innerHTML = ''; volumeEl.innerHTML = ''; legendEl.innerHTML = ''; return; }

  legendEl.innerHTML = `
    <span class="chart-legend-item"><span class="chart-legend-dot" style="background:var(--accent)"></span>Top 3 hours</span>
    <span class="chart-legend-item"><span class="chart-legend-dot" style="background:#a0522d"></span>Weakest 3 hours</span>
    <span class="chart-legend-item"><span class="chart-legend-dot ring" style="color:var(--muted)"></span>Other hours</span>
    <span class="chart-legend-item"><span class="chart-legend-dot ring" style="color:var(--card-bg-alt)"></span>Under 10 sends</span>
    <span class="chart-legend-item"><span class="chart-legend-dash" style="color:var(--text)"></span>Average ${pctText(avgReplyRate)}</span>
  `;

  const max = Math.max(1, ...hourBuckets.map(h => h.replyRate || 0));
  const sorted = hourBuckets.filter(h => h.sends >= 10).slice().sort((a, b) => (b.replyRate ?? -1) - (a.replyRate ?? -1));
  const top3 = new Set(sorted.slice(0, 3).map(h => h.hour));
  const weak3 = new Set(sorted.slice(-3).map(h => h.hour));
  const BAR_MAX = 110;
  el.innerHTML = hourBuckets.map(h => {
    const height = Math.max(3, ((h.replyRate || 0) / max) * BAR_MAX);
    const cls = top3.has(h.hour) ? ' best' : weak3.has(h.hour) ? ' weak' : h.sends < 10 ? ' thin' : '';
    return `
      <div class="st-hour-col" title="${h.hour}:00 — ${h.sends} sent, ${pctText(h.replyRate)} reply rate">
        <span class="st-hour-val">${h.sends > 0 ? pctText(h.replyRate) : ''}</span>
        <div class="st-hour-bar${cls}" style="height:${height}px"></div>
        ${h.hour % 2 === 0 ? `<span class="st-hour-label">${String(h.hour).padStart(2, '0')}</span>` : '<span class="st-hour-label"></span>'}
      </div>`;
  }).join('');

  if (avgReplyRate !== null && avgReplyRate !== undefined) {
    lineEl.style.bottom = `${16 + Math.min(BAR_MAX, (avgReplyRate / max) * BAR_MAX)}px`;
    lineEl.classList.remove('hidden');
  } else {
    lineEl.classList.add('hidden');
  }

  const maxSends = Math.max(1, ...hourBuckets.map(h => h.sends));
  volumeEl.innerHTML = hourBuckets.map(h => {
    const height = Math.max(2, (h.sends / maxSends) * 40);
    return `<div class="st-hour-vol-col" title="${h.hour}:00 — ${h.sends} sent"><div class="st-hour-vol-bar" style="height:${height}px"></div></div>`;
  }).join('');
}

function heatColor(replyRate, maxRate) {
  if (replyRate === null || replyRate === undefined || maxRate <= 0) return 'var(--card-bg-alt)';
  const t = Math.max(0, Math.min(1, replyRate / maxRate));
  return `rgba(124, 58, 237, ${0.08 + t * 0.82})`;
}

function renderHeatmap(heatmap) {
  const el = $('#st-heatmap');
  if (!heatmap) { el.innerHTML = ''; return; }
  const allRates = heatmap.flat().filter(c => c.sends >= 4 && c.replyRate !== null).map(c => c.replyRate);
  const maxRate = Math.max(1, ...allRates);
  $('#st-heatmap-max').textContent = pctText(Math.round(maxRate * 10) / 10);
  const hourHeaders = Array.from({ length: 24 }, (_, h) => h % 3 === 0 ? `<span>${String(h).padStart(2, '0')}</span>` : '<span></span>').join('');
  el.innerHTML = `
    <div class="st-heatmap-grid">
      <div class="st-heatmap-row st-heatmap-header"><span></span>${hourHeaders}</div>
      ${heatmap.map(row => `
        <div class="st-heatmap-row">
          <span class="st-heatmap-day">${escapeHtml(row[0].weekday)}</span>
          ${row.map(c => {
            const thin = c.sends < 4;
            const color = thin ? 'var(--card-bg-alt)' : heatColor(c.replyRate, maxRate);
            return `<span class="st-heatmap-cell" style="background:${color}" title="${row[0].weekday} ${String(c.hour).padStart(2, '0')}:00 — ${c.sends} sent, ${pctText(c.replyRate)} reply rate"></span>`;
          }).join('')}
        </div>`).join('')}
    </div>`;
}

function renderHistoryChart(history) {
  const svg = $('#st-history-chart');
  svg.innerHTML = '';
  if (!history || history.length === 0) return;
  const W = 800, H = 260, PAD = 30;
  const totals = history.map(d => d.morning + d.afternoon + d.evening + d.night);
  const max = Math.max(1, ...totals);
  const barW = (W - PAD * 2) / history.length;
  const colors = { morning: '#a8c7fa', afternoon: '#2f6fed', evening: 'var(--accent)', night: '#4a4a4a' };
  history.forEach((d, i) => {
    const x = PAD + i * barW;
    let y = H - PAD;
    ['night', 'evening', 'afternoon', 'morning'].forEach(key => {
      const v = d[key];
      if (v === 0) return;
      const h = (v / max) * (H - PAD * 2);
      y -= h;
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.setAttribute('x', x + barW * 0.15);
      rect.setAttribute('y', y);
      rect.setAttribute('width', barW * 0.7);
      rect.setAttribute('height', h);
      rect.setAttribute('fill', colors[key]);
      svg.appendChild(rect);
    });
    if (i % 5 === 0) {
      const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      text.setAttribute('x', x + barW / 2);
      text.setAttribute('y', H - PAD + 14);
      text.setAttribute('text-anchor', 'middle');
      text.setAttribute('font-size', '9');
      text.setAttribute('fill', 'var(--muted)');
      text.textContent = d.date.slice(5);
      svg.appendChild(text);
    }
  });
}

function renderDailyReplyChart(series) {
  const svg = $('#st-daily-reply-chart');
  svg.innerHTML = '';
  $('#st-daily-reply-tooltip').classList.add('hidden');
  if (!series || series.length === 0) return;
  const W = 800, H = 260, PAD_LEFT = 38, PAD_RIGHT = 10, PAD_TOP = 14, PAD_BOTTOM = 26;
  const values = series.flatMap(s => [s.replyRate, s.rollingAvg]).filter(v => v !== null && v !== undefined);
  const max = niceAxisMax(Math.max(5, ...values));
  const stepX = series.length > 1 ? (W - PAD_LEFT - PAD_RIGHT) / (series.length - 1) : 0;
  drawPctYAxis(svg, max, W, H, PAD_LEFT, PAD_RIGHT, PAD_TOP, PAD_BOTTOM);
  function pathFor(key) {
    let d = '';
    series.forEach((s, i) => {
      const v = s[key];
      if (v === null || v === undefined) return;
      const x = PAD_LEFT + i * stepX, y = H - PAD_BOTTOM - (v / max) * (H - PAD_TOP - PAD_BOTTOM);
      d += (d ? ' L ' : 'M ') + x + ' ' + y;
    });
    return d;
  }
  const replyPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  replyPath.setAttribute('d', pathFor('replyRate'));
  replyPath.setAttribute('fill', 'none');
  replyPath.setAttribute('stroke', 'var(--accent)');
  replyPath.setAttribute('stroke-width', '2');
  svg.appendChild(replyPath);
  const avgPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  avgPath.setAttribute('d', pathFor('rollingAvg'));
  avgPath.setAttribute('fill', 'none');
  avgPath.setAttribute('stroke', 'var(--text)');
  avgPath.setAttribute('stroke-width', '1.5');
  avgPath.setAttribute('stroke-dasharray', '4 3');
  svg.appendChild(avgPath);
  attachLineChartHover(svg, $('#st-daily-reply-tooltip'), series, stepX, PAD_LEFT, H, s =>
    `Reply ${pctText(s.replyRate)} · 7-day avg ${pctText(s.rollingAvg)}<span class="tooltip-sub">${escapeHtml(s.date.slice(5))}</span>`
  );
  series.forEach((s, i) => {
    if (i % 5 !== 0) return;
    const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    text.setAttribute('x', PAD_LEFT + i * stepX);
    text.setAttribute('y', H - PAD_BOTTOM + 16);
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('font-size', '9');
    text.setAttribute('fill', 'var(--muted)');
    text.textContent = s.date.slice(5);
    svg.appendChild(text);
  });
}

const TIME_BUCKET_COLORS = { morning: '#a8c7fa', afternoon: '#2f6fed', evening: 'var(--accent)', night: '#4a4a4a' };

function renderBucketCards(buckets, avgReplyRate) {
  const el = $('#st-bucket-cards');
  if (!buckets) { el.innerHTML = ''; return; }
  el.innerHTML = buckets.map(b => {
    const vsAvg = (b.replyRate !== null && avgReplyRate) ? Math.round(((b.replyRate - avgReplyRate) / avgReplyRate) * 100) : null;
    const vsText = vsAvg === null ? '' : `${vsAvg > 0 ? '+' : ''}${vsAvg}% vs average`;
    const vsCls = vsAvg === null ? '' : vsAvg > 0 ? 'positive' : vsAvg < 0 ? 'negative' : '';
    return `
    <div class="card an-tile">
      <span class="muted"><span class="chart-legend-dot" style="background:${TIME_BUCKET_COLORS[b.bucket] || 'var(--muted)'}"></span> ${escapeHtml(b.label)} <span style="font-weight:400;">${escapeHtml(b.range)}</span></span>
      <span class="an-tile-value">${b.sends > 0 ? pctText(b.replyRate) : '–'}</span>
      <span class="an-tile-delta ${vsCls}">${b.sends === 0 ? 'Too few sends' : vsText}</span>
      <span class="muted" style="font-size:0.78rem;">${b.sends === 0 ? '' : `${pctText(b.pctOfSends)} of sends · ${b.sends} sent · ${pctText(b.positiveReplyRate)} positive`}</span>
    </div>`;
  }).join('');
}

let auRange = 'month';
let auPlatform = 'all';

$('#au-range-tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('.range-tab');
  if (!tab) return;
  $all('#au-range-tabs .range-tab').forEach(t => t.classList.remove('active'));
  tab.classList.add('active');
  auRange = tab.dataset.range;
  loadAnalyticsAudience();
});
$('#au-platform-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  $all('#au-platform-tabs .range-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  auPlatform = btn.dataset.platform;
  loadAnalyticsAudience();
});

// Shared renderer for every "label — bar — value" card on this tab (which
// message, follower count, recency posted, reply latency, sentiment) — they
// all share the same shape, just different fields for the bar's width.
function renderBarList(targetId, items, opts) {
  const el = $('#' + targetId);
  if (!items || items.length === 0) { el.innerHTML = '<p class="muted">Not enough data yet.</p>'; return; }
  const maxVal = Math.max(1, ...items.map(opts.value));
  el.innerHTML = items.map(item => {
    const v = opts.value(item);
    const pct = Math.max(0, Math.min(100, (v / maxVal) * 100));
    return `
      <div class="au-bar-row">
        <div class="au-bar-label">
          <span>${escapeHtml(item.label)}</span>
          <span class="muted">${escapeHtml(opts.sub(item))}</span>
        </div>
        <div class="au-bar-track"><div class="au-bar-fill" style="width:${pct}%"></div></div>
        <span class="au-bar-value">${opts.valueText(item)}</span>
      </div>`;
  }).join('');
}

async function loadAnalyticsAudience() {
  try {
    const data = await fetchJson(`/api/analytics/audience?range=${auRange}&platform=${auPlatform}`);
    $('#au-sub').textContent = `Which messages, follow-ups and lead types actually produce replies in this period. ${data.followupsSent} follow-ups sent in this period.`;
    $('#au-tile-sends').textContent = data.totalSends;
    $('#au-tile-replies').textContent = data.totalReplies;
    $('#au-tile-followup-pct').textContent = pctText(data.repliesFromFollowupsPct);
    $('#au-tile-24h').textContent = pctText(data.repliesWithin24hPct);

    renderBarList('au-which-message', data.whichMessage, {
      value: m => m.replyRate || 0,
      valueText: m => pctText(m.replyRate),
      sub: m => `${m.sends} sent · ${m.replies} replies`
    });
    renderBarList('au-by-followers', data.byFollowerCount, {
      value: b => b.replyRate || 0,
      valueText: b => b.sends > 0 ? pctText(b.replyRate) : '–',
      sub: b => `${b.sends} sent`
    });
    renderBarList('au-by-recency', data.byRecencyPosted, {
      value: b => b.replyRate || 0,
      valueText: b => b.sends > 0 ? pctText(b.replyRate) : '–',
      sub: b => `${b.sends} sent`
    });
    renderBarList('au-by-latency', data.howFastRepliesArrive, {
      value: b => b.pctOfReplies || 0,
      valueText: b => b.pctOfReplies != null ? b.pctOfReplies + '%' : '–',
      sub: b => `${b.replies} replies`
    });
    renderBarList('au-sentiment', data.whatRepliesSay, {
      value: s => s.pctOfReplies || 0,
      valueText: s => s.pctOfReplies != null ? s.pctOfReplies + '%' : '–',
      sub: s => `${s.replies} replies`
    });
    renderBarList('au-response-speed', data.responseSpeedVsOutcome, {
      value: b => b.progressedPct || 0,
      valueText: b => b.replies > 0 ? pctText(b.progressedPct) : '–',
      sub: b => b.replies > 0 ? `${b.replies} replies · ${b.phase3} → Phase 3 · ${b.inConversation} → In conversation · ${b.callBooked} → Call booked` : 'No data yet'
    });
  } catch (e) {
    console.error('Failed to load audience analytics', e);
  }
}

async function loadAnalyticsOpeners() {
  try {
    const data = await fetchJson('/api/analytics/openers');
    const openers = (data.openers || []).slice().sort((a, b) => (b.prr ?? -1) - (a.prr ?? -1));
    $('#analytics-openers-empty').classList.toggle('hidden', openers.length > 0);
    $('#analytics-openers-list').innerHTML = openers.map(o => {
      const label = ANALYTICS_OPENER_LABELS[o.position] || `Variant ${o.position + 1}`;
      const letter = label.replace('Variant ', '');
      return `
      <div class="an-opener-row">
        <span class="an-opener-avatar">${escapeHtml(letter)}</span>
        <div class="an-opener-main">
          <span class="an-opener-meta">${escapeHtml(o.sequenceName)} · variant ${escapeHtml(letter)}</span>
          <span class="an-opener-line">"${escapeHtml(o.text || '(empty)')}"</span>
          <div class="an-opener-bar-track"><div class="an-opener-bar-fill" style="width:${Math.min(100, o.replyRate || 0)}%"></div></div>
        </div>
        <div class="an-opener-stats">
          <div class="an-opener-stat"><span>Sends</span><span>${o.sends}</span></div>
          <div class="an-opener-stat"><span>Reply</span><span>${o.replyRate != null ? o.replyRate + '%' : '–'}</span></div>
          <div class="an-opener-stat"><span>Positive</span><span>${o.prr != null ? o.prr + '%' : '–'}</span></div>
          <div class="an-opener-stat"><span>Appts</span><span>${o.asr != null ? o.asr + '%' : '–'}</span></div>
        </div>
      </div>`;
    }).join('');
  } catch (e) {
    alert(`Could not load opener performance: ${e.message}`);
  }
}

const AH_STATUS_LABELS = { healthy: 'Healthy', watch: 'Watch', warming_up: 'Warming up' };
const AH_STATUS_CLASS = { healthy: 'positive', watch: 'negative', warming_up: '' };

function sparklinePath(series, w, h) {
  const vals = series.map(s => s.replyRate);
  const known = vals.filter(v => v !== null && v !== undefined);
  if (known.length < 2) return '';
  const max = Math.max(1, ...known);
  const stepX = w / (series.length - 1);
  let d = '';
  series.forEach((s, i) => {
    if (s.replyRate === null || s.replyRate === undefined) return;
    const x = i * stepX, y = h - (s.replyRate / max) * h;
    d += (d ? ' L ' : 'M ') + x + ' ' + y;
  });
  return d;
}

async function loadAnalyticsAccounts() {
  try {
    const data = await fetchJson('/api/analytics/accounts');
    const leaderboard = (data.leaderboard || []).slice().sort((a, b) => (b.prr ?? -1) - (a.prr ?? -1));
    const notEnoughData = data.notEnoughData || [];
    const totalAccounts = leaderboard.length + notEnoughData.length;

    $('#analytics-accounts-empty').classList.toggle('hidden', totalAccounts > 0 && leaderboard.length > 0);
    $('#analytics-accounts-need-more').classList.toggle('hidden', leaderboard.length !== 1);

    $('#analytics-accounts-list').innerHTML = leaderboard.map(a => {
      const delta = a.vsOthersAvgPrr;
      const vsText = delta == null ? '' : `${delta > 0 ? '+' : ''}${delta} pts vs other accounts`;
      const vsColor = delta == null ? 'var(--muted)' : delta > 0 ? 'var(--green-dark)' : delta < 0 ? 'var(--red-dark)' : 'var(--muted)';
      const platformLabel = a.platform === 'threads' ? 'Threads' : (!a.platform || a.platform === 'instagram') ? 'Instagram' : a.platform;
      const sparkD = a.sparkline ? sparklinePath(a.sparkline, 90, 28) : '';
      return `
      <div class="an-account-row ah-clickable" data-id="${a.id}">
        ${accountPhotoHtml(a)}
        <div class="an-account-identity">
          <span class="an-account-handle">${escapeHtml(platformLabel)} · @${escapeHtml(a.username)}</span>
          <span class="an-account-vs" style="color:${vsColor}">${escapeHtml(vsText)}</span>
        </div>
        <span class="an-tile-delta ${AH_STATUS_CLASS[a.healthStatus] || ''}">${AH_STATUS_LABELS[a.healthStatus] || ''}</span>
        <span style="font-weight:500;">${a.trustScore ?? '–'}<span class="muted" style="font-size:0.75rem;"> trust</span></span>
        <svg width="90" height="28" class="ah-sparkline">${sparkD ? `<path d="${sparkD}" fill="none" stroke="var(--accent)" stroke-width="2"/>` : ''}</svg>
        <div class="an-account-stats">
          <div class="an-account-stat"><span>Sends</span><span>${a.sends}</span></div>
          <div class="an-account-stat"><span>Reply rate</span><span>${a.replyRate != null ? a.replyRate + '%' : '–'}</span></div>
          <div class="an-account-stat"><span>Positive</span><span>${a.positiveReplies}</span></div>
          <div class="an-account-stat"><span>PRR</span><span>${a.prr != null ? a.prr + '%' : '–'}</span></div>
          <div class="an-account-stat"><span>ASR</span><span>${a.asr != null ? a.asr + '%' : '–'}</span></div>
        </div>
      </div>`;
    }).join('');

    if (!ahSelectedAccountId && leaderboard.length > 0) {
      ahSelectedAccountId = leaderboard[0].id;
      $(`#analytics-accounts-list .ah-clickable[data-id="${ahSelectedAccountId}"]`)?.classList.add('selected');
      loadAccountHealthDetail();
    }
  } catch (e) {
    alert(`Could not load account performance: ${e.message}`);
  }
}

$('#analytics-accounts-list').addEventListener('click', (e) => {
  const row = e.target.closest('.ah-clickable');
  if (!row) return;
  $all('#analytics-accounts-list .an-account-row').forEach(r => r.classList.remove('selected'));
  row.classList.add('selected');
  ahSelectedAccountId = row.dataset.id;
  loadAccountHealthDetail();
});

let ahSelectedAccountId = null;
let ahWeeks = 8;

$('#ah-weeks-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.range-tab');
  if (!btn) return;
  $all('#ah-weeks-tabs .range-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  ahWeeks = Number(btn.dataset.weeks);
  loadAccountHealthDetail();
});

async function loadAccountHealthDetail() {
  if (!ahSelectedAccountId) return;
  try {
    const data = await fetchJson(`/api/analytics/accounts/${ahSelectedAccountId}?weeks=${ahWeeks}`);
    $('#ah-detail').classList.remove('hidden');
    $all('.ah-weeks-label').forEach(el => { el.textContent = ahWeeks; });
    $('#ah-username').textContent = `@${data.username}`;

    if (data.notEnoughData) {
      $('#ah-trust-score').textContent = '–';
      $('#ah-ring-fg').setAttribute('stroke-dasharray', '0 1000');
      $('#ah-status-badge').textContent = 'Warming up';
      $('#ah-status-badge').className = 'an-tile-delta';
      $('#ah-subline').textContent = 'Not enough sends yet to compute anything.';
      $('#ah-headline').textContent = '';
      ['ah-stat-sends', 'ah-stat-reply-rate', 'ah-stat-prr', 'ah-stat-appts'].forEach(id => { $('#' + id).textContent = '–'; });
      $('#ah-what-data-says').innerHTML = '';
      $('#ah-what-to-do').textContent = '';
      renderAhWeeklyReplyChart([], null);
      renderAhWeeklySendsChart([], null);
      $('#ah-score-breakdown').innerHTML = '';
      $('#ah-last14-body').innerHTML = '';
      renderAhEventLog(data.eventLog || []);
      renderAhBestHours([]);
      return;
    }

    const circumference = 2 * Math.PI * 34;
    const pct = (data.trustScore || 0) / 100;
    $('#ah-ring-fg').setAttribute('stroke-dasharray', `${circumference * pct} ${circumference}`);
    $('#ah-trust-score').textContent = data.trustScore ?? '–';
    $('#ah-status-badge').textContent = AH_STATUS_LABELS[data.status] || '';
    $('#ah-status-badge').className = 'an-tile-delta ' + (AH_STATUS_CLASS[data.status] || '');
    $('#ah-subline').textContent = `Day ${data.daysSinceFirstSend} of sending · reply numbers stop ${data.maturityDays} days ago, so recent sends have time to convert`;
    $('#ah-headline').textContent = data.status === 'watch' ? 'Trust is slipping' : data.status === 'warming_up' ? 'Still warming up' : 'Trust looks healthy';

    $('#ah-stat-sends').textContent = data.stats.sends;
    $('#ah-stat-reply-rate').textContent = pctText(data.stats.replyRate);
    const rrd = deltaText(data.stats.replyRateDelta);
    $('#ah-stat-reply-rate-delta').textContent = rrd.text.replace('vs previous period', `vs previous ${ahWeeks} wks`);
    $('#ah-stat-reply-rate-delta').className = 'an-tile-delta ' + rrd.cls;
    $('#ah-stat-prr').textContent = pctText(data.stats.prr);
    const prrd = deltaText(data.stats.prrDelta);
    $('#ah-stat-prr-delta').textContent = prrd.text.replace('vs previous period', `vs previous ${ahWeeks} wks`);
    $('#ah-stat-prr-delta').className = 'an-tile-delta ' + prrd.cls;
    $('#ah-stat-appts').textContent = data.stats.appointmentsSet;

    renderRuleBasedList('ah-what-data-says', data.whatDataSays, () => '<span class="st-rec-dot"></span>');
    $('#ah-what-to-do').textContent = (data.whatToDo || [])[0] || '';

    renderAhWeeklyReplyChart(data.weeklySeries, data.earlyBaselineRate);
    renderAhWeeklySendsChart(data.weeklySends, data.weeklyCap);

    $('#ah-score-breakdown').innerHTML = `
      <div class="ah-score-row"><span>Reply-rate trend <span class="muted">weight 70%</span></span><strong>${data.replyTrendScore}/100</strong></div>
      <div class="ah-score-bar-track"><div class="ah-score-bar-fill" style="width:${data.replyTrendScore}%"></div></div>
      <div class="ah-score-row"><span>Blocks &amp; challenges <span class="muted">weight 30%</span></span><strong>${data.blocksScore}/100</strong></div>
      <div class="ah-score-bar-track"><div class="ah-score-bar-fill" style="width:${data.blocksScore}%"></div></div>
    `;

    $('#ah-last14-body').innerHTML = data.last14.map(d => `
      <tr${d.sends === 0 ? ' class="muted"' : ''}>
        <td>${escapeHtml(d.date.slice(5))}</td>
        <td>${d.sends > 0 ? d.sends : '–'}</td>
        <td>${d.sends > 0 ? d.replies : '–'}</td>
        <td>${d.sends > 0 ? pctText(d.replyRate) : '–'}</td>
      </tr>`).join('');

    renderAhEventLog(data.eventLog || []);
    renderAhBestHours(data.hourBuckets || []);
  } catch (e) {
    alert(`Could not load this account's health: ${e.message}`);
  }
}

function renderAhBestHours(hourBuckets) {
  const el = $('#ah-best-hours-heatmap');
  const subEl = $('#ah-best-hours-sub');
  if (!hourBuckets || hourBuckets.length === 0) { el.innerHTML = ''; subEl.textContent = ''; return; }
  const maxRate = Math.max(1, ...hourBuckets.filter(h => h.sends >= 4 && h.replyRate !== null).map(h => h.replyRate));
  const hourHeaders = Array.from({ length: 24 }, (_, h) => h % 3 === 0 ? `<span>${String(h).padStart(2, '0')}</span>` : '<span></span>').join('');
  el.innerHTML = `
    <div class="st-heatmap-grid">
      <div class="st-heatmap-row">
        <span class="st-heatmap-day"></span>
        ${hourBuckets.map(h => {
          const thin = h.sends < 4;
          const color = thin ? 'var(--card-bg-alt)' : heatColor(h.replyRate, maxRate);
          return `<span class="st-heatmap-cell" style="background:${color}" title="${String(h.hour).padStart(2, '0')}:00 — ${h.sends} sent, ${pctText(h.replyRate)} reply rate"></span>`;
        }).join('')}
      </div>
      <div class="st-heatmap-row st-heatmap-header"><span></span>${hourHeaders}</div>
    </div>`;
  const top3 = hourBuckets.filter(h => h.sends >= 4).slice().sort((a, b) => (b.replyRate ?? -1) - (a.replyRate ?? -1)).slice(0, 3);
  subEl.textContent = top3.length > 0
    ? `Top hours: ${top3.map(h => `${String(h.hour).padStart(2, '0')}:00 (${pctText(h.replyRate)})`).join(' · ')}`
    : 'Not enough data yet.';
}

const AH_EVENT_LABELS = { action_block: 'Action block', login_challenge: 'Instagram login challenge', account_added: 'Account added' };

function renderAhEventLog(events) {
  $('#ah-event-log').innerHTML = events.length === 0
    ? '<p class="muted">Nothing logged yet.</p>'
    : events.map(e => `
      <div class="ah-event-row" data-id="${e.id}">
        <span class="muted">${escapeHtml(new Date(e.occurredAt).toLocaleDateString())}</span>
        <span>${escapeHtml(AH_EVENT_LABELS[e.eventType] || e.eventType)}${e.note ? ' — ' + escapeHtml(e.note) : ''}</span>
        ${e.eventType !== 'account_added' ? `<button type="button" class="ah-event-delete" data-id="${e.id}" title="Remove">×</button>` : ''}
      </div>`).join('');
}

$('#ah-event-log').addEventListener('click', async (e) => {
  const btn = e.target.closest('.ah-event-delete');
  if (!btn || !ahSelectedAccountId) return;
  try {
    await fetchJson(`/api/accounts/${ahSelectedAccountId}/health-events/${btn.dataset.id}`, { method: 'DELETE' });
    loadAccountHealthDetail();
  } catch (err) {
    alert(`Could not remove that entry: ${err.message}`);
  }
});

$('#ah-log-event-btn').addEventListener('click', () => {
  if (!ahSelectedAccountId) return;
  $('#ah-log-event-note').value = '';
  $('#ah-log-event-type').value = 'action_block';
  $('#ah-log-event-modal').classList.remove('hidden');
});
$('#ah-log-event-cancel-btn').addEventListener('click', () => $('#ah-log-event-modal').classList.add('hidden'));
$('#ah-log-event-confirm-btn').addEventListener('click', async () => {
  try {
    await fetchJson(`/api/accounts/${ahSelectedAccountId}/health-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventType: $('#ah-log-event-type').value, note: $('#ah-log-event-note').value })
    });
    $('#ah-log-event-modal').classList.add('hidden');
    loadAccountHealthDetail();
    loadAnalyticsAccounts();
  } catch (e) {
    alert(`Could not log that: ${e.message}`);
  }
});

function renderAhWeeklyReplyChart(series, baseline) {
  const svg = $('#ah-weekly-reply-chart');
  svg.innerHTML = '';
  $('#ah-weekly-reply-tooltip').classList.add('hidden');
  if (!series || series.length === 0) return;
  const W = 800, H = 260, PAD_LEFT = 38, PAD_RIGHT = 10, PAD_TOP = 14, PAD_BOTTOM = 26;
  const values = series.flatMap(s => [s.replyRate, s.positiveReplyRate]).filter(v => v !== null && v !== undefined);
  const max = niceAxisMax(Math.max(5, baseline || 0, ...values));
  const stepX = series.length > 1 ? (W - PAD_LEFT - PAD_RIGHT) / (series.length - 1) : 0;
  drawPctYAxis(svg, max, W, H, PAD_LEFT, PAD_RIGHT, PAD_TOP, PAD_BOTTOM);

  function pathFor(key, color) {
    let d = '';
    series.forEach((s, i) => {
      const v = s[key];
      if (v === null || v === undefined) return;
      const x = PAD_LEFT + i * stepX, y = H - PAD_BOTTOM - (v / max) * (H - PAD_TOP - PAD_BOTTOM);
      d += (d ? ' L ' : 'M ') + x + ' ' + y;
    });
    if (!d) return;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', color);
    path.setAttribute('stroke-width', '2.5');
    svg.appendChild(path);
  }
  pathFor('replyRate', 'var(--accent)');
  pathFor('positiveReplyRate', '#2f6fed');

  if (baseline !== null && baseline !== undefined) {
    const y = H - PAD_BOTTOM - (baseline / max) * (H - PAD_TOP - PAD_BOTTOM);
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line.setAttribute('x1', PAD_LEFT); line.setAttribute('x2', W - PAD_RIGHT);
    line.setAttribute('y1', y); line.setAttribute('y2', y);
    line.setAttribute('stroke', 'var(--muted)');
    line.setAttribute('stroke-width', '1.5');
    line.setAttribute('stroke-dasharray', '5 4');
    svg.appendChild(line);
  }

  attachLineChartHover(svg, $('#ah-weekly-reply-tooltip'), series, stepX, PAD_LEFT, H, s =>
    `Reply ${pctText(s.replyRate)} · Positive ${pctText(s.positiveReplyRate)}<span class="tooltip-sub">${escapeHtml(s.weekStart.slice(5))}</span>`
  );

  series.forEach((s, i) => {
    const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    text.setAttribute('x', PAD_LEFT + i * stepX);
    text.setAttribute('y', H - PAD_BOTTOM + 16);
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('font-size', '9');
    text.setAttribute('fill', 'var(--muted)');
    text.textContent = s.weekStart.slice(5);
    svg.appendChild(text);
  });
}

function renderAhWeeklySendsChart(series, cap) {
  const el = $('#ah-weekly-sends-chart');
  const lineEl = $('#ah-weekly-sends-cap-line');
  if (!series || series.length === 0) { el.innerHTML = ''; lineEl.classList.add('hidden'); return; }
  const BAR_MAX = 100;
  const max = Math.max(1, cap || 0, ...series.map(s => s.sends));
  el.innerHTML = series.map(s => {
    const h = Math.max(2, (s.sends / max) * BAR_MAX);
    return `
      <div class="st-hour-col" title="${escapeHtml(s.weekStart)} — ${s.sends} sent">
        <span class="st-hour-val">${s.sends}</span>
        <div class="st-hour-bar" style="height:${h}px;width:60%;"></div>
        <span class="st-hour-label">${escapeHtml(s.weekStart.slice(5))}</span>
      </div>`;
  }).join('');
  if (cap) {
    lineEl.style.bottom = `${16 + Math.min(BAR_MAX, (cap / max) * BAR_MAX)}px`;
    lineEl.classList.remove('hidden');
  } else {
    lineEl.classList.add('hidden');
  }
}

// ---------- Analytics CSV export ----------
// Exports everything the Analytics page tracks in one file — the current
// Overview range/platform's summary + trend, plus Opener A/B test and
// Account performance (both already all-time/cumulative, independent of
// the range/platform tabs) — fetched fresh here rather than read from
// whichever tab's cached render state happens to exist, since a client
// export shouldn't silently omit a tab the user never happened to open.
function csvCell(value) {
  const str = String(value ?? '');
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}
function csvRow(cells) {
  return cells.map(csvCell).join(',') + '\r\n';
}
function downloadTextFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function exportAnalyticsCsv() {
  const btn = $('#analytics-export-csv-btn');
  const originalText = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Exporting…';
  try {
    const [overview, openersData, accountsData] = await Promise.all([
      fetchJson(`/api/analytics?range=${currentRange}&platform=${analyticsPlatformFilter}`),
      fetchJson('/api/analytics/openers'),
      fetchJson('/api/analytics/accounts')
    ]);

    const rangeLabel = $('#range-tabs .range-tab.active')?.textContent.trim() || currentRange;
    const platformLabel = $('#analytics-platform-tabs .range-tab.active')?.textContent.trim() || 'All';
    const f = overview.funnel || {};

    // A leading UTF-8 BOM so Excel (which otherwise guesses Windows-1252)
    // opens this correctly rather than mangling any non-ASCII opener text.
    let csv = '﻿';
    csv += csvRow(['Analytics export']);
    csv += csvRow(['Generated', new Date().toLocaleString()]);
    csv += csvRow(['Range', rangeLabel]);
    csv += csvRow(['Platform', platformLabel]);
    csv += '\r\n';

    csv += csvRow(['Overview']);
    csv += csvRow(['Metric', 'Value']);
    csv += csvRow(['Total sends', overview.total]);
    csv += csvRow(['Change vs previous period', overview.pctChange != null ? `${overview.pctChange}%` : '—']);
    csv += csvRow(['Follow-ups sent', f.followups]);
    csv += csvRow(['Replies', f.replies]);
    csv += csvRow(['Reply rate', pctText(f.replyRate)]);
    csv += csvRow(['Positive replies', f.positiveReplies]);
    csv += csvRow(['Positive reply rate', pctText(f.prr)]);
    csv += csvRow(['Appointments set', f.appointmentsSet]);
    csv += csvRow(['Appointment set rate', pctText(f.asr)]);
    csv += csvRow(['Connections sent', f.connectionsSent]);
    csv += csvRow(['Connections accepted', f.connectionsAccepted]);
    csv += csvRow(['Connection accept rate', pctText(f.car)]);
    csv += '\r\n';

    csv += csvRow(['Sends trend']);
    csv += csvRow(['Period', 'Sends']);
    (overview.series || []).forEach(s => { csv += csvRow([s.label, s.count]); });
    csv += '\r\n';

    csv += csvRow(['Opener A/B test performance (all-time)']);
    csv += csvRow(['Sequence', 'Variant', 'Opener text', 'Sends', 'Replies', 'Reply rate', 'Positive replies', 'Positive reply rate', 'Appointments set', 'Appointment set rate']);
    (openersData.openers || []).forEach(o => {
      const label = ANALYTICS_OPENER_LABELS[o.position] || `Variant ${o.position + 1}`;
      csv += csvRow([
        o.sequenceName, label, o.text || '', o.sends, o.replies, pctText(o.replyRate),
        o.positiveReplies, pctText(o.prr), o.appointmentsSet, pctText(o.asr)
      ]);
    });
    csv += '\r\n';

    csv += csvRow(['Account performance (all-time)']);
    csv += csvRow(['Platform', 'Username', 'Sends', 'Replies', 'Reply rate', 'Positive replies', 'Positive reply rate', 'Appointments set', 'Appointment set rate']);
    (accountsData.leaderboard || []).forEach(a => {
      const accountPlatformLabel = a.platform === 'threads' ? 'Threads' : (!a.platform || a.platform === 'instagram') ? 'Instagram' : a.platform;
      csv += csvRow([
        accountPlatformLabel, `@${a.username}`, a.sends, a.replies, pctText(a.replyRate),
        a.positiveReplies, pctText(a.prr), a.appointmentsSet, pctText(a.asr)
      ]);
    });

    downloadTextFile(`analytics-export-${new Date().toISOString().slice(0, 10)}.csv`, csv, 'text/csv;charset=utf-8;');
  } catch (e) {
    alert(`Could not export analytics: ${e.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = originalText;
  }
}

$('#analytics-export-csv-btn').addEventListener('click', exportAnalyticsCsv);

async function loadAnalytics(range) {
  try {
    const data = await fetchJson(`/api/analytics?range=${range}&platform=${analyticsPlatformFilter}`);
    $('#an-total').textContent = data.total;
    $('#an-change-label').textContent = RANGE_LABELS[range] || '';
    if (data.pctChange === null) {
      $('#an-change').textContent = '—';
    } else {
      const sign = data.pctChange > 0 ? '+' : '';
      $('#an-change').textContent = `${sign}${data.pctChange}%`;
      $('#an-change').className = 'stat-value ' + (data.pctChange > 0 ? 'positive' : data.pctChange < 0 ? 'negative' : '');
    }
    renderChart(data.series);
    renderFunnel(data.funnel);
    renderOverviewTiles(data);
    renderReplyRateChart(data.replyRateSeries);
    renderWeekdayChart(data.replyRateByWeekday, data.bestWeekday);
  } catch (e) {
    console.error('Failed to load analytics', e);
  }
}

function deltaText(pts) {
  if (pts === null || pts === undefined) return { text: '', cls: '' };
  const sign = pts > 0 ? '+' : '';
  return { text: `${sign}${pts} pt vs previous period`, cls: pts > 0 ? 'positive' : pts < 0 ? 'negative' : '' };
}

function renderOverviewTiles(data) {
  const f = data.funnel || {};
  $('#an-tile-reply-rate').textContent = pctText(f.replyRate);
  const rr = deltaText(data.deltas?.replyRate);
  $('#an-tile-reply-rate-delta').textContent = rr.text;
  $('#an-tile-reply-rate-delta').className = 'an-tile-delta ' + rr.cls;

  $('#an-tile-prr').textContent = pctText(f.prr);
  const prr = deltaText(data.deltas?.prr);
  $('#an-tile-prr-delta').textContent = prr.text;
  $('#an-tile-prr-delta').className = 'an-tile-delta ' + prr.cls;

  $('#an-tile-appts').textContent = f.appointmentsSet ?? '–';
  const asr = deltaText(data.deltas?.asr);
  $('#an-tile-appts-delta').textContent = asr.text;
  $('#an-tile-appts-delta').className = 'an-tile-delta ' + asr.cls;

  $('#an-tile-avg-sends').textContent = data.avgSendsPerDay ?? '–';

  if (data.bestHour) {
    $('#an-tile-best-hour').textContent = `${String(data.bestHour.hour).padStart(2, '0')}:00`;
    $('#an-tile-best-hour-sub').textContent = pctText(data.bestHour.replyRate) + ' reply rate';
  } else {
    $('#an-tile-best-hour').textContent = '–';
    $('#an-tile-best-hour-sub').textContent = '';
  }
  if (data.bestWeekday) {
    $('#an-tile-best-weekday').textContent = WEEKDAY_FULL[data.bestWeekday.weekday] || data.bestWeekday.weekday;
    $('#an-tile-best-weekday-sub').textContent = pctText(data.bestWeekday.replyRate) + ' reply rate';
  } else {
    $('#an-tile-best-weekday').textContent = '–';
    $('#an-tile-best-weekday-sub').textContent = '';
  }

  $('#an-tile-avg-days-to-reply').textContent = data.avgDaysToRespond != null ? `${data.avgDaysToRespond}d` : '–';

  if (data.repliesFromOpenerPct != null) {
    $('#an-tile-reply-split').textContent = pctText(data.repliesFromOpenerPct);
    $('#an-tile-reply-split-sub').textContent = `${pctText(data.repliesFromFollowupPct)} from a follow-up`;
  } else {
    $('#an-tile-reply-split').textContent = '–';
    $('#an-tile-reply-split-sub').textContent = '';
  }
}

const WEEKDAY_FULL = { Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday', Thu: 'Thursday', Fri: 'Friday', Sat: 'Saturday', Sun: 'Sunday' };

// ---------- Shared line-chart chrome (y-axis, hover columns) ----------
// Every line chart in the mockup has a quarter-step percent axis (0/25/50/
// 75/100% of a "nice" max, not the raw data max) and a full hover-column
// tooltip — used by Overview's reply-rate-over-time, Send times' daily
// reply rate, and Account health's weekly reply rate charts.
function niceAxisMax(dataMax) {
  return Math.max(25, Math.ceil(dataMax / 5) * 5);
}

function drawPctYAxis(svg, max, W, H, padLeft, padRight, padTop, padBottom) {
  for (let i = 0; i <= 4; i++) {
    const frac = i / 4;
    const y = H - padBottom - frac * (H - padTop - padBottom);
    const val = Math.round(max * frac * 10) / 10;
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line.setAttribute('x1', padLeft); line.setAttribute('x2', W - padRight);
    line.setAttribute('y1', y); line.setAttribute('y2', y);
    line.setAttribute('stroke', 'var(--card-bg-alt)');
    line.setAttribute('stroke-width', '1');
    svg.appendChild(line);
    const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    text.setAttribute('x', padLeft - 8);
    text.setAttribute('y', y + 3);
    text.setAttribute('text-anchor', 'end');
    text.setAttribute('font-size', '9');
    text.setAttribute('fill', 'var(--muted)');
    text.textContent = val + '%';
    svg.appendChild(text);
  }
}

// One invisible hit-column per data point, spanning the chart's full
// height — hovering anywhere in that point's slice shows its tooltip,
// positioned in CSS pixels (the SVG itself is scaled by the browser via
// viewBox, so a raw SVG-unit coordinate would land in the wrong place).
function attachLineChartHover(svg, tooltipEl, series, stepX, padLeft, H, formatTooltip) {
  const viewBoxW = Number(svg.getAttribute('viewBox').split(' ')[2]);
  series.forEach((s, i) => {
    const x = padLeft + i * stepX;
    const hit = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    hit.setAttribute('x', Math.max(0, x - stepX / 2));
    hit.setAttribute('y', 0);
    hit.setAttribute('width', Math.max(stepX, 4));
    hit.setAttribute('height', H);
    hit.setAttribute('fill', 'transparent');
    hit.addEventListener('mouseenter', () => {
      const scale = svg.getBoundingClientRect().width / viewBoxW;
      tooltipEl.innerHTML = formatTooltip(s);
      tooltipEl.style.left = `${x * scale}px`;
      tooltipEl.style.top = '0px';
      tooltipEl.classList.remove('hidden');
    });
    hit.addEventListener('mouseleave', () => tooltipEl.classList.add('hidden'));
    svg.appendChild(hit);
  });
}

function renderReplyRateChart(series) {
  const svg = $('#an-reply-rate-chart');
  svg.innerHTML = '';
  $('#an-reply-rate-tooltip').classList.add('hidden');
  if (!series || series.length === 0) return;

  const W = 800, H = 280, PAD_LEFT = 38, PAD_RIGHT = 10, PAD_TOP = 14, PAD_BOTTOM = 26;
  const values = series.flatMap(s => [s.replyRate, s.positiveReplyRate]).filter(v => v !== null && v !== undefined);
  const max = niceAxisMax(Math.max(5, ...values));
  const stepX = series.length > 1 ? (W - PAD_LEFT - PAD_RIGHT) / (series.length - 1) : 0;

  drawPctYAxis(svg, max, W, H, PAD_LEFT, PAD_RIGHT, PAD_TOP, PAD_BOTTOM);

  function pathFor(key) {
    let d = '';
    series.forEach((s, i) => {
      const v = s[key];
      if (v === null || v === undefined) return;
      const x = PAD_LEFT + i * stepX;
      const y = H - PAD_BOTTOM - (v / max) * (H - PAD_TOP - PAD_BOTTOM);
      d += (d ? ' L ' : 'M ') + x + ' ' + y;
    });
    return d;
  }

  [['replyRate', 'var(--accent)'], ['positiveReplyRate', '#2f6fed']].forEach(([key, color]) => {
    const d = pathFor(key);
    if (!d) return;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', color);
    path.setAttribute('stroke-width', '2.5');
    svg.appendChild(path);
  });

  attachLineChartHover(svg, $('#an-reply-rate-tooltip'), series, stepX, PAD_LEFT, H, s =>
    `Reply ${pctText(s.replyRate)} · Positive ${pctText(s.positiveReplyRate)}<span class="tooltip-sub">${escapeHtml(s.label)}</span>`
  );

  series.forEach((s, i) => {
    if (series.length > 15 && i % Math.ceil(series.length / 15) !== 0) return;
    const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    text.setAttribute('x', PAD_LEFT + i * stepX);
    text.setAttribute('y', H - PAD_BOTTOM + 16);
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('font-size', '9');
    text.setAttribute('fill', 'var(--muted)');
    text.textContent = s.label;
    svg.appendChild(text);
  });
}

function renderWeekdayChart(days, best, targetId = 'an-weekday-chart') {
  const el = $('#' + targetId);
  if (!days || days.length === 0) { el.innerHTML = ''; return; }
  const max = Math.max(5, ...days.map(d => d.replyRate || 0));
  el.innerHTML = days.map(d => {
    const isBest = best && d.weekday === best.weekday;
    const h = Math.max(4, ((d.replyRate || 0) / max) * 120);
    return `
      <div class="an-weekday-bar-col">
        <span class="an-weekday-bar-pct">${pctText(d.replyRate)}</span>
        <div class="an-weekday-bar${isBest ? ' best' : ''}" style="height:${h}px"></div>
        <span class="an-weekday-bar-label">${escapeHtml(d.weekday)}</span>
        <span class="an-weekday-bar-sub">${d.sends} sent</span>
      </div>`;
  }).join('');
}

function pctText(v) { return v === null || v === undefined ? '—' : `${v}%`; }

// Funnel bar widths are each step's count as a % of total sends (the
// funnel's own baseline) — so the four bars visually show the real
// drop-off shape, not just four independent numbers side by side.
function funnelBarWidth(count, total) {
  return total > 0 ? `${Math.max(2, Math.min(100, (count / total) * 100))}%` : '0%';
}

function renderFunnel(funnel) {
  if (!funnel) return;
  const total = funnel.totalSends;
  $('#fn-sends').textContent = funnel.totalSends;
  $('#fn-sends-bar').style.width = funnelBarWidth(total, total);
  $('#fn-replies').textContent = funnel.replies;
  $('#fn-replies-bar').style.width = funnelBarWidth(funnel.replies, total);
  $('#fn-rr').textContent = pctText(funnel.replyRate);
  $('#fn-positive').textContent = funnel.positiveReplies;
  $('#fn-positive-bar').style.width = funnelBarWidth(funnel.positiveReplies, total);
  $('#fn-prr').textContent = pctText(funnel.prr);
  $('#fn-appts').textContent = funnel.appointmentsSet;
  $('#fn-appts-bar').style.width = funnelBarWidth(funnel.appointmentsSet, total);
  $('#fn-asr').textContent = pctText(funnel.asr);
  $('#fn-followups').textContent = funnel.followups;
  $('#fn-conn-sent').textContent = funnel.connectionsSent;
  $('#fn-conn-accepted').textContent = funnel.connectionsAccepted;
  $('#fn-car').textContent = pctText(funnel.car);
}

function showChartTooltip(barEl, s) {
  const tooltip = $('#an-tooltip');
  // Positioned against the tooltip's own offset parent (.an-hero-chart),
  // not the outer .chart-card — CSS resolves its `position: absolute`
  // against its nearest positioned ancestor, which is the narrower chart
  // wrapper, not the whole card (that also contains the stat block to its
  // left). Using .chart-card's box here was offsetting the tooltip right
  // by that stat block's width + padding, pushing it off toward the edge
  // of the screen instead of sitting over the bar.
  const containerBox = tooltip.parentElement.getBoundingClientRect();
  const barBox = barEl.getBoundingClientRect();
  tooltip.innerHTML = `${s.count} reach-out${s.count === 1 ? '' : 's'}<span class="tooltip-sub">${escapeHtml(s.label)}</span>`;
  tooltip.style.left = `${barBox.left + barBox.width / 2 - containerBox.left}px`;
  tooltip.style.top = `${barBox.top - containerBox.top}px`;
  tooltip.classList.remove('hidden');
}

function hideChartTooltip() {
  $('#an-tooltip').classList.add('hidden');
}

function renderChart(series) {
  const svg = $('#an-chart');
  svg.innerHTML = '';
  hideChartTooltip();
  if (!series || series.length === 0) return;

  const W = 800, H = 300, PAD = 30;
  const max = Math.max(1, ...series.map(s => s.count));
  const barW = (W - PAD * 2) / series.length;

  series.forEach((s, i) => {
    const barH = (s.count / max) * (H - PAD * 2);
    const x = PAD + i * barW;
    const y = H - PAD - barH;

    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('x', x + barW * 0.15);
    rect.setAttribute('y', y);
    rect.setAttribute('width', barW * 0.7);
    rect.setAttribute('height', Math.max(barH, s.count > 0 ? 2 : 0));
    rect.setAttribute('rx', 3);
    rect.setAttribute('fill', 'var(--accent)');
    svg.appendChild(rect);

    if (series.length <= 20 || i % Math.ceil(series.length / 15) === 0) {
      const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      text.setAttribute('x', x + barW / 2);
      text.setAttribute('y', H - PAD + 14);
      text.setAttribute('text-anchor', 'middle');
      text.setAttribute('font-size', '9');
      text.setAttribute('fill', 'var(--muted)');
      text.textContent = s.label;
      svg.appendChild(text);
    }

    // An invisible full-height, full-lane hit area — hovering a short (or
    // zero-count) bar would otherwise be nearly impossible to target.
    const hit = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    hit.setAttribute('x', x);
    hit.setAttribute('y', 0);
    hit.setAttribute('width', barW);
    hit.setAttribute('height', H - PAD);
    hit.setAttribute('fill', 'transparent');
    hit.classList.add('chart-hit-area');
    hit.addEventListener('mouseenter', () => {
      rect.setAttribute('fill', 'var(--purple-light)');
      showChartTooltip(rect, s);
    });
    hit.addEventListener('mouseleave', () => {
      rect.setAttribute('fill', 'var(--accent)');
      hideChartTooltip();
    });
    svg.appendChild(hit);
  });

  const baseline = document.createElementNS('http://www.w3.org/2000/svg', 'line');
  baseline.setAttribute('x1', PAD);
  baseline.setAttribute('y1', H - PAD);
  baseline.setAttribute('x2', W - PAD);
  baseline.setAttribute('y2', H - PAD);
  baseline.setAttribute('stroke', 'var(--border)');
  svg.appendChild(baseline);
}

// ---------- INIT ----------
async function loadViewsThreshold() {
  try {
    const data = await fetchJson('/api/settings/app');
    // `|| 1000` would silently overwrite a deliberately-set threshold of 0
    // back to 1000 on every reload — only fall back when the setting is
    // genuinely missing.
    const raw = data.settings && data.settings.views_threshold;
    state.viewsThreshold = raw !== undefined && raw !== null && raw !== '' ? Number(raw) : 1000;
    // Same response also carries the LinkedIn connection-delay setting —
    // stashed here too (not just views_threshold) so the engagement
    // session screen's step copy can cite the real delay without a
    // second fetch.
    const liDelayRaw = data.settings && data.settings.linkedin_connection_delay_days;
    state.liConnectionDelayDays = liDelayRaw !== undefined && liDelayRaw !== null && liDelayRaw !== '' ? Number(liDelayRaw) : 2;
  } catch (e) {
    console.error('Could not load views threshold setting', e);
  }
}

(async function init() {
  // Resolved first — every localStorage key below (the in-progress session,
  // the wording-rotation memory) and every API call this function makes is
  // scoped to whichever profile this resolves.
  await loadWorkspaces();
  renderSidebarProfileSwitcher();
  applyPlatformVisibility();

  // loadIgAccounts() here too (not just when a session actually starts) so
  // a page reload landing mid-pacing-break (see the restoration block below)
  // has the active account's pacing blocks ready for activePauseBlock().
  // Instagram no longer uses loadTemplatesFromServer()'s category system —
  // only LinkedIn's own fixed template still comes from it.
  await Promise.all([loadTemplatesFromServer('linkedin'), loadViewsThreshold(), loadIgAccounts(), loadLeadStages()]);
  const saved = loadSession();
  if (saved && Array.isArray(saved.profiles) && saved.profiles.length > 0 && saved.index < saved.profiles.length) {
    state.profiles = saved.profiles;
    state.index = saved.index;
    state.results = saved.results || [];
    state.sessionKind = saved.sessionKind || 'ig_message';
    state.sessionMode = saved.sessionMode || 'fixed';
    state.sessionTarget = saved.sessionTarget ?? null;
    state.sentCount = saved.sentCount || 0;
    state.outOfLeads = saved.outOfLeads || false;
    state.combi = saved.combi || null;
    state.isDailyGoal = saved.isDailyGoal || false;
    state.igAccountId = saved.igAccountId || null;
    state.igAccountUsername = saved.igAccountUsername || null;
    state.igAccountTodaySentCount = saved.igAccountTodaySentCount || 0;
    state.igCooldownUntil = saved.igCooldownUntil || null;
    state.igCooldownAccountId = saved.igCooldownAccountId || null;
    state.pacingBlockIndex = saved.pacingBlockIndex || 0;
    state.sendsInCurrentBlock = saved.sendsInCurrentBlock || 0;
    state.currentBlockThreshold = saved.currentBlockThreshold ?? null;
    state.pacingBreakUntil = saved.pacingBreakUntil || null;
    state.activePauseBlockIndex = saved.activePauseBlockIndex ?? null;
    state.hadPacingBreakThisSession = saved.hadPacingBreakThisSession || false;
    state.pacingBreakIsFinal = saved.pacingBreakIsFinal || false;
    if (state.igCooldownUntil) {
      // A reload landed mid-cooldown, before "Go back to home" was ever
      // clicked (that's the only thing that actually persists it server-side)
      // — restore straight into the cooldown card rather than the dashboard.
      $('#ig-limit-title').textContent = 'Switching accounts';
      $('#ig-limit-summary').textContent = `Ready to continue with @${state.igAccountUsername}.`;
      $('#ig-limit-picker-card').classList.add('hidden');
      $('#ig-limit-cooldown-card').classList.remove('hidden');
      $('#ig-limit-continue-li-btn').classList.toggle('hidden', !state.combi);
      showView('ig-account-limit');
      startIgLimitCountdown();
    } else if (state.pacingBreakUntil) {
      // Same idea — a reload mid-break shouldn't skip the rest of it.
      showView('send-pacing-break');
      startPacingBreakCountdown();
    } else if (SIMPLE_SESSION_KINDS.includes(state.sessionKind)) {
      showView('simple-session');
      renderSimpleSessionProfile();
    } else {
      showView('dashboard');
      renderProfile();
    }
  } else {
    const ws = activeWorkspace();
    showView(ws && ws.isClientAccount ? 'cp-home' : 'home');
  }
})();
