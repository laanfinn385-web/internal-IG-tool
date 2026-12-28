const express = require('express');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// The client-portal is a separate deployment calling these routes
// cross-origin, with no cookies/session involved — the secret token in
// the URL is the actual access control (see the client-portal routes
// below), so opening CORS here doesn't weaken that. Scoped to this one
// path prefix rather than the whole app, which stays same-origin-only.
app.use('/api/client-portal', (req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const { neon } = require('@neondatabase/serverless');
const sql = neon(process.env.DATABASE_URL);
const { put: putBlob } = require('@vercel/blob');
const { normalizeCountry, CANONICAL_COUNTRIES } = require('./lib/countries');

// ---------- WORKSPACES (profiles) ----------
// No login/auth exists in this app (single-user personal tool) — a
// "workspace" is just a data-scoping boundary, identified per-request via
// the X-Workspace-Id header the client sends on every call (set in
// fetchJson, public/app.js). Falls back to the seeded default workspace
// ('A&P Media', backfilled with every pre-existing row when workspaces were
// introduced) so a stray unscoped request never 500s or silently touches
// every workspace's data at once.
let defaultWorkspaceIdCache = null;
async function getDefaultWorkspaceId() {
  if (defaultWorkspaceIdCache) return defaultWorkspaceIdCache;
  const [row] = await sql`SELECT id FROM workspaces WHERE archived_at IS NULL ORDER BY created_at ASC LIMIT 1`;
  defaultWorkspaceIdCache = row ? row.id : null;
  return defaultWorkspaceIdCache;
}
async function getWorkspaceId(req) {
  const header = req.headers['x-workspace-id'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  return getDefaultWorkspaceId();
}

function mapWorkspaceRow(r) {
  return {
    id: r.id,
    name: r.name,
    pictureUrl: r.picture_url,
    instagramEnabled: r.instagram_enabled,
    linkedinEnabled: r.linkedin_enabled,
    createdAt: r.created_at,
    // Client-portal fields — only meaningful when isClientAccount is true,
    // but always included so the frontend can tell at a glance.
    isClientAccount: r.is_client_account,
    clientFirstName: r.client_first_name,
    clientLastName: r.client_last_name,
    clientSince: r.client_since,
    clientLandingUrl: r.client_landing_url,
    clientRellaUrl: r.client_rella_url,
    clientDriveUrl: r.client_drive_url,
    clientTotalLeadsTarget: r.client_total_leads_target,
    clientStatusLine: r.client_status_line,
    clientHealth: r.client_health,
    clientPortalToken: r.client_portal_token,
    clientPortalLanguage: r.client_portal_language,
    clientScriptsEnabled: r.client_scripts_enabled
  };
}

// A brand-new profile starts with zero Timing/Messaging sequences — without
// seeding it with the same generic defaults every workspace originally had,
// POST /api/accounts (below) can never resolve a "Default — <tier>" timing
// sequence for a freshly-added account, leaving it with timing_sequence_id
// NULL: no ramp days to look up means curveLimitForDay always returns 0, so
// the account reads as perpetually stuck at day 0 of warmup — and Skip
// warmup "does nothing" for the same reason (it looks up the very same
// nonexistent ramp days to decide what limit to skip to). These curves are
// generic, vetted Instagram-warmup shapes (not tied to any one workspace's
// own messaging), safe to reuse as every new profile's starting point,
// exactly like "+ New sequence" already creates a blank starting point for
// a manually-created one.
const DEFAULT_TIMING_SEQUENCE_SEEDS = [
  {
    name: 'Default — New',
    rampDays: [
      { dayNumber: 1, dailyLimit: 0 }, { dayNumber: 14, dailyLimit: 5 }, { dayNumber: 16, dailyLimit: 10 },
      { dayNumber: 18, dailyLimit: 20 }, { dayNumber: 20, dailyLimit: 30 }
    ],
    pacingBlocks: [
      { blockType: 'send', minValue: 6, maxValue: 10, label: null, message: null },
      { blockType: 'pause', minValue: 8, maxValue: 12, label: 'Scroll session', message: "Go scroll your feed, check a few stories, like a couple posts — anything that isn't sending another DM." }
    ]
  },
  {
    name: 'Default — 1-6 months',
    rampDays: [
      { dayNumber: 1, dailyLimit: 0 }, { dayNumber: 8, dailyLimit: 10 }, { dayNumber: 9, dailyLimit: 20 },
      { dayNumber: 10, dailyLimit: 30 }, { dayNumber: 11, dailyLimit: 40 }, { dayNumber: 12, dailyLimit: 50 }, { dayNumber: 13, dailyLimit: 60 }
    ],
    pacingBlocks: [
      { blockType: 'send', minValue: 8, maxValue: 15, label: null, message: null },
      { blockType: 'pause', minValue: 8, maxValue: 12, label: 'Scroll session', message: "Go scroll your feed, check a few stories, like a couple posts — anything that isn't sending another DM." }
    ]
  },
  {
    name: 'Default — 6+ months',
    rampDays: [
      { dayNumber: 1, dailyLimit: 0 }, { dayNumber: 8, dailyLimit: 10 }, { dayNumber: 9, dailyLimit: 20 },
      { dayNumber: 10, dailyLimit: 30 }, { dayNumber: 11, dailyLimit: 40 }, { dayNumber: 12, dailyLimit: 50 },
      { dayNumber: 13, dailyLimit: 60 }, { dayNumber: 14, dailyLimit: 70 }, { dayNumber: 15, dailyLimit: 80 }
    ],
    pacingBlocks: [
      { blockType: 'send', minValue: 8, maxValue: 15, label: null, message: null },
      { blockType: 'pause', minValue: 8, maxValue: 12, label: 'Scroll session', message: "Go scroll your feed, check a few stories, like a couple posts — anything that isn't sending another DM." }
    ]
  }
];

async function seedDefaultSequencesForWorkspace(workspaceId) {
  for (const seed of DEFAULT_TIMING_SEQUENCE_SEEDS) {
    const seqId = crypto.randomUUID();
    await sql`INSERT INTO timing_sequences (id, workspace_id, name) VALUES (${seqId}, ${workspaceId}, ${seed.name})`;
    for (const d of seed.rampDays) {
      await sql`INSERT INTO timing_sequence_ramp_days (id, workspace_id, sequence_id, day_number, daily_limit) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${seqId}, ${d.dayNumber}, ${d.dailyLimit})`;
    }
    for (let i = 0; i < seed.pacingBlocks.length; i++) {
      const b = seed.pacingBlocks[i];
      await sql`
        INSERT INTO timing_sequence_pacing_blocks (id, workspace_id, sequence_id, position, block_type, min_value, max_value, label, message)
        VALUES (${crypto.randomUUID()}, ${workspaceId}, ${seqId}, ${i}, ${b.blockType}, ${b.minValue}, ${b.maxValue}, ${b.label}, ${b.message})
      `;
    }
  }
  // A blank starting point — same shape POST /api/message-sequences already
  // creates for a manually-added sequence — deliberately not copying any
  // workspace's real opener/follow-up wording into a new profile, since
  // that's business-specific copywriting, not generic boilerplate.
  const msgSeqId = crypto.randomUUID();
  await sql`INSERT INTO message_sequences (id, workspace_id, name) VALUES (${msgSeqId}, ${workspaceId}, 'Default')`;
  await sql`INSERT INTO message_sequence_openers (id, workspace_id, sequence_id, position, text) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${msgSeqId}, 0, '')`;
}

// Routes registered here (rather than grouped with the rest of the API
// further down) since they're the one thing that has to work before any
// other endpoint's workspace scoping means anything — switching profiles
// happens before the client sends its next X-Workspace-Id-tagged request.
app.get('/api/workspaces', asyncRoute(async (req, res) => {
  const rows = await sql`SELECT * FROM workspaces WHERE archived_at IS NULL ORDER BY created_at ASC`;
  res.json({ workspaces: rows.map(mapWorkspaceRow) });
}));

app.post('/api/workspaces', asyncRoute(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name is required.' });
  const id = crypto.randomUUID();
  const instagramEnabled = req.body.instagramEnabled !== false;
  const linkedinEnabled = req.body.linkedinEnabled !== false;
  if (!instagramEnabled && !linkedinEnabled) {
    return res.status(400).json({ error: 'At least one platform must be enabled.' });
  }
  // Client-account status is decided once, right here, and never editable
  // afterward (see PATCH below, which has no branch for it at all) — it's
  // what makes the client-portal admin screens show up for this workspace.
  // The portal token (the client's whole "login") only gets generated for
  // an actual client account, so a normal workspace never carries one.
  const isClientAccount = !!req.body.isClientAccount;
  const clientPortalToken = isClientAccount ? crypto.randomBytes(24).toString('base64url') : null;
  await sql`
    INSERT INTO workspaces (id, name, picture_url, instagram_enabled, linkedin_enabled, is_client_account, client_first_name, client_last_name, client_portal_token)
    VALUES (${id}, ${name}, ${req.body.pictureUrl || null}, ${instagramEnabled}, ${linkedinEnabled}, ${isClientAccount}, ${req.body.clientFirstName || null}, ${req.body.clientLastName || null}, ${clientPortalToken})
  `;
  await seedDefaultSequencesForWorkspace(id);
  res.json({ ok: true, id });
}));

app.patch('/api/workspaces/:id', asyncRoute(async (req, res) => {
  const sets = []; const params = []; let i = 1;
  if (req.body.name !== undefined) {
    const name = String(req.body.name).trim();
    if (!name) return res.status(400).json({ error: 'Name is required.' });
    sets.push(`name = $${i++}`); params.push(name);
  }
  if (req.body.pictureUrl !== undefined) { sets.push(`picture_url = $${i++}`); params.push(req.body.pictureUrl); }
  if (req.body.instagramEnabled !== undefined) { sets.push(`instagram_enabled = $${i++}`); params.push(!!req.body.instagramEnabled); }
  if (req.body.linkedinEnabled !== undefined) { sets.push(`linkedin_enabled = $${i++}`); params.push(!!req.body.linkedinEnabled); }
  if (sets.length === 0) return res.json({ ok: true });
  // Read-modify-check rather than a DB constraint — simplest way to block
  // "both platforms off" across a partial PATCH (e.g. only instagramEnabled
  // sent) without a cross-column CHECK constraint that'd need updating every
  // time these two columns' semantics changed.
  const [current] = await sql`SELECT instagram_enabled, linkedin_enabled FROM workspaces WHERE id = ${req.params.id} AND archived_at IS NULL`;
  if (!current) return res.status(404).json({ error: 'Profile not found.' });
  const nextIg = req.body.instagramEnabled !== undefined ? !!req.body.instagramEnabled : current.instagram_enabled;
  const nextLi = req.body.linkedinEnabled !== undefined ? !!req.body.linkedinEnabled : current.linkedin_enabled;
  if (!nextIg && !nextLi) return res.status(400).json({ error: 'At least one platform must be enabled.' });
  params.push(req.params.id);
  await sql.query(`UPDATE workspaces SET ${sets.join(', ')} WHERE id = $${i}`, params);
  defaultWorkspaceIdCache = null; // name/archival elsewhere could change which workspace this resolves to
  res.json({ ok: true });
}));

app.delete('/api/workspaces/:id', asyncRoute(async (req, res) => {
  const [{ count }] = await sql`SELECT count(*)::int AS count FROM workspaces WHERE archived_at IS NULL`;
  if (count <= 1) {
    return res.status(400).json({ error: "Can't archive the only remaining profile." });
  }
  await sql`UPDATE workspaces SET archived_at = now() WHERE id = ${req.params.id}`;
  defaultWorkspaceIdCache = null;
  res.json({ ok: true });
}));

// Same base64-JSON-to-Blob pattern as /api/accounts/upload-image — a profile
// picture is small enough that base64's ~33% overhead against the existing
// 15mb JSON limit doesn't matter.
app.post('/api/workspaces/upload-image', asyncRoute(async (req, res) => {
  const { imageBase64, contentType } = req.body;
  if (!imageBase64) return res.status(400).json({ error: 'imageBase64 is required.' });
  const buffer = Buffer.from(imageBase64, 'base64');
  const ext = (contentType && contentType.split('/')[1]) || 'jpg';
  const blob = await putBlob(`workspace-photos/${crypto.randomUUID()}.${ext}`, buffer, {
    access: 'public',
    contentType: contentType || 'image/jpeg'
  });
  res.json({ url: blob.url });
}));

// ---------- CLIENT PORTAL (admin side) ----------
// Everything below is scoped to a workspace that was created with
// isClientAccount = true (see POST /api/workspaces above) — the frontend
// decides whether to show this nav section at all based on that flag, but
// every route here still re-checks it server-side rather than trusting
// the caller, since these tables mean nothing for a normal workspace.
async function requireClientWorkspace(workspaceId) {
  const [row] = await sql`SELECT * FROM workspaces WHERE id = ${workspaceId} AND archived_at IS NULL`;
  if (!row || !row.is_client_account) return null;
  return row;
}

app.get('/api/client/profile', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const row = await requireClientWorkspace(workspaceId);
  if (!row) return res.status(404).json({ error: 'Not a client account.' });
  res.json({ profile: mapWorkspaceRow(row) });
}));

// Deliberately excludes isClientAccount/clientPortalToken — the flag is
// permanent (see POST /api/workspaces) and the token is only ever
// regenerated by a dedicated action (not implemented yet — not requested),
// never by this general-purpose profile PATCH.
app.patch('/api/client/profile', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const row = await requireClientWorkspace(workspaceId);
  if (!row) return res.status(404).json({ error: 'Not a client account.' });
  const sets = []; const params = []; let i = 1;
  const FIELDS = {
    clientFirstName: 'client_first_name', clientLastName: 'client_last_name',
    clientLandingUrl: 'client_landing_url', clientRellaUrl: 'client_rella_url', clientDriveUrl: 'client_drive_url',
    clientStatusLine: 'client_status_line', clientPortalLanguage: 'client_portal_language'
  };
  for (const [key, column] of Object.entries(FIELDS)) {
    if (req.body[key] !== undefined) { sets.push(`${column} = $${i++}`); params.push(req.body[key]); }
  }
  if (req.body.clientHealth !== undefined) { sets.push(`client_health = $${i++}`); params.push(Math.max(0, Math.min(2, parseInt(req.body.clientHealth, 10) || 0))); }
  if (req.body.clientScriptsEnabled !== undefined) { sets.push(`client_scripts_enabled = $${i++}`); params.push(!!req.body.clientScriptsEnabled); }
  if (req.body.clientTotalLeadsTarget !== undefined) { sets.push(`client_total_leads_target = $${i++}`); params.push(Math.max(0, parseInt(req.body.clientTotalLeadsTarget, 10) || 0)); }
  if (req.body.clientSince !== undefined) { sets.push(`client_since = $${i++}`); params.push(req.body.clientSince || null); }
  if (sets.length === 0) return res.json({ ok: true });
  params.push(workspaceId);
  await sql.query(`UPDATE workspaces SET ${sets.join(', ')} WHERE id = $${i}`, params);
  res.json({ ok: true });
}));

function mapMilestoneRow(r) {
  return { id: r.id, position: r.position, status: r.status, title: r.title, sub: r.sub, tag: r.tag };
}

app.get('/api/client/milestones', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  if (!await requireClientWorkspace(workspaceId)) return res.status(404).json({ error: 'Not a client account.' });
  const rows = await sql`SELECT * FROM client_milestones WHERE workspace_id = ${workspaceId} ORDER BY position ASC`;
  res.json({ milestones: rows.map(mapMilestoneRow) });
}));

app.post('/api/client/milestones', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  if (!await requireClientWorkspace(workspaceId)) return res.status(404).json({ error: 'Not a client account.' });
  const [{ max }] = await sql`SELECT COALESCE(max(position), -1) AS max FROM client_milestones WHERE workspace_id = ${workspaceId}`;
  const id = crypto.randomUUID();
  await sql`
    INSERT INTO client_milestones (id, workspace_id, position, status, title, sub, tag)
    VALUES (${id}, ${workspaceId}, ${max + 1}, ${req.body.status || 'next'}, ${req.body.title || ''}, ${req.body.sub || ''}, ${req.body.tag || ''})
  `;
  res.json({ ok: true, id });
}));

app.patch('/api/client/milestones/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  if (!await requireClientWorkspace(workspaceId)) return res.status(404).json({ error: 'Not a client account.' });
  const sets = []; const params = []; let i = 1;
  if (req.body.status !== undefined) { sets.push(`status = $${i++}`); params.push(req.body.status); }
  if (req.body.title !== undefined) { sets.push(`title = $${i++}`); params.push(req.body.title); }
  if (req.body.sub !== undefined) { sets.push(`sub = $${i++}`); params.push(req.body.sub); }
  if (req.body.tag !== undefined) { sets.push(`tag = $${i++}`); params.push(req.body.tag); }
  if (sets.length === 0) return res.json({ ok: true });
  params.push(req.params.id, workspaceId);
  await sql.query(`UPDATE client_milestones SET ${sets.join(', ')} WHERE id = $${i} AND workspace_id = $${i + 1}`, params);
  res.json({ ok: true });
}));

// Swaps this milestone's position with its immediate neighbour in the
// given direction — same "swap, don't renumber everything" approach as
// the rest of this app's reorderable lists (e.g. lead_stages has none,
// but timing_sequence ramp days and message_sequence_openers both do
// this exact swap).
app.post('/api/client/milestones/:id/move', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  if (!await requireClientWorkspace(workspaceId)) return res.status(404).json({ error: 'Not a client account.' });
  const dir = req.body.direction === 'down' ? 1 : -1;
  const rows = await sql`SELECT id, position FROM client_milestones WHERE workspace_id = ${workspaceId} ORDER BY position ASC`;
  const idx = rows.findIndex(r => r.id === req.params.id);
  const otherIdx = idx + dir;
  if (idx === -1 || otherIdx < 0 || otherIdx >= rows.length) return res.json({ ok: true });
  const a = rows[idx], b = rows[otherIdx];
  await sql`UPDATE client_milestones SET position = ${b.position} WHERE id = ${a.id}`;
  await sql`UPDATE client_milestones SET position = ${a.position} WHERE id = ${b.id}`;
  res.json({ ok: true });
}));

app.delete('/api/client/milestones/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  if (!await requireClientWorkspace(workspaceId)) return res.status(404).json({ error: 'Not a client account.' });
  await sql`DELETE FROM client_milestones WHERE id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  res.json({ ok: true });
}));

function mapFormatRow(r) {
  return {
    id: r.id, name: r.name, description: r.description, structure: r.structure,
    nameNl: r.name_nl, descriptionNl: r.description_nl, structureNl: r.structure_nl,
    position: r.position
  };
}

// Global, shared across every client workspace. Editable from Settings
// (client-account workspaces only) — see the three routes below. Every
// write requires a complete, same-length Dutch version alongside the
// English one, so a format can never be saved half-translated: the
// client portal has no other way to pick a language per format, and an
// admin editing just the English side (leaving stale or missing Dutch
// in place) would silently break the Dutch portal experience.
app.get('/api/client/formats', asyncRoute(async (req, res) => {
  const rows = await sql`SELECT * FROM script_formats ORDER BY position ASC`;
  res.json({ formats: rows.map(mapFormatRow) });
}));

function validateFormatFields(body) {
  const name = String(body.name || '').trim();
  const description = String(body.description || '').trim();
  const structure = Array.isArray(body.structure) ? body.structure.map(s => String(s).trim()).filter(Boolean) : [];
  const nameNl = String(body.nameNl || '').trim();
  const descriptionNl = String(body.descriptionNl || '').trim();
  const structureNl = Array.isArray(body.structureNl) ? body.structureNl.map(s => String(s).trim()).filter(Boolean) : [];
  if (!name || !description || structure.length === 0) {
    return { error: 'English name, description and at least one beat are required.' };
  }
  if (!nameNl || !descriptionNl || structureNl.length === 0) {
    return { error: 'A Dutch name, description and beats are required too — every format needs a complete translation.' };
  }
  if (structureNl.length !== structure.length) {
    return { error: `The Dutch version needs exactly one line per English beat (${structure.length} English, ${structureNl.length} Dutch).` };
  }
  return { name, description, structure, nameNl, descriptionNl, structureNl };
}

app.post('/api/client/formats', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  if (!await requireClientWorkspace(workspaceId)) return res.status(404).json({ error: 'Not a client account.' });
  const fields = validateFormatFields(req.body);
  if (fields.error) return res.status(400).json({ error: fields.error });
  const id = crypto.randomUUID();
  const [{ max }] = await sql`SELECT COALESCE(max(position), -1) AS max FROM script_formats`;
  await sql`
    INSERT INTO script_formats (id, name, description, structure, name_nl, description_nl, structure_nl, position)
    VALUES (${id}, ${fields.name}, ${fields.description}, ${JSON.stringify(fields.structure)}, ${fields.nameNl}, ${fields.descriptionNl}, ${JSON.stringify(fields.structureNl)}, ${max + 1})
  `;
  res.json({ ok: true, id });
}));

app.patch('/api/client/formats/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  if (!await requireClientWorkspace(workspaceId)) return res.status(404).json({ error: 'Not a client account.' });
  const [current] = await sql`SELECT * FROM script_formats WHERE id = ${req.params.id}`;
  if (!current) return res.status(404).json({ error: 'Format not found.' });
  // Any field left out of the request keeps its current value — this still
  // enforces the complete-Dutch-version rule below, since a format can
  // only reach this row already fully translated.
  const merged = {
    name: req.body.name !== undefined ? req.body.name : current.name,
    description: req.body.description !== undefined ? req.body.description : current.description,
    structure: req.body.structure !== undefined ? req.body.structure : current.structure,
    nameNl: req.body.nameNl !== undefined ? req.body.nameNl : current.name_nl,
    descriptionNl: req.body.descriptionNl !== undefined ? req.body.descriptionNl : current.description_nl,
    structureNl: req.body.structureNl !== undefined ? req.body.structureNl : current.structure_nl
  };
  const fields = validateFormatFields(merged);
  if (fields.error) return res.status(400).json({ error: fields.error });
  await sql`
    UPDATE script_formats SET
      name = ${fields.name}, description = ${fields.description}, structure = ${JSON.stringify(fields.structure)},
      name_nl = ${fields.nameNl}, description_nl = ${fields.descriptionNl}, structure_nl = ${JSON.stringify(fields.structureNl)}
    WHERE id = ${req.params.id}
  `;
  res.json({ ok: true });
}));

app.delete('/api/client/formats/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  if (!await requireClientWorkspace(workspaceId)) return res.status(404).json({ error: 'Not a client account.' });
  try {
    await sql`DELETE FROM script_formats WHERE id = ${req.params.id}`;
  } catch (e) {
    // client_scripts.format_id references this table with the default
    // RESTRICT behavior — a format still assigned to any queued/written
    // script can't be silently orphaned.
    if (e && e.code === '23503') return res.status(400).json({ error: 'This format is still used by one or more scripts and can’t be deleted.' });
    throw e;
  }
  res.json({ ok: true });
}));

const CLIENT_SCRIPT_STATUSES = ['queued', 'written', 'review', 'approved', 'filmed', 'posted'];
function mapScriptRow(r) {
  return {
    id: r.id, formatId: r.format_id, topic: r.topic, hook: r.hook, notes: r.notes, position: r.position, status: r.status,
    scriptText: r.script_text, finalText: r.final_text, wordCount: r.word_count, cutCount: r.cut_count,
    readAloudSeconds: r.read_aloud_seconds, writeSeconds: r.write_seconds,
    createdAt: r.created_at, scriptedAt: r.scripted_at, statusChangedAt: r.status_changed_at
  };
}

app.get('/api/client/scripts', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  if (!await requireClientWorkspace(workspaceId)) return res.status(404).json({ error: 'Not a client account.' });
  const rows = await sql`SELECT * FROM client_scripts WHERE workspace_id = ${workspaceId} ORDER BY position ASC`;
  res.json({ scripts: rows.map(mapScriptRow) });
}));

// Adds a topic to the queue — this is the admin side filling the client's
// to-do list; the client only ever sees `status = 'queued'` rows here and
// picks from them to start a writing session (see the client-portal's own
// token-scoped routes below).
app.post('/api/client/scripts', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  if (!await requireClientWorkspace(workspaceId)) return res.status(404).json({ error: 'Not a client account.' });
  const topic = String(req.body.topic || '').trim();
  if (!topic) return res.status(400).json({ error: 'Topic is required.' });
  const [{ max }] = await sql`SELECT COALESCE(max(position), -1) AS max FROM client_scripts WHERE workspace_id = ${workspaceId}`;
  const id = crypto.randomUUID();
  await sql`
    INSERT INTO client_scripts (id, workspace_id, format_id, topic, hook, notes, position, status)
    VALUES (${id}, ${workspaceId}, ${req.body.formatId || null}, ${topic}, ${req.body.hook || ''}, ${req.body.notes || ''}, ${max + 1}, 'queued')
  `;
  res.json({ ok: true, id });
}));

app.patch('/api/client/scripts/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  if (!await requireClientWorkspace(workspaceId)) return res.status(404).json({ error: 'Not a client account.' });
  const sets = []; const params = []; let i = 1;
  if (req.body.topic !== undefined) { sets.push(`topic = $${i++}`); params.push(String(req.body.topic).trim()); }
  if (req.body.hook !== undefined) { sets.push(`hook = $${i++}`); params.push(req.body.hook); }
  if (req.body.notes !== undefined) { sets.push(`notes = $${i++}`); params.push(req.body.notes); }
  if (req.body.formatId !== undefined) { sets.push(`format_id = $${i++}`); params.push(req.body.formatId); }
  if (req.body.status !== undefined) {
    if (!CLIENT_SCRIPT_STATUSES.includes(req.body.status)) return res.status(400).json({ error: 'Invalid status.' });
    sets.push(`status = $${i++}`); params.push(req.body.status);
    sets.push(`status_changed_at = $${i++}`); params.push(new Date());
  }
  if (sets.length === 0) return res.json({ ok: true });
  params.push(req.params.id, workspaceId);
  await sql.query(`UPDATE client_scripts SET ${sets.join(', ')} WHERE id = $${i} AND workspace_id = $${i + 1}`, params);
  res.json({ ok: true });
}));

app.post('/api/client/scripts/:id/move', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  if (!await requireClientWorkspace(workspaceId)) return res.status(404).json({ error: 'Not a client account.' });
  const dir = req.body.direction === 'down' ? 1 : -1;
  // Only reorder within the same status — reordering a mix of queued and
  // posted scripts together wouldn't mean anything.
  const [current] = await sql`SELECT status FROM client_scripts WHERE id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  if (!current) return res.json({ ok: true });
  const rows = await sql`SELECT id, position FROM client_scripts WHERE workspace_id = ${workspaceId} AND status = ${current.status} ORDER BY position ASC`;
  const idx = rows.findIndex(r => r.id === req.params.id);
  const otherIdx = idx + dir;
  if (idx === -1 || otherIdx < 0 || otherIdx >= rows.length) return res.json({ ok: true });
  const a = rows[idx], b = rows[otherIdx];
  await sql`UPDATE client_scripts SET position = ${b.position} WHERE id = ${a.id}`;
  await sql`UPDATE client_scripts SET position = ${a.position} WHERE id = ${b.id}`;
  res.json({ ok: true });
}));

app.delete('/api/client/scripts/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  if (!await requireClientWorkspace(workspaceId)) return res.status(404).json({ error: 'Not a client account.' });
  await sql`DELETE FROM client_scripts WHERE id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  res.json({ ok: true });
}));

app.get('/api/client/outreach-stats', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const workspace = await requireClientWorkspace(workspaceId);
  if (!workspace) return res.status(404).json({ error: 'Not a client account.' });
  res.json(await buildClientOutreachStats(workspace));
}));

// Shared by the admin-side GET above and the public token-scoped route
// below — real per-client reach/conversation/call funnel data, built on
// the exact same computeAnalytics() the main Analytics tab uses (see
// above), plus the people-reached list and total-leads pace projection,
// neither of which that tab needs.
async function buildClientOutreachStats(workspace) {
  const workspaceId = workspace.id;
  const period = 'all'; // the all-time funnel is what the pace projection and "reached" count are based on
  const [weekA, monthA, allA] = await Promise.all([
    computeAnalytics(workspaceId, 'week', 'all'),
    computeAnalytics(workspaceId, 'month', 'all'),
    computeAnalytics(workspaceId, period, 'all')
  ]);
  const total = workspace.client_total_leads_target || 0;
  const reached = allA.total;
  const left = Math.max(0, total - reached);
  const replyRate = allA.funnel.totalSends > 0 ? allA.funnel.replies / allA.funnel.totalSends : 0;
  const bookRate = allA.funnel.replies > 0 ? allA.funnel.appointmentsSet / allA.funnel.replies : 0;
  const perWeek = weekA.total;
  const leadRows = await sql`
    SELECT username, full_name, platform, stage, ever_positive_reply, ever_call_booked, stage_changed_at
    FROM leads WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL AND stage NOT IN ('new', 'qualified')
    ORDER BY stage_changed_at DESC NULLS LAST
    LIMIT 500
  `;
  const people = leadRows.map(r => ({
    handle: r.username ? `@${r.username}` : (r.full_name || 'Unknown'),
    platform: r.platform,
    status: r.ever_call_booked ? 'call' : (r.ever_positive_reply ? 'convo' : 'sent'),
    date: r.stage_changed_at
  }));
  return {
    periods: { week: weekA, month: monthA, all: allA },
    totalLeadsTarget: total, reached, left,
    perWeek, weeksRemaining: perWeek > 0 ? Math.ceil(left / perWeek) : null,
    expectedConversations: Math.round(left * replyRate),
    expectedCalls: Math.round(left * replyRate * bookRate),
    people
  };
}

// ---------- CLIENT PORTAL (public, token-scoped — no x-workspace-id) ----------
// The client-facing portal (a separate deployment) calls these directly,
// resolving the workspace from the token in the URL instead of a header —
// there's no login at all, the token *is* the credential (see the
// client-portal plan). A bad/missing token always gets the same generic
// 404, never a hint about whether it almost matched something real.
async function resolveClientPortalWorkspace(token) {
  if (!token || typeof token !== 'string') return null;
  const [row] = await sql`SELECT * FROM workspaces WHERE client_portal_token = ${token} AND is_client_account = true AND archived_at IS NULL`;
  return row || null;
}
const PORTAL_NOT_FOUND = { error: 'Not found.' };

app.get('/api/client-portal/:token/home', asyncRoute(async (req, res) => {
  const workspace = await resolveClientPortalWorkspace(req.params.token);
  if (!workspace) return res.status(404).json(PORTAL_NOT_FOUND);
  const milestoneRows = await sql`SELECT * FROM client_milestones WHERE workspace_id = ${workspace.id} ORDER BY position ASC`;
  res.json({ profile: mapWorkspaceRow(workspace), milestones: milestoneRows.map(mapMilestoneRow) });
}));

app.get('/api/client-portal/:token/scripts', asyncRoute(async (req, res) => {
  const workspace = await resolveClientPortalWorkspace(req.params.token);
  if (!workspace) return res.status(404).json(PORTAL_NOT_FOUND);
  const rows = await sql`SELECT * FROM client_scripts WHERE workspace_id = ${workspace.id} ORDER BY position ASC`;
  res.json({ scripts: rows.map(mapScriptRow) });
}));

app.get('/api/client-portal/:token/formats', asyncRoute(async (req, res) => {
  const workspace = await resolveClientPortalWorkspace(req.params.token);
  if (!workspace) return res.status(404).json(PORTAL_NOT_FOUND);
  const rows = await sql`SELECT * FROM script_formats ORDER BY position ASC`;
  res.json({ formats: rows.map(mapFormatRow) });
}));

// The wizard's final step — records what the client actually wrote and
// flips queued -> written. Admin moves it on through
// review/approved/filmed/posted afterward from the admin side.
app.post('/api/client-portal/:token/scripts/:id/finish', asyncRoute(async (req, res) => {
  const workspace = await resolveClientPortalWorkspace(req.params.token);
  if (!workspace) return res.status(404).json(PORTAL_NOT_FOUND);
  const [current] = await sql`SELECT id FROM client_scripts WHERE id = ${req.params.id} AND workspace_id = ${workspace.id} AND status = 'queued'`;
  if (!current) return res.status(404).json(PORTAL_NOT_FOUND);
  await sql`
    UPDATE client_scripts SET
      status = 'written', status_changed_at = now(), scripted_at = now(),
      script_text = ${req.body.scriptText || ''}, final_text = ${req.body.finalText || ''},
      word_count = ${req.body.wordCount || 0}, cut_count = ${req.body.cutCount || 0},
      read_aloud_seconds = ${req.body.readAloudSeconds || 0}, write_seconds = ${req.body.writeSeconds || 0}
    WHERE id = ${req.params.id} AND workspace_id = ${workspace.id}
  `;
  res.json({ ok: true });
}));

// Lets the client save their in-progress draft (topic selection, brain
// dump, in-flight script edits) without finishing — the wizard itself
// keeps this mostly client-side, but the script text is worth persisting
// so a closed tab doesn't lose real writing.
app.patch('/api/client-portal/:token/scripts/:id', asyncRoute(async (req, res) => {
  const workspace = await resolveClientPortalWorkspace(req.params.token);
  if (!workspace) return res.status(404).json(PORTAL_NOT_FOUND);
  const [current] = await sql`SELECT id FROM client_scripts WHERE id = ${req.params.id} AND workspace_id = ${workspace.id} AND status = 'queued'`;
  if (!current) return res.status(404).json(PORTAL_NOT_FOUND);
  if (req.body.scriptText === undefined) return res.json({ ok: true });
  await sql`UPDATE client_scripts SET script_text = ${req.body.scriptText} WHERE id = ${req.params.id} AND workspace_id = ${workspace.id}`;
  res.json({ ok: true });
}));

app.get('/api/client-portal/:token/outreach', asyncRoute(async (req, res) => {
  const workspace = await resolveClientPortalWorkspace(req.params.token);
  if (!workspace) return res.status(404).json(PORTAL_NOT_FOUND);
  res.json(await buildClientOutreachStats(workspace));
}));

// The video-render-service is a separate Vercel deployment (see
// video-render-service/README.md) — these point this app at it.
const RENDER_SERVICE_URL = process.env.RENDER_SERVICE_URL;
const RENDER_SERVICE_SECRET = process.env.RENDER_SERVICE_SECRET;
// Sibling endpoint on the same render-service deployment — reuses its
// existing BLOB_READ_WRITE_TOKEN rather than this app needing its own.
const RENDER_SERVICE_DELETE_URL = RENDER_SERVICE_URL ? RENDER_SERVICE_URL.replace(/\/api\/render$/, '/api/delete-video') : null;

// Rendered videos are only useful up to the moment a lead is decided (sent
// or disqualified) — after that they just sit in Vercel Blob's 5GB free
// Hobby tier forever unless cleaned up. Best-effort: a failed delete here
// leaves an orphaned blob (harmless beyond quota) rather than blocking the
// lead update that called it.
async function deleteVideoBlobs(urls) {
  const validUrls = (urls || []).filter(Boolean);
  if (validUrls.length === 0 || !RENDER_SERVICE_DELETE_URL || !RENDER_SERVICE_SECRET) return;
  try {
    const res = await fetch(RENDER_SERVICE_DELETE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-render-secret': RENDER_SERVICE_SECRET },
      body: JSON.stringify({ urls: validUrls })
    });
    // fetch() only rejects on network failure, not on HTTP error status —
    // an unchecked response here means a 401/500/etc. from the render
    // service fails completely silently (this orphans the blob, which is
    // harmless beyond quota, but should still be visible in logs).
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error(`Video blob delete failed (${res.status}): ${body}`);
    }
  } catch (e) {
    console.error('Could not delete video blob(s):', e);
  }
}

// Safety net: if any route handler ever forgets asyncRoute (see below) and
// throws inside an async function, Node treats that as an unhandled
// rejection and — since Node 15 — kills the whole process by default. This
// is exactly what happened before this fix: a single malformed `followers`
// value sent to /api/outreach crashed the entire server for every user,
// not just that one request.
process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection (recovered, not crashing):', err);
});

// Converts a raw value to a number Postgres can safely store in an
// INTEGER column — '', null, undefined, non-numeric strings, NaN, and
// values outside Postgres's 32-bit integer range all become NULL instead
// of throwing a raw DB error (or, worse, crashing the process).
function toNullableInt(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < -2147483648 || n > 2147483647) return null;
  return n;
}

// Same idea for NUMERIC columns (posts_per_week, last_post_weeks), which
// don't have the 32-bit range limit but still choke on non-numeric input.
function toNullableNumeric(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Only http(s) URLs (or empty) are allowed — a javascript: URL saved here
// would render as a normal-looking clickable link in the leads table and
// execute in the page when clicked.
function sanitizeUrl(v) {
  const url = String(v || '').trim();
  if (!url) return '';
  return /^https?:\/\//i.test(url) ? url : '';
}

// platform: 'instagram' | 'linkedin' | 'all' (default) — every platform-
// scoped query in this file uses this same three-value convention.
function platformClause(platform) {
  return platform === 'all' ? sql`` : sql`AND platform = ${platform}`;
}

// Threads leads/accounts reuse Instagram's entire pipeline (stages,
// sequences, follow-ups, notifications, daily-limit accounting) — only the
// label differs — so anywhere a query distinguishes Instagram-style leads
// from LinkedIn's separate flow, 'threads' is a peer of 'instagram', not a
// third independent category.
const IG_LIKE_PLATFORMS = ['instagram', 'threads'];
function normalizeLeadPlatform(raw) {
  return raw === 'linkedin' || raw === 'threads' ? raw : 'instagram';
}

async function loadData(workspaceId, platform = 'all') {
  const rows = await sql`SELECT * FROM outreaches WHERE workspace_id = ${workspaceId} ${platformClause(platform)}`;
  return {
    outreaches: rows.map(r => ({
      id: r.id,
      date: r.date,
      createdAt: r.created_at,
      username: r.username,
      profileUrl: r.profile_url,
      fullName: r.full_name,
      bio: r.bio,
      followers: r.followers,
      lastPostWeeks: r.last_post_weeks,
      postsPerWeek: r.posts_per_week,
      avgViews: r.avg_views,
      template: r.template,
      message: r.message,
      status: r.status,
      platform: r.platform
    }))
  };
}

// Date string (YYYY-MM-DD) anchored to Europe/Amsterdam, not the server
// process's own timezone. This runs on Vercel, whose serverless functions
// default to UTC — using d.getFullYear()/getMonth()/getDate() (server-local)
// would stamp a Tue 00:30 Amsterdam send as "Mon" for roughly the first two
// hours of every local calendar day. Intl reads the wall-clock date for the
// target zone regardless of what timezone the process itself runs in.
const DATE_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit' });
function todayStr(d = new Date()) {
  return DATE_FMT.format(d); // en-CA locale formats as YYYY-MM-DD
}

function daysAgoStr(n, from = new Date()) {
  const d = new Date(from);
  d.setDate(d.getDate() - n);
  return todayStr(d);
}

// Same "T00:00:00" local-as-Amsterdam-midnight construction computeGoalStreak
// uses for its own Sunday check below — outreach never happens on Sundays,
// so nothing new should be surfaced to act on that day either (follow-ups,
// connection requests) — it just all shows up Monday instead, nothing lost.
// Reminders and warmup tasks are deliberately exempt (see their call sites).
function isSundayAmsterdam(dateStr = todayStr()) {
  return new Date(dateStr + 'T00:00:00').getDay() === 0;
}

// A day "counts" toward the streak once BOTH platform daily-goal thresholds
// are met (0 = that platform isn't part of the goal, so it's always
// satisfied). If neither platform has a goal configured, there's nothing to
// have hit, so no day ever counts — see computeGoalStreak below.
//
// The threshold itself is looked up per-date from goalHistoryByDate (see
// GET /api/home, which records each day's actual resolved goal the first
// time it's computed that day and never touches a past day's row again) —
// falling back to today's current goal only for a date with no recorded
// history (old data from before this table existed). Using today's goal
// for every past day used to be the only option, which meant a goal that
// legitimately was met on some past day under *that* day's target could
// later show as a miss the moment the goal changed — a fixed goal edited
// upward, an account ramping up its capacity, or (while "sync to accounts"
// is on) pending follow-ups shifting the computed target from one day to
// the next. A day's goal is locked in once it's no longer today.
function metThreshold(countOnDate, goal) {
  return goal <= 0 || countOnDate >= goal;
}

// Whether a date's goal was genuinely hit — no streak-freeze awareness.
// Only used by resolveStreakFreezes (deciding whether a day *needs* a
// freeze in the first place) and by goalMetOnDate below (which layers the
// freeze on top of this for every other caller).
//
// A date with no recorded goalHistoryByDate row has no known target, so
// it was never "met" — this used to fall back to *today's* live goal,
// which happened to work as long as today's goal was a normal nonzero
// number, but silently turned every untracked historical day into a
// trivial pass the moment today's goal was ever 0 (e.g. a synced goal
// with no sending capacity left): metThreshold treats goal <= 0 as
// always hit, so the entire gap before daily_goal_history existed
// "passed" and inflated a real ~6-day streak into 61.
function rawGoalMetOnDate(date, igByDate, liByDate, goalHistoryByDate) {
  const hist = goalHistoryByDate[date];
  if (!hist) return false;
  return metThreshold(igByDate[date] || 0, hist.igGoal) && metThreshold(liByDate[date] || 0, hist.liGoal);
}

function isFrozenDate(date, goalHistoryByDate) {
  const hist = goalHistoryByDate[date];
  return !!(hist && hist.freezeStatus === 'used');
}

function isSundayDate(dateStr) {
  return new Date(`${dateStr}T00:00:00`).getDay() === 0;
}

// "Counts" toward streak continuity — genuinely met, OR covered by a
// streak freeze (see resolveStreakFreezes), OR a Sunday. No reach-outs go
// out on Sundays at all, so one is never a real miss — unconditionally
// "met" here rather than merely skipped during the streak walk (the old
// approach) means every caller that renders a day (the 7-day dot strip,
// the streak detail view, the longest-run scan) treats it the same way
// too, not just the live streak count — a past Sunday with a real
// (nonzero) locked-in goal and 0 sends no longer renders as a false
// "missed" dot.
function goalMetOnDate(date, igByDate, liByDate, goalHistoryByDate) {
  if (isSundayDate(date)) return true;
  return isFrozenDate(date, goalHistoryByDate) || rawGoalMetOnDate(date, igByDate, liByDate, goalHistoryByDate);
}

function anyGoalEverConfigured(goalHistoryByDate, fallbackIgGoal, fallbackLiGoal) {
  if (fallbackIgGoal > 0 || fallbackLiGoal > 0) return true;
  return Object.values(goalHistoryByDate).some(h => h.igGoal > 0 || h.liGoal > 0);
}

function precedingBusinessDateStr(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() - 1);
  while (d.getDay() === 0) d.setDate(d.getDate() - 1);
  return todayStr(d);
}

const STREAK_FREEZE_MAX = 2;

// Streak freezes: up to STREAK_FREEZE_MAX "skip a missed day without
// breaking the streak" tokens, shown as a blue dot instead of black.
// Resolved once per past day (never today, never re-litigated once set —
// see freeze_status on daily_goal_history), in chronological order, right
// here, immediately before the streak itself gets computed from the
// results:
//   - A day that genuinely met its goal needs nothing; every 7th
//     consecutive *genuinely met* day earns a freeze back (capped at the
//     max) — a day saved by a freeze does not itself count toward this,
//     only real hits do, matching "a perfect 7-day streak".
//   - A missed day only consumes a freeze if: there's an active streak
//     going into it (the preceding business day was itself met or frozen
//     — spending a freeze on a day that wouldn't have protected anything
//     is just wasting it), at least 3 sends were logged that day ("still
//     need to put something on the board"), and a freeze is actually
//     available. Otherwise it's a real miss and the streak breaks there.
// Processing strictly oldest-to-newest means each day's "active streak
// coming in" check only ever looks at already-resolved history, and a
// freeze earned back from a later perfect week can never reach backward
// to cover an earlier gap it wasn't actually available for yet.
async function resolveStreakFreezes(workspaceId, igByDate, liByDate, goalHistoryByDate) {
  const today = todayStr();
  const unresolvedDates = Object.keys(goalHistoryByDate)
    .filter(d => d < today && goalHistoryByDate[d].freezeStatus == null)
    .sort();

  const settingsRows = await sql`SELECT key, value FROM app_settings WHERE workspace_id = ${workspaceId} AND key IN ('streak_freeze_count', 'streak_freeze_perfect_counter')`;
  const settings = {};
  settingsRows.forEach(r => { settings[r.key] = r.value; });
  let freezeCount = settings.streak_freeze_count !== undefined ? Number(settings.streak_freeze_count) : STREAK_FREEZE_MAX;
  let perfectCounter = Number(settings.streak_freeze_perfect_counter) || 0;

  if (unresolvedDates.length > 0) {
    for (const date of unresolvedDates) {
      const isSunday = new Date(`${date}T00:00:00`).getDay() === 0;
      let freezeStatus;
      if (isSunday) {
        // Never counted toward (or against) the streak either way — see
        // goalMetOnDate's own callers — so a Sunday never needs or
        // consumes a freeze, and doesn't touch the perfect-run counter.
        freezeStatus = 'none';
      } else if (rawGoalMetOnDate(date, igByDate, liByDate, goalHistoryByDate)) {
        freezeStatus = 'none';
        perfectCounter++;
        if (perfectCounter % 7 === 0) freezeCount = Math.min(STREAK_FREEZE_MAX, freezeCount + 1);
      } else {
        const sentCount = (igByDate[date] || 0) + (liByDate[date] || 0);
        const prevDate = precedingBusinessDateStr(date);
        const prevHist = goalHistoryByDate[prevDate];
        const prevActive = !!prevHist && (prevHist.freezeStatus === 'used' || rawGoalMetOnDate(prevDate, igByDate, liByDate, goalHistoryByDate));
        if (prevActive && sentCount >= 3 && freezeCount > 0) {
          freezeStatus = 'used';
          freezeCount--;
        } else {
          freezeStatus = 'none';
        }
        perfectCounter = 0;
      }
      await sql`UPDATE daily_goal_history SET freeze_status = ${freezeStatus} WHERE workspace_id = ${workspaceId} AND date = ${date}`;
      goalHistoryByDate[date].freezeStatus = freezeStatus;
    }
    await sql`
      INSERT INTO app_settings (workspace_id, key, value) VALUES (${workspaceId}, 'streak_freeze_count', ${String(freezeCount)})
      ON CONFLICT (workspace_id, key) DO UPDATE SET value = ${String(freezeCount)}
    `;
    await sql`
      INSERT INTO app_settings (workspace_id, key, value) VALUES (${workspaceId}, 'streak_freeze_perfect_counter', ${String(perfectCounter)})
      ON CONFLICT (workspace_id, key) DO UPDATE SET value = ${String(perfectCounter)}
    `;
  }
  return freezeCount;
}

// Earliest date there's any real record of at all — igByDate/liByDate keys
// (an actual send/engagement happened) or goalHistoryByDate keys (a goal
// was locked in for that day). The two backward walks below (today
// outward into the past) have no other natural stopping point: a date
// with no history row falls back to *today's* current goal, and if that
// happens to be 0 (a perfectly legitimate state — e.g. every account maxed
// out today), every such date reads as trivially "met" forever, with
// nothing to ever break the loop. Without this floor that walk simply
// never stops until Date's own range is exhausted, hanging (and
// eventually throwing "Invalid time value" once a cursor.setDate() finally
// overflows) instead of returning a streak.
function earliestKnownDate(igByDate, liByDate, goalHistoryByDate) {
  const dates = [...Object.keys(igByDate), ...Object.keys(liByDate), ...Object.keys(goalHistoryByDate)];
  if (dates.length === 0) return todayStr();
  return dates.reduce((min, d) => (d < min ? d : min), dates[0]);
}

// Streak = consecutive days the daily goal was hit, walking backward from
// today, never broken by Sundays (they just don't count either way). Today
// not having hit the goal *yet* doesn't break the streak — there's still
// time left in the day — it just isn't counted until it's actually hit.
function computeGoalStreak(igByDate, liByDate, goalHistoryByDate, fallbackIgGoal, fallbackLiGoal) {
  if (!anyGoalEverConfigured(goalHistoryByDate, fallbackIgGoal, fallbackLiGoal)) return { streak: 0, todayMet: false };
  const today = todayStr();
  const floor = earliestKnownDate(igByDate, liByDate, goalHistoryByDate);
  const todayMet = goalMetOnDate(today, igByDate, liByDate, goalHistoryByDate);
  let cursor = new Date(today + 'T00:00:00');
  if (!todayMet) {
    cursor.setDate(cursor.getDate() - 1);
  }
  let streak = 0;
  while (true) {
    const ds = todayStr(cursor);
    if (ds < floor) break;
    if (cursor.getDay() === 0) {
      cursor.setDate(cursor.getDate() - 1);
      continue;
    }
    if (goalMetOnDate(ds, igByDate, liByDate, goalHistoryByDate)) {
      streak++;
      cursor.setDate(cursor.getDate() - 1);
    } else {
      break;
    }
  }
  return { streak, todayMet };
}

// The last 7 calendar days (today included), each tagged with whether the
// goal was met that day — backs the Home streak card's day-dot strip.
// Deliberately includes Sundays here (unlike the streak count itself, which
// skips over them) so the strip always shows exactly 7 real calendar days.
// `frozen` separately flags a met day that was actually saved by a streak
// freeze, so the dot renders blue instead of black.
function computeStreakDays(igByDate, liByDate, goalHistoryByDate) {
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const ds = daysAgoStr(i);
    days.push({
      date: ds,
      met: goalMetOnDate(ds, igByDate, liByDate, goalHistoryByDate),
      frozen: isFrozenDate(ds, goalHistoryByDate)
    });
  }
  return days;
}

// The full run of days behind the *current* active streak, oldest first —
// mirrors computeGoalStreak's own walk/stopping condition exactly (so its
// length always matches the reported streak count), but collects every day
// along the way instead of just counting them. Backs the streak detail
// view ("click the streak to see the full progress, including which days
// used a freeze") — a plain 7-day strip isn't enough once a streak runs
// past a week.
function computeStreakHistoryDays(igByDate, liByDate, goalHistoryByDate, fallbackIgGoal, fallbackLiGoal) {
  const today = todayStr();
  const days = [];
  if (!anyGoalEverConfigured(goalHistoryByDate, fallbackIgGoal, fallbackLiGoal)) return days;
  const floor = earliestKnownDate(igByDate, liByDate, goalHistoryByDate);
  let cursor = new Date(`${today}T00:00:00`);
  if (!goalMetOnDate(today, igByDate, liByDate, goalHistoryByDate)) {
    cursor.setDate(cursor.getDate() - 1);
  }
  while (true) {
    const ds = todayStr(cursor);
    if (ds < floor) break;
    if (cursor.getDay() === 0) {
      days.unshift({ date: ds, met: goalMetOnDate(ds, igByDate, liByDate, goalHistoryByDate), frozen: false, sunday: true });
      cursor.setDate(cursor.getDate() - 1);
      continue;
    }
    if (!goalMetOnDate(ds, igByDate, liByDate, goalHistoryByDate)) break;
    days.unshift({ date: ds, met: true, frozen: isFrozenDate(ds, goalHistoryByDate), sunday: false });
    cursor.setDate(cursor.getDate() - 1);
  }
  return days;
}

// Longest-ever run of consecutive goal-met days (Sundays skipped, same as
// computeGoalStreak), scanning the full history rather than just the
// still-active streak — backs the streak card's "Longest run: N days"
// subtext. Walks forward from the earliest date either platform has a
// send/engagement entry for; a day with no goalHistoryByDate row is just
// "not met" (see rawGoalMetOnDate), so this naturally never credits a
// run through an untracked gap.
function computeLongestGoalStreak(igByDate, liByDate, goalHistoryByDate, fallbackIgGoal, fallbackLiGoal) {
  if (!anyGoalEverConfigured(goalHistoryByDate, fallbackIgGoal, fallbackLiGoal)) return 0;
  const allDates = [...Object.keys(igByDate), ...Object.keys(liByDate)];
  if (allDates.length === 0) return 0;
  const earliest = allDates.reduce((min, d) => (d < min ? d : min), allDates[0]);
  let cursor = new Date(earliest + 'T00:00:00');
  const today = new Date(todayStr() + 'T00:00:00');
  let longest = 0, current = 0;
  while (cursor <= today) {
    if (cursor.getDay() !== 0) {
      const ds = todayStr(cursor);
      if (goalMetOnDate(ds, igByDate, liByDate, goalHistoryByDate)) {
        current++;
        longest = Math.max(longest, current);
      } else {
        current = 0;
      }
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  return longest;
}

app.get('/api/home', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const platform = ['instagram', 'linkedin'].includes(req.query.platform) ? req.query.platform : 'all';
  const data = await loadData(workspaceId, platform);
  const sent = data.outreaches.filter(o => o.status === 'sent');
  const sevenDaysAgo = daysAgoStr(6);
  const last7Days = sent.filter(o => o.date >= sevenDaysAgo).length;

  // Week-over-week comparison for the sends sparkline — the 7 days before
  // the current 7-day window, same pctChange formula /api/analytics uses.
  const fourteenDaysAgo = daysAgoStr(13);
  const prevWeek = sent.filter(o => o.date >= fourteenDaysAgo && o.date < sevenDaysAgo).length;
  const last7DaysPctChange = prevWeek === 0
    ? (last7Days > 0 ? 100 : 0)
    : Math.round(((last7Days - prevWeek) / prevWeek) * 1000) / 10;

  // Mini trend for the home overview chart — one point per of the last 7
  // days, oldest first. Always both platforms regardless of this endpoint's
  // own platform filter (same reasoning as dailyGoal below) — the chart
  // shows a per-platform breakdown of its own, so it needs both counts
  // whichever tab is active.
  const sevenDaysAgoDs = daysAgoStr(6);
  const trendRows = await sql`SELECT platform, date, count(*) FROM outreaches WHERE workspace_id = ${workspaceId} AND status = 'sent' AND date >= ${sevenDaysAgoDs} GROUP BY platform, date`;
  const sendsTrend = [];
  for (let i = 6; i >= 0; i--) {
    const ds = daysAgoStr(i);
    const igCount = trendRows.filter(r => r.date === ds && r.platform === 'instagram').reduce((s, r) => s + Number(r.count), 0);
    const liCount = trendRows.filter(r => r.date === ds && r.platform === 'linkedin').reduce((s, r) => s + Number(r.count), 0);
    sendsTrend.push({ date: ds, count: igCount + liCount, instagram: igCount, linkedin: liCount });
  }

  // A client-account workspace's leads need to clear the qualifying
  // session first — "available to send" means stage = 'qualified' there,
  // not 'new' (see SYSTEM_STAGE_DEFAULTS / the qualify session in
  // public/app.js). Everyone else is unaffected: stays 'new'.
  const entryStage = (await isClientWorkspace(workspaceId)) ? 'qualified' : 'new';
  const [{ count }] = await sql`SELECT count(*) FROM leads WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL AND stage = ${entryStage} ${platformClause(platform)}`;
  // Same independence from this endpoint's platform filter as sendsTrend
  // above — "New session" shows both platforms' ready-lead counts in its
  // subtitle no matter which tab is active.
  const availableByPlatformRows = await sql`SELECT platform, count(*) FROM leads WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL AND stage = ${entryStage} GROUP BY platform`;
  const availableLeadsByPlatform = { instagram: 0, linkedin: 0 };
  availableByPlatformRows.forEach(r => { if (r.platform in availableLeadsByPlatform) availableLeadsByPlatform[r.platform] = Number(r.count); });
  const stageRows = await sql`SELECT stage, count(*) FROM leads WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL ${platformClause(platform)} GROUP BY stage`;
  // Seeded from the full effective stage list (system + any custom stages
  // this workspace has added) rather than a fixed literal — a lead sitting
  // in a custom stage used to silently vanish from this breakdown.
  const effectiveStages = await loadEffectiveStages(workspaceId);
  const stageCounts = {};
  effectiveStages.forEach(s => { stageCounts[s.key] = 0; });
  stageRows.forEach(r => { if (r.stage in stageCounts) stageCounts[r.stage] = Number(r.count); });

  // All-time funnel rates — same definitions/formulas /api/analytics uses
  // (replies = positive_reply + dead events; PRR/ASR against total sends),
  // just unscoped by date range here for always-current headline numbers.
  // lead_events has no platform column of its own (see the dedup-fix
  // migration) — scoped via a join to leads instead.
  const eventRows = await sql`
    SELECT e.event, count(*) FROM lead_events e
    JOIN leads l ON l.id = e.lead_id
    WHERE e.workspace_id = ${workspaceId} AND e.event IN ('positive_reply', 'dead', 'reply', 'call_booked', 'connection_sent', 'connection_accepted')
    ${platform === 'all' ? sql`` : sql`AND l.platform = ${platform}`}
    GROUP BY e.event
  `;
  const eventCounts = { positive_reply: 0, dead: 0, reply: 0, call_booked: 0, connection_sent: 0, connection_accepted: 0 };
  eventRows.forEach(r => { eventCounts[r.event] = Number(r.count); });
  const rate = (num, denom) => (denom > 0 ? Math.round((num / denom) * 1000) / 10 : null);
  const replyRate = rate(eventCounts.positive_reply + eventCounts.dead + eventCounts.reply, sent.length);
  const prr = rate(eventCounts.positive_reply, sent.length);
  const asr = rate(eventCounts.call_booked, sent.length);
  const car = rate(eventCounts.connection_accepted, eventCounts.connection_sent);

  // Daily goal (+ the streak, now driven by the same per-day history) —
  // deliberately independent of this endpoint's own `platform` filter (which
  // only scopes the stats above it): the goal bar and streak always reflect
  // real progress across both platforms, since that's what "Start/Continue
  // daily goal session" is working toward regardless of which tab is active.
  const today = todayStr();
  const [
    goalSettingRows,
    igSentByDateRows,
    liEngagedByDateRows,
    goalHistoryRows,
    [dailyGoalSession]
  ] = await Promise.all([
    sql`SELECT key, value FROM app_settings WHERE workspace_id = ${workspaceId} AND key IN ('daily_goal_instagram', 'daily_goal_linkedin', 'daily_goal_instagram_sync')`,
    sql`SELECT date, count(*) FROM outreaches WHERE workspace_id = ${workspaceId} AND platform = 'instagram' AND status = 'sent' GROUP BY date`,
    sql`SELECT e.date, count(*) FROM lead_events e JOIN leads l ON l.id = e.lead_id WHERE e.workspace_id = ${workspaceId} AND e.event = 'engaged' AND l.platform = 'linkedin' GROUP BY e.date`,
    sql`SELECT date, ig_goal, li_goal, freeze_status FROM daily_goal_history WHERE workspace_id = ${workspaceId}`,
    // Only a session actually saved *today* counts as "still going" — without
    // this, the single most-recent is_daily_goal row stays authoritative
    // forever, so "Start/Continue daily goal session" on Home kept silently
    // resuming yesterday's (or older) leftover leads/account instead of
    // starting the new day fresh. It's still visible/resumable by hand from
    // Saved Sessions regardless of age — this only stops the automatic pickup.
    sql`
      SELECT * FROM saved_sessions
      WHERE workspace_id = ${workspaceId} AND is_daily_goal = true
        AND (created_at AT TIME ZONE 'Europe/Amsterdam')::date = (now() AT TIME ZONE 'Europe/Amsterdam')::date
      ORDER BY created_at DESC LIMIT 1
    `
  ]);
  const goalSettings = {};
  goalSettingRows.forEach(r => { goalSettings[r.key] = r.value; });
  const dailyGoalInstagramSynced = goalSettings.daily_goal_instagram_sync === 'true';
  let dailyGoalInstagram = Number(goalSettings.daily_goal_instagram) || 0;
  const dailyGoalLinkedin = Number(goalSettings.daily_goal_linkedin) || 0;

  // "Sync to Instagram combined accounts max sends" — instead of a manually
  // typed number, the Instagram goal becomes the combined ceiling across
  // every connected account: each account's current daily_limit (reflecting
  // today's ramp-up step, if any) minus its phase-1 follow-up footprint for
  // today — both what's still *pending* and what's *already been sent* —
  // since both draw from the same daily cap and would otherwise silently
  // blow past it. Cold sends are deliberately NOT subtracted here (unlike
  // effectiveRemainingForNewSends in GET /api/accounts, which subtracts
  // todaySentCount — cold + follow-up combined — to size a session's
  // *remaining* room right now): the goal is the day's stable target that
  // todaySentInstagram counts up toward, so it can't shrink by the very
  // thing it's supposed to measure progress against.
  //
  // Missing the "already sent today" half of this was the actual bug
  // behind a synced goal that "doesn't make sense" — an account that had,
  // say, sent 5 cold messages and already burned through 25 follow-ups
  // today (fully maxed at a 30 limit) still contributed its full 30 to the
  // sum, since only *pending* follow-ups were ever subtracted. The goal
  // could come out well above what's actually achievable, exactly as
  // reported: a plain session's own sizing (effectiveRemainingForNewSends)
  // already got this right by subtracting todaySentCount outright; this
  // sync path needs its own equivalent subtraction for the already-sent
  // half specifically, not the "whole thing" subtraction a session uses.
  //
  // All three pieces are recomputed live on every call — see the follow-up
  // due-date fix and the pending-staleness fix this already went through:
  // a follow-up's due status, and now also what's already been sent, can
  // both change at any point during the day, not just at a fixed boundary.
  if (dailyGoalInstagramSynced) {
    const [dueHour, defaultSeqId] = await Promise.all([getFollowupDueHour(workspaceId), getDefaultMessageSequenceId(workspaceId)]);
    // Clamped per account (GREATEST(...,0)) before summing — same as
    // effectiveRemainingForNewSends clamps each account individually in
    // GET /api/accounts — so one account whose follow-up footprint happens
    // to exceed its own limit (e.g. a daily-max override lowered mid-day,
    // after sends already went out) can't drag the combined total below
    // what another, perfectly healthy account can still contribute.
    const [{ total_goal }] = await sql`
      SELECT COALESCE(SUM(GREATEST(a.daily_limit - LEAST(
        COALESCE(pending.cnt, 0),
        CASE WHEN cap.cap IS NULL THEN COALESCE(pending.cnt, 0) ELSE GREATEST(cap.cap - COALESCE(sent_today.cnt, 0), 0) END
      ) - COALESCE(sent_today.cnt, 0), 0)), 0) AS total_goal
      FROM ig_accounts a
      LEFT JOIN (
        SELECT l.account_id, count(*) AS cnt
        FROM leads l
        JOIN ig_accounts la ON la.id = l.account_id
        JOIN message_sequence_followups msf
          ON msf.sequence_id = COALESCE(la.message_sequence_id, ${defaultSeqId})
         AND msf.phase = 1 AND msf.step = l.phase_step + 1 AND msf.step <= COALESCE(l.phase_step_cap, msf.step)
        LEFT JOIN message_sequence_followups msf_prev
          ON msf_prev.sequence_id = msf.sequence_id AND msf_prev.phase = msf.phase AND msf_prev.step = msf.step - 1
        LEFT JOIN LATERAL (
          SELECT max(created_at) AS sent_at FROM followup_sends fs
          WHERE fs.lead_id = l.id AND fs.phase = msf.phase AND fs.step = l.phase_step
        ) prev_sent ON true
        WHERE l.workspace_id = ${workspaceId} AND l.deleted_at IS NULL AND l.platform = ANY(${IG_LIKE_PLATFORMS}) AND l.stage = 'phase1' AND l.account_id IS NOT NULL
          AND due_at_normalized(
            COALESCE(prev_sent.sent_at, l.phase_started_at),
            msf.day_offset - COALESCE(msf_prev.day_offset, 0),
            ${dueHour}
          ) <= now()
        GROUP BY l.account_id
      ) pending ON pending.account_id = a.id
      LEFT JOIN (
        SELECT account_id, count(*) AS cnt FROM followup_sends
        WHERE workspace_id = ${workspaceId} AND phase = 1 AND date = ${today} AND account_id IS NOT NULL
        GROUP BY account_id
      ) sent_today ON sent_today.account_id = a.id
      LEFT JOIN followup_daily_caps cap ON cap.account_id = a.id AND cap.phase = 1 AND cap.date = ${today}
      WHERE a.workspace_id = ${workspaceId} AND a.archived_at IS NULL AND a.disabled_at IS NULL AND a.platform = 'instagram'
    `;
    dailyGoalInstagram = Number(total_goal);
  }

  const igSentByDate = {};
  igSentByDateRows.forEach(r => { igSentByDate[r.date] = Number(r.count); });
  const liEngagedByDate = {};
  liEngagedByDateRows.forEach(r => { liEngagedByDate[r.date] = Number(r.count); });

  // Lock in today's resolved goal so it can never change retroactively —
  // upserted on every call (today's value can still move, e.g. while "sync
  // to accounts" is live-recomputing through the day), but a past day's row
  // is never written again once it's no longer today, so goalMetOnDate
  // always judges a day against what its own goal actually was.
  const goalHistoryByDate = {};
  goalHistoryRows.forEach(r => { goalHistoryByDate[r.date] = { igGoal: r.ig_goal, liGoal: r.li_goal, freezeStatus: r.freeze_status }; });
  if (goalHistoryByDate[today]?.igGoal !== dailyGoalInstagram || goalHistoryByDate[today]?.liGoal !== dailyGoalLinkedin) {
    await sql`
      INSERT INTO daily_goal_history (workspace_id, date, ig_goal, li_goal)
      VALUES (${workspaceId}, ${today}, ${dailyGoalInstagram}, ${dailyGoalLinkedin})
      ON CONFLICT (workspace_id, date) DO UPDATE SET ig_goal = ${dailyGoalInstagram}, li_goal = ${dailyGoalLinkedin}
    `;
    goalHistoryByDate[today] = { igGoal: dailyGoalInstagram, liGoal: dailyGoalLinkedin, freezeStatus: null };
  }

  // Resolves any not-yet-decided past day's streak-freeze status (see
  // resolveStreakFreezes) before the streak itself is computed from the
  // results — goalMetOnDate treats a frozen day as met, so this has to run
  // first or a just-resolved freeze wouldn't be reflected until the next
  // load.
  const streakFreezesAvailable = await resolveStreakFreezes(workspaceId, igSentByDate, liEngagedByDate, goalHistoryByDate);

  const { streak, todayMet: streakTodayMet } = computeGoalStreak(igSentByDate, liEngagedByDate, goalHistoryByDate, dailyGoalInstagram, dailyGoalLinkedin);
  const longestStreak = computeLongestGoalStreak(igSentByDate, liEngagedByDate, goalHistoryByDate, dailyGoalInstagram, dailyGoalLinkedin);
  const streakDays = computeStreakDays(igSentByDate, liEngagedByDate, goalHistoryByDate);
  const streakHistoryDays = computeStreakHistoryDays(igSentByDate, liEngagedByDate, goalHistoryByDate, dailyGoalInstagram, dailyGoalLinkedin);

  res.json({
    streak, streakTodayMet, longestStreak, streakDays, streakHistoryDays, streakFreezesAvailable, streakFreezeMax: STREAK_FREEZE_MAX,
    last7Days, last7DaysPctChange,
    availableLeads: Number(count), availableLeadsByPlatform, stageCounts,
    sendsTrend, replyRate, prr, asr,
    connectionsSent: eventCounts.connection_sent, connectionsAccepted: eventCounts.connection_accepted, car,
    dailyGoal: {
      instagram: dailyGoalInstagram,
      instagramSynced: dailyGoalInstagramSynced,
      linkedin: dailyGoalLinkedin,
      todaySentInstagram: igSentByDate[today] || 0,
      todayEngagedLinkedin: liEngagedByDate[today] || 0,
      savedSession: dailyGoalSession ? mapSavedSessionRow(dailyGoalSession) : null,
      isTodaySunday: isSundayDate(today)
    }
  });
}));

app.post('/api/outreach', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const record = {
    id: crypto.randomUUID(),
    date: todayStr(),
    createdAt: new Date().toISOString(),
    platform: normalizeLeadPlatform(req.body.platform),
    accountId: req.body.accountId || null,
    username: req.body.username || '',
    profileUrl: req.body.profileUrl || '',
    fullName: req.body.fullName || '',
    bio: req.body.bio || '',
    followers: toNullableInt(req.body.followers),
    lastPostWeeks: toNullableNumeric(req.body.lastPostWeeks),
    postsPerWeek: toNullableNumeric(req.body.postsPerWeek),
    avgViews: toNullableInt(req.body.avgViews),
    template: req.body.template || '',
    message: req.body.message || '',
    status: req.body.status === 'not_qualified' ? 'not_qualified' : 'sent'
  };

  await sql`
    INSERT INTO outreaches (id, workspace_id, date, created_at, platform, account_id, username, profile_url, full_name, bio, followers, last_post_weeks, posts_per_week, avg_views, template, message, status)
    VALUES (${record.id}, ${workspaceId}, ${record.date}, ${record.createdAt}, ${record.platform}, ${record.accountId}, ${record.username}, ${record.profileUrl}, ${record.fullName}, ${record.bio}, ${record.followers}, ${record.lastPostWeeks}, ${record.postsPerWeek}, ${record.avgViews}, ${record.template}, ${record.message}, ${record.status})
  `;

  // outreaches has no lead_id column (it's a denormalized snapshot, not
  // linked back to a lead) — but a real send still needs to flip the
  // lead's own send_registered flag, or a later manual stage move into a
  // "register as send" stage (phase1 defaults to one) would see
  // send_registered still false and credit a second, duplicate outreach
  // for a lead that was already really sent to through this exact request.
  if (req.body.leadId && record.status === 'sent') {
    await sql`UPDATE leads SET send_registered = true WHERE id = ${req.body.leadId} AND workspace_id = ${workspaceId}`;
  }

  // Lets the client know immediately whether this send just hit the active
  // account's daily cap, without a second round-trip — only meaningful for a
  // real Instagram account send that actually counted (a 'sent' status).
  let accountTodaySentCount = null;
  if (record.accountId && record.status === 'sent') {
    const [{ count }] = await sql`
      SELECT count(*) FROM outreaches
      WHERE workspace_id = ${workspaceId} AND account_id = ${record.accountId} AND status = 'sent' AND date = ${record.date}
    `;
    accountTodaySentCount = Number(count);
  }

  res.json({ ok: true, record, accountTodaySentCount });
}));

// Hour/weekday reply-rate timing — used by Overview's new stat tiles/charts
// and by the Send times tab. `outreaches` has no lead_id column (it's a
// denormalized snapshot, see the comment above POST /api/outreach) so there
// is no literal foreign key back to the lead it was sent to. Matched
// instead on (platform, lower(username)) — or lower(profile_url) for
// LinkedIn, which has no username — the same identity `leads` itself
// enforces uniqueness on, so in practice this resolves to exactly the one
// real lead a send went to, or to none if that lead was later hard-deleted.
// A send that doesn't resolve to a lead still counts in raw totals
// elsewhere, just not in anything here that needs to know whether it got a
// reply.
const HOUR_FMT = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Amsterdam', hour: 'numeric', hourCycle: 'h23' });
const WEEKDAY_FMT = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Amsterdam', weekday: 'short' });
const MIN_BUCKET_SENDS = 10; // below this, a bucket's rate is too noisy to call "best"/"weakest"
// A lead who hasn't replied yet might still reply — it typically takes up to
// ~2 weeks to know either way (confirmed against this workspace's own real
// reply-latency distribution). Account health's trust/trend numbers treat
// anything sent more recently than this as "too soon to judge" rather than
// counting it as a non-reply, or every account would look like it's
// declining purely because its newest sends haven't had time to convert
// yet. Does NOT apply to raw send-volume reporting (weekly sends, the
// last-14-days table) — only to anything that judges a REPLY rate.
const REPLY_MATURITY_DAYS = 14;

async function loadReplyAttributedSends(workspaceId, platform) {
  const rows = await sql`
    SELECT o.date, o.created_at, o.account_id, o.followers, o.last_post_weeks,
      l.ever_positive_reply, l.ever_reply,
      EXISTS(SELECT 1 FROM lead_events e WHERE e.lead_id = l.id AND e.event = 'dead') AS dead
    FROM outreaches o
    LEFT JOIN leads l
      ON l.workspace_id = o.workspace_id AND l.deleted_at IS NULL AND l.platform = o.platform
      AND ((o.username <> '' AND lower(l.username) = lower(o.username))
        OR (o.username = '' AND o.profile_url <> '' AND lower(l.profile_url) = lower(o.profile_url)))
    WHERE o.workspace_id = ${workspaceId} AND o.status = 'sent'
    ${platform === 'all' ? sql`` : sql`AND o.platform = ${platform}`}
  `;
  return rows.map(r => {
    const d = new Date(r.created_at);
    return {
      date: r.date,
      accountId: r.account_id,
      followers: r.followers === null ? null : Number(r.followers),
      lastPostWeeks: r.last_post_weeks === null ? null : Number(r.last_post_weeks),
      hour: Number(HOUR_FMT.format(d)),
      weekday: WEEKDAY_FMT.format(d), // 'Mon' .. 'Sun'
      replied: !!(r.ever_positive_reply || r.ever_reply || r.dead),
      positive: !!r.ever_positive_reply
    };
  });
}

// Attributes each reply-producing lead_events row dated in [currentStart,
// currentEnd] to the opener or the latest follow-up step sent at-or-before
// it (best-guess chronological attribution — the tool doesn't store which
// literal message a reply answered, same caveat the Opener A/B and
// Audience tabs already state), and measures how long each took to arrive.
// Real to the minute for opener-attributed replies (outreaches.created_at);
// midnight-anchored for follow-up-attributed ones, since follow-up sends
// only ever recorded a date, never a time. Shared by the Audience tab
// (which also needs the per-step breakdown + sentiment) and Overview's
// "avg days to reply"/"first message vs follow-up" stat tiles — both read
// reply EVENTS dated in the period (same definition the funnel's own
// replyRate already uses), not a send cohort, so there's no risk of the
// >100%-rate cohort mismatch the Audience tab's own "which message" card
// had to work around by going lifetime-scoped instead.
async function loadReplyAttributionForPeriod(workspaceId, platform, currentStart, currentEnd) {
  const platformLeadClause = platform === 'all' ? sql`` : sql`AND l.platform = ${platform}`;
  const rows = await sql`
    SELECT e.event, e.date AS reply_date, e.created_at AS reply_created_at,
      (SELECT fs.step FROM followup_sends fs WHERE fs.lead_id = e.lead_id AND fs.date <= e.date ORDER BY fs.step DESC LIMIT 1) AS attributed_step,
      (SELECT fs.date FROM followup_sends fs WHERE fs.lead_id = e.lead_id AND fs.date <= e.date ORDER BY fs.step DESC LIMIT 1) AS followup_send_date,
      (SELECT min(o.created_at) FROM outreaches o WHERE o.workspace_id = l.workspace_id AND o.status = 'sent' AND o.platform = l.platform
        AND ((o.username <> '' AND lower(o.username) = lower(l.username)) OR (o.username = '' AND o.profile_url <> '' AND lower(o.profile_url) = lower(l.profile_url)))
      ) AS opener_created_at
    FROM lead_events e
    JOIN leads l ON l.id = e.lead_id
    WHERE e.workspace_id = ${workspaceId} AND e.event IN ('positive_reply', 'dead', 'reply')
      AND e.date >= ${currentStart} AND e.date <= ${currentEnd}
      ${platformLeadClause}
  `;
  const messageBuckets = { opener: 0, 1: 0, 2: 0, 3: 0 };
  let repliesFromFollowups = 0;
  const latencyHours = [];
  rows.forEach(r => {
    const step = r.attributed_step !== null ? Math.min(3, Number(r.attributed_step)) : null;
    if (step === null) {
      messageBuckets.opener++;
    } else {
      messageBuckets[step]++;
      repliesFromFollowups++;
    }
    const sendTime = step === null
      ? (r.opener_created_at ? new Date(r.opener_created_at) : null)
      : new Date(r.followup_send_date + 'T00:00:00');
    if (sendTime && r.reply_created_at) {
      const hours = (new Date(r.reply_created_at) - sendTime) / 3600000;
      if (hours >= 0) latencyHours.push(hours);
    }
  });
  return { totalReplies: rows.length, messageBuckets, repliesFromFollowups, latencyHours };
}

function rateOf(num, denom) {
  return denom > 0 ? Math.round((num / denom) * 1000) / 10 : null;
}

// Picks the bucket with the highest reply rate among those with enough
// volume to trust; falls back to the single highest-volume bucket if none
// clear MIN_BUCKET_SENDS, so a young/quiet workspace still gets an answer
// rather than `null` everywhere.
function bestBucket(buckets) {
  const eligible = buckets.filter(b => b.sends >= MIN_BUCKET_SENDS);
  const pool = eligible.length > 0 ? eligible : buckets;
  if (pool.length === 0) return null;
  return pool.reduce((best, b) => ((b.replyRate ?? -1) > (best.replyRate ?? -1) ? b : best), pool[0]);
}

// Account health trust score — built from exactly two real signals per
// Finn's call (seen rate/inbox placement aren't obtainable from Instagram
// at all, so they're left out rather than faked):
//   - reply-rate trend (70%): this account's reply rate over its last 28
//     days of sending vs. its own early baseline (its first 28 days) — a
//     ratio, not an absolute number, since a 15%-reply-rate account and a
//     25%-reply-rate account can both be "trending down" the same way.
//   - blocks/challenges (30%): manually-logged account_health_events in
//     the trailing 30 days — each one costs 25 points, floors at 0.
// `sends` must already be sorted ascending by date. Returns null fields
// when there's nothing to compute from yet (brand new account).
function computeTrustScore(sends, recentHealthEventCount) {
  if (sends.length === 0) return { score: null, replyTrendScore: null, blocksScore: null, baselineRate: null, recentRate: null };
  const earliestDate = sends[0].date;
  // "Recent" means the 28 days before the maturity cutoff, not the 28 days
  // before today — a send from 3 days ago hasn't had its ~2-week window to
  // reply yet, so it isn't a non-reply, it's just unresolved.
  const matureEnd = daysAgoStr(REPLY_MATURITY_DAYS);
  const baselineEnd = todayStr(new Date(new Date(earliestDate + 'T00:00:00').getTime() + 27 * 86400000));
  const baselineSends = sends.filter(a => a.date <= baselineEnd);
  const recentStart = daysAgoStr(27 + REPLY_MATURITY_DAYS);
  const recentSends = sends.filter(a => a.date >= recentStart && a.date <= matureEnd);
  const baselineRate = rateOf(baselineSends.filter(a => a.replied).length, baselineSends.length);
  const recentRate = rateOf(recentSends.filter(a => a.replied).length, recentSends.length);

  // Neutral default — either too new to have a real baseline yet, or the
  // recent window's sample is too thin to call a ratio meaningful (a 0%
  // rate off 3 sends isn't a proven decline, it's noise).
  let replyTrendScore = 50;
  if (baselineSends.length >= MIN_BUCKET_SENDS && recentSends.length >= MIN_BUCKET_SENDS && baselineRate !== null && baselineRate > 0 && recentRate !== null) {
    const ratio = recentRate / baselineRate;
    replyTrendScore = Math.max(0, Math.min(100, Math.round(50 + (ratio - 1) * 100)));
  }
  const blocksScore = Math.max(0, 100 - recentHealthEventCount * 25);
  const score = Math.round(replyTrendScore * 0.7 + blocksScore * 0.3);
  const trendReliable = baselineSends.length >= MIN_BUCKET_SENDS && recentSends.length >= MIN_BUCKET_SENDS;
  return { score, replyTrendScore, blocksScore, baselineRate, recentRate, trendReliable };
}

function accountHealthStatus(sends, daysSinceFirstSend, trustScore) {
  if (sends.length < 15 || daysSinceFirstSend < 14) return 'warming_up';
  if (trustScore !== null && trustScore < 55) return 'watch';
  return 'healthy';
}

function mondayOf(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  const day = (d.getDay() + 6) % 7; // 0 = Monday
  d.setDate(d.getDate() - day);
  return todayStr(d);
}

// `weeksCount` consecutive Monday-start weeks ending with the week
// containing `anchorDate` (defaults to today) — shared by the leaderboard's
// sparkline and the account detail route's own weekly chart, so both read
// the exact same week boundaries. Both callers pass the maturity-shifted
// anchor (see REPLY_MATURITY_DAYS) so this reply-rate trend line never ends
// on a too-fresh, not-yet-converted week that would look like a fake dip.
function weeklyReplyRateSeries(sends, weeksCount, anchorDate) {
  const curMonday = mondayOf(anchorDate || todayStr());
  const mondays = Array.from({ length: weeksCount }, (_, i) => {
    const d = new Date(curMonday + 'T00:00:00');
    d.setDate(d.getDate() - (weeksCount - 1 - i) * 7);
    return todayStr(d);
  });
  return mondays.map(monday => {
    const sunday = new Date(monday + 'T00:00:00');
    sunday.setDate(sunday.getDate() + 6);
    const sundayStr = todayStr(sunday);
    const inWeek = sends.filter(a => a.date >= monday && a.date <= sundayStr);
    return {
      weekStart: monday,
      sends: inWeek.length,
      replyRate: rateOf(inWeek.filter(a => a.replied).length, inWeek.length),
      positiveReplyRate: rateOf(inWeek.filter(a => a.positive).length, inWeek.length)
    };
  });
}

// Plain d.setMonth(d.getMonth() - n) silently overflows into the next
// month whenever the current day-of-month doesn't exist n months earlier
// (e.g. May 31 minus 3 months would land on "Feb 31" -> normalizes to
// Mar 3). Clamp to the target month's actual last day instead.
function subtractMonths(d, n) {
  const day = d.getDate();
  const result = new Date(d.getFullYear(), d.getMonth() - n, 1);
  const lastDay = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate();
  result.setDate(Math.min(day, lastDay));
  return result;
}

function startOfWeek(d) {
  // Monday-start week
  const dd = new Date(d);
  const day = (dd.getDay() + 6) % 7; // 0 = Monday
  dd.setDate(dd.getDate() - day);
  return dd;
}

// Resolves one of the range-tab values into {currentStart, currentEnd,
// prevStart, prevEnd, series, countBetween} — shared by computeAnalytics and
// the Send times route below so both tabs' date math can never drift apart.
// `sent` (objects with a `.date` string) only matters for the 'all' branch
// (finds the earliest real send date) and for each series bucket's count.
function resolveAnalyticsRange(range, today, sent) {
  function countBetween(startStr, endStr) {
    return sent.filter(o => o.date >= startStr && o.date <= endStr).length;
  }

  let currentStart, currentEnd, prevStart, prevEnd, series = [];

  if (range === 'today') {
    currentStart = currentEnd = todayStr();
    prevStart = prevEnd = daysAgoStr(1);
    // Just today — one bar, matching how every other range's chart is
    // confined to its own current period (was previously hardcoded to a
    // 14-day lookback shared with "week", making the two tabs look identical).
    series.push({ label: currentStart.slice(5), start: currentStart, end: currentEnd, count: countBetween(currentStart, currentEnd) });
  } else if (range === 'week') {
    const ws = startOfWeek(today);
    currentStart = todayStr(ws);
    currentEnd = todayStr();
    const prevWs = new Date(ws); prevWs.setDate(prevWs.getDate() - 7);
    const prevWe = new Date(ws); prevWe.setDate(prevWe.getDate() - 1);
    prevStart = todayStr(prevWs);
    prevEnd = todayStr(prevWe);
    // Just this week's days so far (Monday through today), not a 14-day
    // lookback that spilled into last week too.
    for (let d = new Date(ws); todayStr(d) <= currentEnd; d.setDate(d.getDate() + 1)) {
      const ds = todayStr(d);
      series.push({ label: ds.slice(5), start: ds, end: ds, count: countBetween(ds, ds) });
    }
  } else if (range === 'month') {
    currentStart = todayStr(new Date(today.getFullYear(), today.getMonth(), 1));
    currentEnd = todayStr();
    const prevMonthStart = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const prevMonthEnd = new Date(today.getFullYear(), today.getMonth(), 0);
    prevStart = todayStr(prevMonthStart);
    prevEnd = todayStr(prevMonthEnd);
    const daysInMonth = today.getDate();
    for (let i = daysInMonth - 1; i >= 0; i--) {
      const ds = daysAgoStr(i);
      series.push({ label: ds.slice(8), start: ds, end: ds, count: countBetween(ds, ds) });
    }
  } else if (range === '3months') {
    const start = subtractMonths(today, 3);
    currentStart = todayStr(start);
    currentEnd = todayStr();
    const prevStartD = subtractMonths(start, 3);
    const prevEndD = new Date(start); prevEndD.setDate(prevEndD.getDate() - 1);
    prevStart = todayStr(prevStartD);
    prevEnd = todayStr(prevEndD);
    for (let i = 11; i >= 0; i--) {
      const ws = new Date(today); ws.setDate(ws.getDate() - i * 7);
      const weekStart = startOfWeek(ws);
      const weekEnd = new Date(weekStart); weekEnd.setDate(weekEnd.getDate() + 6);
      series.push({
        label: todayStr(weekStart).slice(5),
        start: todayStr(weekStart), end: todayStr(weekEnd),
        count: countBetween(todayStr(weekStart), todayStr(weekEnd))
      });
    }
  } else if (range === 'year') {
    currentStart = todayStr(new Date(today.getFullYear(), 0, 1));
    currentEnd = todayStr();
    prevStart = todayStr(new Date(today.getFullYear() - 1, 0, 1));
    prevEnd = todayStr(new Date(today.getFullYear() - 1, 11, 31));
    for (let m = 0; m <= today.getMonth(); m++) {
      const ms = todayStr(new Date(today.getFullYear(), m, 1));
      const me = todayStr(new Date(today.getFullYear(), m + 1, 0));
      series.push({ label: ms.slice(0, 7), start: ms, end: me, count: countBetween(ms, me) });
    }
  } else { // all
    if (sent.length === 0) {
      currentStart = currentEnd = todayStr();
    } else {
      currentStart = sent.reduce((min, o) => (o.date < min ? o.date : min), sent[0].date);
      currentEnd = todayStr();
    }
    prevStart = prevEnd = null;
    const startD = new Date(currentStart + 'T00:00:00');
    let m = new Date(startD.getFullYear(), startD.getMonth(), 1);
    const end = new Date(today.getFullYear(), today.getMonth(), 1);
    while (m <= end) {
      const ms = todayStr(m);
      const me = todayStr(new Date(m.getFullYear(), m.getMonth() + 1, 0));
      series.push({ label: ms.slice(0, 7), start: ms, end: me, count: countBetween(ms, me) });
      m.setMonth(m.getMonth() + 1);
    }
  }

  return { currentStart, currentEnd, prevStart, prevEnd, series, countBetween };
}

// Extracted so the client-portal's own outreach-stats endpoint (see below)
// can reuse the exact same date-range math and funnel definitions instead
// of re-deriving them — the only thing that route adds on top is the
// people-reached list and the total-leads pace projection, neither of
// which existed before the client portal.
async function computeAnalytics(workspaceId, range, platform) {
  const data = await loadData(workspaceId, platform);
  const sent = data.outreaches.filter(o => o.status === 'sent');
  // Built from todayStr() (Amsterdam-anchored) rather than `new Date()`
  // directly — the getFullYear/getMonth/getDate/getDay getters below read
  // whatever timezone the Date object's midnight was constructed in, and on
  // Vercel (UTC) that would otherwise drift a day out of step with the date
  // strings the rest of this function compares against.
  const today = new Date(todayStr() + 'T00:00:00');
  const { currentStart, currentEnd, prevStart, prevEnd, series, countBetween } = resolveAnalyticsRange(range, today, sent);

  const total = countBetween(currentStart, currentEnd);
  const prevTotal = prevStart ? countBetween(prevStart, prevEnd) : null;
  let pctChange = null;
  if (prevTotal !== null) {
    pctChange = prevTotal === 0
      ? (total > 0 ? 100 : 0)
      : Math.round(((total - prevTotal) / prevTotal) * 1000) / 10;
  }

  // followup_sends/lead_events have no platform column of their own (see the
  // dedup-fix migration and the followup content migration) — both are
  // scoped via a join to leads instead of a flat WHERE.
  function eventCountQueries(startStr, endStr) {
    return [
      sql`SELECT count(*) FROM followup_sends fs JOIN leads l ON l.id = fs.lead_id WHERE fs.workspace_id = ${workspaceId} AND fs.date >= ${startStr} AND fs.date <= ${endStr} ${platformClause(platform)}`,
      sql`SELECT count(*) FROM lead_events e JOIN leads l ON l.id = e.lead_id WHERE e.workspace_id = ${workspaceId} AND e.event = 'positive_reply' AND e.date >= ${startStr} AND e.date <= ${endStr} ${platformClause(platform)}`,
      sql`SELECT count(*) FROM lead_events e JOIN leads l ON l.id = e.lead_id WHERE e.workspace_id = ${workspaceId} AND e.event = 'dead' AND e.date >= ${startStr} AND e.date <= ${endStr} ${platformClause(platform)}`,
      sql`SELECT count(*) FROM lead_events e JOIN leads l ON l.id = e.lead_id WHERE e.workspace_id = ${workspaceId} AND e.event = 'reply' AND e.date >= ${startStr} AND e.date <= ${endStr} ${platformClause(platform)}`,
      sql`SELECT count(*) FROM lead_events e JOIN leads l ON l.id = e.lead_id WHERE e.workspace_id = ${workspaceId} AND e.event = 'call_booked' AND e.date >= ${startStr} AND e.date <= ${endStr} ${platformClause(platform)}`,
      sql`SELECT count(*) FROM lead_events e JOIN leads l ON l.id = e.lead_id WHERE e.workspace_id = ${workspaceId} AND e.event = 'connection_sent' AND e.date >= ${startStr} AND e.date <= ${endStr} ${platformClause(platform)}`,
      sql`SELECT count(*) FROM lead_events e JOIN leads l ON l.id = e.lead_id WHERE e.workspace_id = ${workspaceId} AND e.event = 'connection_accepted' AND e.date >= ${startStr} AND e.date <= ${endStr} ${platformClause(platform)}`
    ];
  }

  const [
    [
      [{ count: followupsCount }], [{ count: positiveReplyCount }], [{ count: deadCount }], [{ count: replyCount }],
      [{ count: appointmentsCount }], [{ count: connectionsSentCount }], [{ count: connectionsAcceptedCount }]
    ],
    prevCounts,
    attributedSends,
    replyAttribution
  ] = await Promise.all([
    Promise.all(eventCountQueries(currentStart, currentEnd)),
    prevStart ? Promise.all(eventCountQueries(prevStart, prevEnd)) : null,
    loadReplyAttributedSends(workspaceId, platform),
    loadReplyAttributionForPeriod(workspaceId, platform, currentStart, currentEnd)
  ]);

  const positiveReplies = Number(positiveReplyCount);
  const appointmentsSet = Number(appointmentsCount);
  const connectionsSent = Number(connectionsSentCount);
  const connectionsAccepted = Number(connectionsAcceptedCount);
  // Replies = Positive Replies + Dead (a "no" is still a reply; going
  // completely unanswered is not) + any stage explicitly flagged "register
  // as reply" (lead_stages.register_reply) — see the analytics tracking
  // discussion.
  const replies = positiveReplies + Number(deadCount) + Number(replyCount);
  const rate = (num, denom) => (denom > 0 ? Math.round((num / denom) * 1000) / 10 : null);

  const funnel = {
    totalSends: total,
    followups: Number(followupsCount),
    replies,
    replyRate: rate(replies, total),
    positiveReplies,
    prr: rate(positiveReplies, total),
    appointmentsSet,
    asr: rate(appointmentsSet, total),
    connectionsSent,
    connectionsAccepted,
    car: rate(connectionsAccepted, connectionsSent)
  };

  // vs-previous-period deltas for the new Overview stat tiles — percentage
  // points, not a relative percentage, same reasoning as the account
  // leaderboard's vsOthersAvgPrr (a relative "% better" against a baseline
  // that can legitimately be 0 is undefined; a point difference always
  // means something).
  let prevReplyRate = null, prevPrr = null, prevAsr = null;
  if (prevCounts) {
    const [, [{ count: prevPositiveReplyCount }], [{ count: prevDeadCount }], [{ count: prevReplyCount }], [{ count: prevAppointmentsCount }]] = prevCounts;
    const prevPositiveReplies = Number(prevPositiveReplyCount);
    const prevReplies = prevPositiveReplies + Number(prevDeadCount) + Number(prevReplyCount);
    prevReplyRate = rate(prevReplies, prevTotal);
    prevPrr = rate(prevPositiveReplies, prevTotal);
    prevAsr = rate(Number(prevAppointmentsCount), prevTotal);
  }
  const deltaPts = (cur, prev) => (cur == null || prev == null ? null : Math.round((cur - prev) * 10) / 10);

  // Sends-sent-in-this-window, cohort-matched to their lead's lifetime reply
  // status (see loadReplyAttributedSends) — a different, timing-focused
  // slice from the funnel's replies-dated-in-window count above.
  const windowSends = attributedSends.filter(a => a.date >= currentStart && a.date <= currentEnd);
  const daysInPeriod = Math.max(1, Math.round((new Date(currentEnd + 'T00:00:00') - new Date(currentStart + 'T00:00:00')) / 86400000) + 1);
  const avgSendsPerDay = Math.round((total / daysInPeriod) * 10) / 10;

  const HOURS = Array.from({ length: 24 }, (_, h) => h);
  const hourBuckets = HOURS.map(h => {
    const inHour = windowSends.filter(a => a.hour === h);
    return { hour: h, sends: inHour.length, replyRate: rate(inHour.filter(a => a.replied).length, inHour.length) };
  });
  const bestHourBucket = bestBucket(hourBuckets.filter(b => b.sends > 0));

  const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const replyRateByWeekday = WEEKDAYS.map(wd => {
    const inDay = windowSends.filter(a => a.weekday === wd);
    return { weekday: wd, sends: inDay.length, replyRate: rate(inDay.filter(a => a.replied).length, inDay.length) };
  });
  const bestWeekdayBucket = bestBucket(replyRateByWeekday.filter(b => b.sends > 0));

  const replyRateSeries = series.map(bucket => {
    const inBucket = attributedSends.filter(a => a.date >= bucket.start && a.date <= bucket.end);
    return {
      label: bucket.label,
      replyRate: rate(inBucket.filter(a => a.replied).length, inBucket.length),
      positiveReplyRate: rate(inBucket.filter(a => a.positive).length, inBucket.length)
    };
  });

  // start/end only existed to compute replyRateSeries above — not part of
  // the public shape the frontend's hero chart already expects.
  const cleanSeries = series.map(({ label, count }) => ({ label, count }));

  // Avg days to reply + first message vs. follow-up split — reuses the
  // same reply-event attribution loadReplyAttributionForPeriod built for
  // the Audience tab, just scoped to this computeAnalytics call's own
  // period (event-date based, matching this function's own replies/
  // positiveReplies definition above — not a send cohort, so no risk of
  // the cohort-mismatch issue the Audience tab's own "which message" card
  // had to sidestep by going lifetime-scoped).
  const avgDaysToRespond = replyAttribution.latencyHours.length > 0
    ? Math.round((replyAttribution.latencyHours.reduce((a, b) => a + b, 0) / replyAttribution.latencyHours.length / 24) * 10) / 10
    : null;
  const repliesFromOpenerPct = rate(replyAttribution.messageBuckets.opener, replyAttribution.totalReplies);
  const repliesFromFollowupPct = rate(replyAttribution.repliesFromFollowups, replyAttribution.totalReplies);

  return {
    range, total, prevTotal, pctChange, series: cleanSeries, funnel,
    avgSendsPerDay,
    bestHour: bestHourBucket,
    bestWeekday: bestWeekdayBucket,
    replyRateSeries,
    replyRateByWeekday,
    avgDaysToRespond,
    repliesFromOpenerPct,
    repliesFromFollowupPct,
    deltas: {
      replyRate: deltaPts(funnel.replyRate, prevReplyRate),
      prr: deltaPts(funnel.prr, prevPrr),
      asr: deltaPts(funnel.asr, prevAsr)
    }
  };
}

app.get('/api/analytics', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const platform = ['instagram', 'linkedin', 'threads'].includes(req.query.platform) ? req.query.platform : 'all';
  const range = req.query.range || 'month';
  res.json(await computeAnalytics(workspaceId, range, platform));
}));

const TIME_BUCKETS = [
  { key: 'morning', label: 'Morning', range: '05:00–12:00', test: h => h >= 5 && h < 12 },
  { key: 'afternoon', label: 'Afternoon', range: '12:00–17:00', test: h => h >= 12 && h < 17 },
  { key: 'evening', label: 'Evening', range: '17:00–22:00', test: h => h >= 17 && h < 22 },
  { key: 'night', label: 'Night', range: '22:00–05:00', test: h => h >= 22 || h < 5 }
];
function timeBucketKey(hour) {
  return TIME_BUCKETS.find(b => b.test(hour)).key;
}
const WEEKDAY_FULL_NAMES = { Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday', Thu: 'Thursday', Fri: 'Friday', Sat: 'Saturday', Sun: 'Sunday' };

// Send times tab — hour/weekday/heatmap breakdowns of the same
// loadReplyAttributedSends data Overview's stat tiles use, plus a fixed
// trailing-30-day view (sending history + daily reply rate) that's
// independent of the range tabs, matching the range tabs' own current/
// range-scoped sections above it on the mockup.
app.get('/api/analytics/send-times', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const platform = ['instagram', 'linkedin', 'threads'].includes(req.query.platform) ? req.query.platform : 'all';
  const range = req.query.range || 'month';
  const today = new Date(todayStr() + 'T00:00:00');

  const attributedSends = await loadReplyAttributedSends(workspaceId, platform);
  const { currentStart, currentEnd } = resolveAnalyticsRange(range, today, attributedSends);
  const windowSends = attributedSends.filter(a => a.date >= currentStart && a.date <= currentEnd);
  const totalSends = windowSends.length;
  const avgReplyRate = rateOf(windowSends.filter(a => a.replied).length, totalSends);

  const HOURS = Array.from({ length: 24 }, (_, h) => h);
  const hourBuckets = HOURS.map(h => {
    const inHour = windowSends.filter(a => a.hour === h);
    return {
      hour: h, sends: inHour.length,
      replyRate: rateOf(inHour.filter(a => a.replied).length, inHour.length),
      positiveReplyRate: rateOf(inHour.filter(a => a.positive).length, inHour.length)
    };
  });

  // Best 3-hour window by reply rate, vs. the busiest 3-hour window by raw
  // volume — the mockup's whole point is these two are usually different.
  const windows = HOURS.map(startHour => {
    const hoursInWindow = [0, 1, 2].map(o => (startHour + o) % 24);
    const inWindow = windowSends.filter(a => hoursInWindow.includes(a.hour));
    return { startHour, sends: inWindow.length, replyRate: rateOf(inWindow.filter(a => a.replied).length, inWindow.length) };
  });
  const bestWindow = bestBucket(windows);
  const busiestWindow = windows.reduce((best, w) => (w.sends > best.sends ? w : best), windows[0]);
  const pctInBestWindow = bestWindow ? rateOf(bestWindow.sends, totalSends) : null;

  const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const heatmap = WEEKDAYS.map(weekday => HOURS.map(hour => {
    const inCell = windowSends.filter(a => a.weekday === weekday && a.hour === hour);
    return { weekday, hour, sends: inCell.length, replyRate: rateOf(inCell.filter(a => a.replied).length, inCell.length) };
  }));

  const replyRateByWeekday = WEEKDAYS.map(weekday => {
    const inDay = windowSends.filter(a => a.weekday === weekday);
    return { weekday, sends: inDay.length, replyRate: rateOf(inDay.filter(a => a.replied).length, inDay.length) };
  });
  const bestWeekdayBucket = bestBucket(replyRateByWeekday.filter(b => b.sends > 0));
  const weakestWeekdayBucket = replyRateByWeekday.filter(b => b.sends >= MIN_BUCKET_SENDS)
    .reduce((worst, b) => (worst === null || (b.replyRate ?? Infinity) < worst.replyRate ? b : worst), null);

  // Fixed trailing 30 days, independent of the range tabs above — "last 30
  // days" is itself the mockup's label for this section.
  const dayLabels = Array.from({ length: 30 }, (_, i) => daysAgoStr(29 - i));
  const last30Sends = attributedSends.filter(a => a.date >= dayLabels[0] && a.date <= dayLabels[29]);
  const sendingHistory = dayLabels.map(date => {
    const inDay = last30Sends.filter(a => a.date === date);
    const counts = { morning: 0, afternoon: 0, evening: 0, night: 0 };
    inDay.forEach(a => { counts[timeBucketKey(a.hour)]++; });
    return { date, ...counts };
  });
  const dailyReplyRateRaw = dayLabels.map(date => {
    const inDay = last30Sends.filter(a => a.date === date);
    return rateOf(inDay.filter(a => a.replied).length, inDay.length);
  });
  const dailyReplyRate = dayLabels.map((date, i) => {
    const windowVals = dailyReplyRateRaw.slice(Math.max(0, i - 6), i + 1).filter(v => v !== null);
    const rollingAvg = windowVals.length > 0 ? Math.round((windowVals.reduce((a, b) => a + b, 0) / windowVals.length) * 10) / 10 : null;
    return { date, replyRate: dailyReplyRateRaw[i], rollingAvg };
  });

  const bucketStats = TIME_BUCKETS.map(b => {
    const inBucket = windowSends.filter(a => timeBucketKey(a.hour) === b.key);
    return {
      bucket: b.key, label: b.label, range: b.range, sends: inBucket.length,
      replyRate: rateOf(inBucket.filter(a => a.replied).length, inBucket.length),
      positiveReplyRate: rateOf(inBucket.filter(a => a.positive).length, inBucket.length),
      pctOfSends: rateOf(inBucket.length, totalSends)
    };
  });

  // Rule-based, built from the numbers above — not hardcoded copy.
  const recommendations = [];
  if (bestWindow && avgReplyRate !== null && bestWindow.replyRate !== null && bestWindow.replyRate > avgReplyRate) {
    const endHour = (bestWindow.startHour + 3) % 24;
    recommendations.push(
      `Send more between ${String(bestWindow.startHour).padStart(2, '0')}:00 and ${String(endHour).padStart(2, '0')}:00 — ` +
      `${bestWindow.replyRate}% reply rate against ${avgReplyRate}% on average, yet only ${pctInBestWindow}% of your sends go out there.`
    );
  }
  const overusedWeak = hourBuckets.filter(h => h.sends >= MIN_BUCKET_SENDS && avgReplyRate !== null && (h.replyRate ?? 0) < avgReplyRate * 0.85)
    .reduce((worst, h) => (worst === null || h.sends > worst.sends ? h : worst), null);
  if (overusedWeak) {
    recommendations.push(
      `${String(overusedWeak.hour).padStart(2, '0')}:00 carries real volume (${rateOf(overusedWeak.sends, totalSends)}% of sends) but converts at ${overusedWeak.replyRate}% — under your average.`
    );
  }
  if (bestWeekdayBucket && weakestWeekdayBucket && bestWeekdayBucket.weekday !== weakestWeekdayBucket.weekday) {
    recommendations.push(
      `${WEEKDAY_FULL_NAMES[bestWeekdayBucket.weekday]} is your best day, ${WEEKDAY_FULL_NAMES[weakestWeekdayBucket.weekday]} your weakest — ` +
      `${bestWeekdayBucket.replyRate}% vs ${weakestWeekdayBucket.replyRate}% reply rate.`
    );
  }
  if (bestWindow && bestWindow.sends < MIN_BUCKET_SENDS * 2) {
    recommendations.push(`Your best window's sample is still thin (${bestWindow.sends} sends) — send more there for a few weeks before committing to the full shift.`);
  }

  res.json({
    range, totalSends, avgReplyRate,
    bestWindow, busiestWindow, pctInBestWindow,
    hourBuckets, heatmap, replyRateByWeekday, bestWeekday: bestWeekdayBucket,
    sendingHistory, dailyReplyRate, bucketStats,
    recommendations
  });
}));

// Opening-line A/B test performance — deliberately separate from the
// date-ranged /api/analytics above: an opener's performance is a cumulative
// comparison across however long it's been running, not a period-over-period
// one, so this ignores the range/platform tabs entirely. Joins straight to
// message_sequences (not filtered by archived_at) so a variant from an
// archived/deleted sequence still shows its historical performance rather
// than silently disappearing.
app.get('/api/analytics/openers', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const rows = await sql`
    SELECT o.id, o.position, o.text, ms.name AS sequence_name,
      count(l.id) AS sends,
      count(l.id) FILTER (WHERE l.ever_positive_reply) AS positive_replies,
      count(l.id) FILTER (WHERE l.ever_call_booked) AS appointments_set,
      count(l.id) FILTER (WHERE EXISTS (SELECT 1 FROM lead_events e WHERE e.lead_id = l.id AND e.event = 'dead')) AS dead_count,
      count(l.id) FILTER (WHERE EXISTS (SELECT 1 FROM lead_events e WHERE e.lead_id = l.id AND e.event = 'reply')) AS reply_count
    FROM message_sequence_openers o
    JOIN message_sequences ms ON ms.id = o.sequence_id
    LEFT JOIN leads l ON l.opener_id = o.id AND l.deleted_at IS NULL
    WHERE o.workspace_id = ${workspaceId}
    GROUP BY o.id, o.position, o.text, ms.name
    ORDER BY ms.name, o.position
  `;
  const rate = (num, denom) => (denom > 0 ? Math.round((num / denom) * 1000) / 10 : null);
  const openers = rows.map(r => {
    const sends = Number(r.sends);
    const positiveReplies = Number(r.positive_replies);
    const appointmentsSet = Number(r.appointments_set);
    // Replies = Positive Replies + Dead (a "no" is still a reply) + any
    // stage explicitly flagged "register as reply" — same definition
    // GET /api/analytics uses.
    const replies = positiveReplies + Number(r.dead_count) + Number(r.reply_count);
    return {
      id: r.id,
      position: r.position,
      text: r.text,
      sequenceName: r.sequence_name,
      sends,
      replies,
      replyRate: rate(replies, sends),
      positiveReplies,
      prr: rate(positiveReplies, sends),
      appointmentsSet,
      asr: rate(appointmentsSet, sends)
    };
  });
  res.json({ openers });
}));

// Per-account performance + a leaderboard — same all-time-cumulative
// reasoning as the opener breakdown above (an account's track record isn't
// a period-over-period thing), scoped to Instagram since accounts have no
// LinkedIn equivalent. l.account_id being set is the same "was actually
// sent to this account" signal GET /api/accounts' pending-followup query
// and the opener breakdown already rely on.
app.get('/api/analytics/accounts', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const rows = await sql`
    SELECT a.id, a.username, a.profile_image_url, a.platform,
      count(l.id) AS sends,
      count(l.id) FILTER (WHERE l.ever_positive_reply) AS positive_replies,
      count(l.id) FILTER (WHERE l.ever_call_booked) AS appointments_set,
      count(l.id) FILTER (WHERE EXISTS (SELECT 1 FROM lead_events e WHERE e.lead_id = l.id AND e.event = 'dead')) AS dead_count,
      count(l.id) FILTER (WHERE EXISTS (SELECT 1 FROM lead_events e WHERE e.lead_id = l.id AND e.event = 'reply')) AS reply_count
    FROM ig_accounts a
    LEFT JOIN leads l ON l.account_id = a.id AND l.deleted_at IS NULL
    WHERE a.workspace_id = ${workspaceId} AND a.archived_at IS NULL
    GROUP BY a.id, a.username, a.profile_image_url, a.platform
    ORDER BY a.created_at ASC
  `;
  const rate = (num, denom) => (denom > 0 ? Math.round((num / denom) * 1000) / 10 : null);
  const accounts = rows.map(r => {
    const sends = Number(r.sends);
    const positiveReplies = Number(r.positive_replies);
    const appointmentsSet = Number(r.appointments_set);
    const replies = positiveReplies + Number(r.dead_count) + Number(r.reply_count);
    return {
      id: r.id,
      username: r.username,
      profileImageUrl: r.profile_image_url,
      platform: r.platform,
      sends,
      replies,
      replyRate: rate(replies, sends),
      positiveReplies,
      prr: rate(positiveReplies, sends),
      appointmentsSet,
      asr: rate(appointmentsSet, sends)
    };
  });

  // Leaderboard delta — computed here rather than the client so there's one
  // source of truth. Only accounts with real send volume are ranked or
  // count toward the "everyone else" baseline; a brand-new account with no
  // sends yet has nothing to compare, either as a candidate or a baseline
  // (it would just silently pull every other account's average toward
  // itself instead of meaningfully being "compared"). Expressed in
  // percentage points, not a relative percentage — a relative "% better"
  // against a baseline that happens to be 0 (entirely possible with only
  // two young accounts) is undefined; a point difference between two
  // already-percentage rates always means something.
  const ranked = accounts.filter(a => a.sends > 0);
  ranked.forEach(a => {
    const others = ranked.filter(o => o.id !== a.id);
    if (others.length === 0) {
      a.vsOthersAvgPrr = null;
      return;
    }
    const othersAvgPrr = others.reduce((sum, o) => sum + (o.prr ?? 0), 0) / others.length;
    a.vsOthersAvgPrr = Math.round(((a.prr ?? 0) - othersAvgPrr) * 10) / 10;
  });
  ranked.sort((a, b) => (b.prr ?? -1) - (a.prr ?? -1));
  const notEnoughData = accounts.filter(a => a.sends === 0);

  // Trust score/status/sparkline — Account health's own numbers, computed
  // from send-level timing data (loadReplyAttributedSends, via
  // outreaches.account_id) rather than the leads-based counts above, same
  // methodology as the account detail route below so the two never
  // disagree with each other.
  const [allAttributedSends, healthEventRows] = await Promise.all([
    loadReplyAttributedSends(workspaceId, 'all'),
    sql`SELECT account_id, occurred_at FROM account_health_events WHERE workspace_id = ${workspaceId} AND occurred_at >= now() - interval '30 days'`
  ]);
  const thirtyDayEventCountByAccount = {};
  healthEventRows.forEach(r => { thirtyDayEventCountByAccount[r.account_id] = (thirtyDayEventCountByAccount[r.account_id] || 0) + 1; });

  ranked.forEach(a => {
    const sends = allAttributedSends.filter(s => s.accountId === a.id).sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
    const trust = computeTrustScore(sends, thirtyDayEventCountByAccount[a.id] || 0);
    const daysSinceFirstSend = sends.length > 0
      ? Math.round((new Date(todayStr() + 'T00:00:00') - new Date(sends[0].date + 'T00:00:00')) / 86400000)
      : 0;
    a.trustScore = trust.score;
    a.healthStatus = accountHealthStatus(sends, daysSinceFirstSend, trust.score);
    a.sparkline = weeklyReplyRateSeries(sends, 8, daysAgoStr(REPLY_MATURITY_DAYS));
  });

  res.json({ leaderboard: ranked, notEnoughData });
}));

// One account's full Account health drill-down — trust score breakdown,
// stat tiles vs. the prior same-length window, weekly reply rate (with this
// account's own early-baseline as a dashed reference), weekly sends vs. its
// timing sequence's plateau cap, a last-14-days table, a merged event log,
// its own best-hours, and rule-based "what the data says"/"what to do"
// bullets. All computed from send-level data (loadReplyAttributedSends,
// scoped by outreaches.account_id) rather than the leaderboard's leads-based
// counts, same methodology as the sparkline above so the two never drift.
app.get('/api/analytics/accounts/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const { id } = req.params;
  const weeks = [4, 8, 12].includes(Number(req.query.weeks)) ? Number(req.query.weeks) : 8;

  const [account] = await sql`SELECT id, username, profile_image_url, platform, timing_sequence_id, created_at FROM ig_accounts WHERE id = ${id} AND workspace_id = ${workspaceId} AND archived_at IS NULL`;
  if (!account) return res.status(404).json({ error: 'Account not found.' });

  const [allSendsRaw, healthEventRows] = await Promise.all([
    loadReplyAttributedSends(workspaceId, 'all'),
    sql`SELECT id, event_type, note, occurred_at FROM account_health_events WHERE account_id = ${id} AND workspace_id = ${workspaceId} ORDER BY occurred_at DESC`
  ]);
  const sends = allSendsRaw.filter(s => s.accountId === id).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const base = { id: account.id, username: account.username, profileImageUrl: account.profile_image_url, platform: account.platform };
  if (sends.length === 0) {
    return res.json({ ...base, notEnoughData: true, trustScore: null, status: 'warming_up', eventLog: healthEventRows.map(mapHealthEventRow) });
  }

  const today = todayStr();
  const recentHealthEventCount = healthEventRows.filter(e => new Date(e.occurred_at) >= new Date(Date.now() - 30 * 86400000)).length;
  const trust = computeTrustScore(sends, recentHealthEventCount);
  const daysSinceFirstSend = Math.round((new Date(today + 'T00:00:00') - new Date(sends[0].date + 'T00:00:00')) / 86400000);
  const status = accountHealthStatus(sends, daysSinceFirstSend, trust.score);

  // Stat tiles: last `weeks` weeks vs. the same-length window before that —
  // both windows end at the maturity cutoff (see REPLY_MATURITY_DAYS), not
  // today, so the newest not-yet-resolved sends never drag these numbers
  // down and falsely read as a decline.
  const matureToday = daysAgoStr(REPLY_MATURITY_DAYS);
  const windowStart = daysAgoStr(weeks * 7 - 1 + REPLY_MATURITY_DAYS);
  const prevWindowEnd = daysAgoStr(weeks * 7 + REPLY_MATURITY_DAYS);
  const prevWindowStart = daysAgoStr(weeks * 14 - 1 + REPLY_MATURITY_DAYS);
  const windowSends = sends.filter(a => a.date >= windowStart && a.date <= matureToday);
  const prevWindowSends = sends.filter(a => a.date >= prevWindowStart && a.date <= prevWindowEnd);
  const deltaPts = (cur, prev) => (cur === null || prev === null ? null : Math.round((cur - prev) * 10) / 10);

  const [[{ count: appointmentsCount }], [{ count: prevAppointmentsCount }]] = await Promise.all([
    sql`SELECT count(*) FROM lead_events e JOIN leads l ON l.id = e.lead_id WHERE l.account_id = ${id} AND e.event = 'call_booked' AND e.date >= ${windowStart} AND e.date <= ${matureToday}`,
    sql`SELECT count(*) FROM lead_events e JOIN leads l ON l.id = e.lead_id WHERE l.account_id = ${id} AND e.event = 'call_booked' AND e.date >= ${prevWindowStart} AND e.date <= ${prevWindowEnd}`
  ]);

  const curReplyRate = rateOf(windowSends.filter(a => a.replied).length, windowSends.length);
  const curPrr = rateOf(windowSends.filter(a => a.positive).length, windowSends.length);
  const prevReplyRate = rateOf(prevWindowSends.filter(a => a.replied).length, prevWindowSends.length);
  const prevPrr = rateOf(prevWindowSends.filter(a => a.positive).length, prevWindowSends.length);

  const stats = {
    sends: windowSends.length, sendsDelta: windowSends.length - prevWindowSends.length,
    replyRate: curReplyRate, replyRateDelta: deltaPts(curReplyRate, prevReplyRate),
    prr: curPrr, prrDelta: deltaPts(curPrr, prevPrr),
    appointmentsSet: Number(appointmentsCount), appointmentsSetDelta: Number(appointmentsCount) - Number(prevAppointmentsCount)
  };

  // Weekly reply rate + this account's own early baseline (its first 4
  // calendar weeks) as a dashed reference — a line sliding under it is the
  // warning sign the mockup calls out. Anchored to the maturity cutoff, not
  // today — otherwise the line's own last week or two would always dip
  // toward zero as a rendering artifact, not a real signal.
  const weeklySeries = weeklyReplyRateSeries(sends, weeks, matureToday);
  const baselineEnd = todayStr(new Date(new Date(sends[0].date + 'T00:00:00').getTime() + 27 * 86400000));
  const baselineSends = sends.filter(a => a.date <= baselineEnd);
  const earlyBaselineRate = rateOf(baselineSends.filter(a => a.replied).length, baselineSends.length);

  // Weekly sends vs. this account's timing sequence's plateau daily limit
  // (its eventual steady-state cap, not day 1's ramp value) — approximate,
  // ignores rest days/pacing blocks, same as every other "implied cap" this
  // tool already shows elsewhere. Unlike weeklySeries above, this is pure
  // send volume with no reply judgment involved, so it's anchored to today
  // — Finn watching whether an account is actually sending right now
  // shouldn't be looking at data that's deliberately 2 weeks stale.
  let weeklyCap = null;
  if (account.timing_sequence_id) {
    const [plateau] = await sql`SELECT daily_limit FROM timing_sequence_ramp_days WHERE sequence_id = ${account.timing_sequence_id} AND workspace_id = ${workspaceId} ORDER BY day_number DESC LIMIT 1`;
    if (plateau) weeklyCap = plateau.daily_limit * 7;
  }
  const weeklySends = weeklyReplyRateSeries(sends, weeks).map(w => ({ weekStart: w.weekStart, sends: w.sends }));

  // Last 14 days, day by day.
  const last14Days = Array.from({ length: 14 }, (_, i) => daysAgoStr(13 - i));
  const last14 = last14Days.map(date => {
    const inDay = sends.filter(a => a.date === date);
    return { date, sends: inDay.length, replies: inDay.filter(a => a.replied).length, replyRate: rateOf(inDay.filter(a => a.replied).length, inDay.length) };
  });

  // Event log: manually-logged blocks/challenges + one synthetic entry
  // marking when this account was added (no historical sequence-change log
  // exists to merge in beyond that).
  const eventLog = [
    ...healthEventRows.map(mapHealthEventRow),
    { id: `account-added-${account.id}`, eventType: 'account_added', note: '', occurredAt: account.created_at }
  ].sort((a, b) => new Date(b.occurredAt) - new Date(a.occurredAt));

  // This account's own best hours, scoped to the same stat-tile window.
  const HOURS = Array.from({ length: 24 }, (_, h) => h);
  const hourBuckets = HOURS.map(h => {
    const inHour = windowSends.filter(a => a.hour === h);
    return { hour: h, sends: inHour.length, replyRate: rateOf(inHour.filter(a => a.replied).length, inHour.length) };
  });

  // Rule-based "what the data says" / "what to do" — built from the trust
  // score's own inputs, not hardcoded copy.
  const whatDataSays = [];
  if (trust.trendReliable && trust.baselineRate !== null && trust.recentRate !== null && trust.recentRate < trust.baselineRate) {
    const pctDown = Math.round((1 - trust.recentRate / trust.baselineRate) * 100);
    whatDataSays.push(`Reply rate is down ${pctDown}% from this account's early baseline — ${trust.baselineRate}% then vs ${trust.recentRate}% now.`);
  }
  if (recentHealthEventCount > 0) {
    whatDataSays.push(`${recentHealthEventCount} block${recentHealthEventCount === 1 ? '' : 's'}/challenge${recentHealthEventCount === 1 ? '' : 's'} in the last 30 days — each one lowers this account's trust ceiling.`);
  }
  const whatToDo = [];
  if (status === 'watch') {
    whatToDo.push(`Cut this account's daily sends for a week or two, then raise the cap again once the reply rate recovers above its baseline.`);
  } else if (status === 'warming_up') {
    whatToDo.push(`Still warming up — not enough history yet to call this healthy or not. Check back after a couple more weeks of sending.`);
  } else {
    whatToDo.push(`Reply rate is holding up against its own baseline — no change needed.`);
  }

  res.json({
    ...base, notEnoughData: false,
    trustScore: trust.score, replyTrendScore: trust.replyTrendScore, blocksScore: trust.blocksScore,
    status, daysSinceFirstSend, weeks, maturityDays: REPLY_MATURITY_DAYS,
    stats, weeklySeries, earlyBaselineRate, weeklySends, weeklyCap,
    last14, eventLog, hourBuckets,
    whatDataSays, whatToDo
  });
}));
function mapHealthEventRow(r) {
  return { id: r.id, eventType: r.event_type, note: r.note, occurredAt: r.occurred_at };
}

const FOLLOWUP_STEP_LABELS = { 1: 'Follow-up 1', 2: 'Follow-up 2', 3: 'Follow-up 3' };
const FOLLOWER_COUNT_BUCKETS = [
  { key: 'under2k', label: 'Under 2K', test: f => f < 2000 },
  { key: '2k5k', label: '2K – 5K', test: f => f >= 2000 && f < 5000 },
  { key: '5k10k', label: '5K – 10K', test: f => f >= 5000 && f < 10000 },
  { key: '10k20k', label: '10K – 20K', test: f => f >= 10000 && f < 20000 },
  { key: '20kplus', label: '20K+', test: f => f >= 20000 }
];
const RECENCY_POSTED_BUCKETS = [
  { key: 'today', label: 'Posted today', test: w => w * 7 < 1 },
  { key: '1-2d', label: '1 – 2 days ago', test: w => w * 7 >= 1 && w * 7 < 3 },
  { key: '3-7d', label: '3 – 7 days ago', test: w => w * 7 >= 3 && w * 7 < 8 },
  { key: 'over1w', label: 'Over a week ago', test: w => w * 7 >= 8 }
];
const REPLY_LATENCY_BUCKETS = [
  { key: 'under1h', label: 'Under 1 hour', test: h => h < 1 },
  { key: '1-6h', label: '1 – 6 hours', test: h => h >= 1 && h < 6 },
  { key: '6-24h', label: '6 – 24 hours', test: h => h >= 6 && h < 24 },
  { key: '1-3d', label: '1 – 3 days', test: h => h >= 24 && h < 72 },
  { key: 'over3d', label: 'Over 3 days', test: h => h >= 72 }
];
const REPLY_SENTIMENT_LABELS = { interested: 'Interested', neutral: 'Neutral / question', not_interested: 'Not interested', out_of_office: 'Out of office' };
// Finn's own reply speed (how long after a lead responded did he move
// their stage), not the lead's — tighter buckets than REPLY_LATENCY_BUCKETS
// above since this is about same-day reply habits, not multi-day lead
// behavior.
const RESPONSE_LAG_BUCKETS = [
  { key: 'under15m', label: 'Under 15 min', test: h => h < 0.25 },
  { key: '15m-1h', label: '15 min – 1 hour', test: h => h >= 0.25 && h < 1 },
  { key: '1-4h', label: '1 – 4 hours', test: h => h >= 1 && h < 4 },
  { key: '4-24h', label: '4 – 24 hours', test: h => h >= 4 && h < 24 },
  { key: 'over24h', label: 'Over 24 hours', test: h => h >= 24 }
];

// Audience & follow-ups tab. "Which message gets the reply" attributes each
// reply-producing lead_events row in the period to the latest follow-up
// step sent at-or-before it, or the opener if none — the tool has no literal
// per-message reply link, so this is a best-guess chronological attribution
// (same caveat as the Opener A/B tab's own scope note). Reply-latency
// buckets are only as precise as the underlying timestamps: real to the
// minute for opener-attributed replies, midnight-anchored for follow-up-
// attributed ones (follow-up sends only ever recorded a date, never a time).
app.get('/api/analytics/audience', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const platform = ['instagram', 'linkedin', 'threads'].includes(req.query.platform) ? req.query.platform : 'all';
  const range = req.query.range || 'month';
  const today = new Date(todayStr() + 'T00:00:00');
  const platformLeadClause = platform === 'all' ? sql`` : sql`AND l.platform = ${platform}`;

  const attributedSends = await loadReplyAttributedSends(workspaceId, platform);
  const { currentStart, currentEnd } = resolveAnalyticsRange(range, today, attributedSends);
  const windowSends = attributedSends.filter(a => a.date >= currentStart && a.date <= currentEnd);
  const totalSends = windowSends.length;

  const { totalReplies, messageBuckets, repliesFromFollowups, latencyHours } = await loadReplyAttributionForPeriod(workspaceId, platform, currentStart, currentEnd);

  // "Which message gets the reply" is deliberately lifetime/cumulative, not
  // scoped to the range tabs — same reasoning as the existing Opener A/B
  // tab. A follow-up sent near the end of one period often isn't replied to
  // until the next, so matching a period's follow-up *sends* against that
  // same period's reply *events* would compare two different cohorts (and
  // can show a rate over 100% on a quiet period, confirmed while testing
  // this against real data) — this sidesteps it by never slicing by period
  // in the first place.
  const [allTimeAttributionRows, followupSendCounts] = await Promise.all([
    sql`
      SELECT
        (SELECT fs.step FROM followup_sends fs WHERE fs.lead_id = e.lead_id AND fs.date <= e.date ORDER BY fs.step DESC LIMIT 1) AS attributed_step
      FROM lead_events e
      JOIN leads l ON l.id = e.lead_id
      WHERE e.workspace_id = ${workspaceId} AND e.event IN ('positive_reply', 'dead', 'reply')
        ${platformLeadClause}
    `,
    sql`
      SELECT fs.step, count(*) FROM followup_sends fs JOIN leads l ON l.id = fs.lead_id
      WHERE fs.workspace_id = ${workspaceId}
      ${platformLeadClause}
      GROUP BY fs.step
    `
  ]);
  const [{ count: allTimeOpenerSends }] = await sql`SELECT count(*) FROM outreaches o WHERE o.workspace_id = ${workspaceId} AND o.status = 'sent' ${platform === 'all' ? sql`` : sql`AND o.platform = ${platform}`}`;
  const allTimeMessageBuckets = { opener: 0, 1: 0, 2: 0, 3: 0 };
  allTimeAttributionRows.forEach(r => {
    const step = r.attributed_step !== null ? Math.min(3, Number(r.attributed_step)) : null;
    if (step === null) allTimeMessageBuckets.opener++; else allTimeMessageBuckets[step]++;
  });
  const followupSentByStep = {};
  followupSendCounts.forEach(r => { followupSentByStep[r.step] = Number(r.count); });

  const whichMessage = [
    { key: 'opener', label: 'Opener', sends: Number(allTimeOpenerSends), replies: allTimeMessageBuckets.opener, replyRate: rateOf(allTimeMessageBuckets.opener, Number(allTimeOpenerSends)) },
    ...[1, 2, 3].map(step => ({
      key: `followup${step}`, label: FOLLOWUP_STEP_LABELS[step],
      sends: followupSentByStep[step] || 0, replies: allTimeMessageBuckets[step],
      replyRate: rateOf(allTimeMessageBuckets[step], followupSentByStep[step] || 0)
    }))
  ];

  const byFollowerCount = FOLLOWER_COUNT_BUCKETS.map(b => {
    const inBucket = windowSends.filter(a => a.followers !== null && b.test(a.followers));
    return { key: b.key, label: b.label, sends: inBucket.length, replyRate: rateOf(inBucket.filter(a => a.replied).length, inBucket.length) };
  });

  const byRecencyPosted = RECENCY_POSTED_BUCKETS.map(b => {
    const inBucket = windowSends.filter(a => a.lastPostWeeks !== null && b.test(a.lastPostWeeks));
    return { key: b.key, label: b.label, sends: inBucket.length, replyRate: rateOf(inBucket.filter(a => a.replied).length, inBucket.length) };
  });

  const totalWithLatency = latencyHours.length;
  const howFastRepliesArrive = REPLY_LATENCY_BUCKETS.map(b => {
    const count = latencyHours.filter(b.test).length;
    return { key: b.key, label: b.label, replies: count, pctOfReplies: rateOf(count, totalWithLatency) };
  });

  const sentimentRows = await sql`
    SELECT e.sentiment, count(*) FROM lead_events e JOIN leads l ON l.id = e.lead_id
    WHERE e.workspace_id = ${workspaceId} AND e.event IN ('positive_reply', 'dead', 'reply')
      AND e.date >= ${currentStart} AND e.date <= ${currentEnd}
      ${platformLeadClause}
    GROUP BY e.sentiment
  `;
  const sentimentCounts = {};
  sentimentRows.forEach(r => { sentimentCounts[r.sentiment || 'untagged'] = Number(r.count); });
  const whatRepliesSay = [
    ...Object.entries(REPLY_SENTIMENT_LABELS).map(([key, label]) => ({ key, label, replies: sentimentCounts[key] || 0, pctOfReplies: rateOf(sentimentCounts[key] || 0, totalReplies) })),
    { key: 'untagged', label: 'Untagged', replies: sentimentCounts.untagged || 0, pctOfReplies: rateOf(sentimentCounts.untagged || 0, totalReplies) }
  ];

  const [[{ count: followupsSentCount }]] = await Promise.all([
    sql`SELECT count(*) FROM followup_sends fs JOIN leads l ON l.id = fs.lead_id WHERE fs.workspace_id = ${workspaceId} AND fs.date >= ${currentStart} AND fs.date <= ${currentEnd} ${platformLeadClause}`
  ]);

  // Finn's own reply speed vs. what happened to the lead afterward —
  // deliberately lifetime/cumulative like whichMessage above, not scoped to
  // the period tabs: a lead that got a fast reply might not book a call for
  // another three weeks, so a period filter would understate outcomes for
  // anything recent. Only covers replies with a manually-logged
  // responded_at (see PATCH /api/leads/:id) — older replies have none, same
  // "untagged" gap the sentiment chart already has.
  const responseRows = await sql`
    SELECT e.created_at AS recorded_at, e.responded_at, l.stage, l.ever_call_booked
    FROM lead_events e JOIN leads l ON l.id = e.lead_id
    WHERE e.workspace_id = ${workspaceId} AND e.event = 'positive_reply' AND e.responded_at IS NOT NULL
      ${platformLeadClause}
  `;
  const responseSpeedRows = responseRows.map(r => ({
    lagHours: Math.max(0, (new Date(r.recorded_at) - new Date(r.responded_at)) / 3600000),
    // "Progressed" = reached any of the three destinations Finn cares about
    // — still sitting in phase2 (or gone dead/cant_message) counts as none.
    destination: r.ever_call_booked ? 'call_booked' : r.stage === 'in_conversation' ? 'in_conversation' : r.stage === 'phase3' ? 'phase3' : null
  }));
  const responseSpeedVsOutcome = RESPONSE_LAG_BUCKETS.map(b => {
    const inBucket = responseSpeedRows.filter(r => b.test(r.lagHours));
    const n = inBucket.length;
    const progressed = inBucket.filter(r => r.destination).length;
    return {
      key: b.key, label: b.label, replies: n, progressedPct: rateOf(progressed, n),
      phase3: inBucket.filter(r => r.destination === 'phase3').length,
      inConversation: inBucket.filter(r => r.destination === 'in_conversation').length,
      callBooked: inBucket.filter(r => r.destination === 'call_booked').length
    };
  });

  res.json({
    range, totalSends, totalReplies, followupsSent: Number(followupsSentCount),
    repliesFromFollowupsPct: rateOf(repliesFromFollowups, totalReplies),
    repliesWithin24hPct: rateOf(latencyHours.filter(h => h < 24).length, totalWithLatency),
    whichMessage, byFollowerCount, byRecencyPosted, howFastRepliesArrive, whatRepliesSay, responseSpeedVsOutcome
  });
}));

// ---------- LEADS ----------

// Wraps an async route handler so a thrown/rejected error becomes a JSON
// error response instead of hanging the request or falling through to
// Express's default HTML error page (which the frontend can't parse).
function asyncRoute(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (e) {
      console.error(`${req.method} ${req.path} failed:`, e);
      res.status(500).json({ error: e.message || 'Something went wrong on the server.' });
    }
  };
}

const MAX_BULK_BATCH = 2000;
const MAX_NEXT_COUNT = 500;

function mapLeadRow(r) {
  return {
    id: r.id,
    platform: r.platform,
    profileUrl: r.profile_url,
    username: r.username,
    fullName: r.full_name,
    bio: r.bio,
    headline: r.headline,
    followers: r.followers,
    country: r.country,
    stage: r.stage,
    notes: r.notes,
    phaseStep: r.phase_step,
    phaseStartedAt: r.phase_started_at,
    stageChangedAt: r.stage_changed_at,
    everPositiveReply: r.ever_positive_reply,
    everCallBooked: r.ever_call_booked,
    everReply: r.ever_reply,
    sendRegistered: r.send_registered,
    accountId: r.account_id,
    openerId: r.opener_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    personalizedVideoUrl: r.personalized_video_url,
    personalizedVideoStatus: r.personalized_video_status,
    personalizedVideoError: r.personalized_video_error,
    personalizedVideoName: r.personalized_video_name,
    followupVideoUrl: r.followup_video_url,
    followupVideoStatus: r.followup_video_status,
    followupVideoError: r.followup_video_error,
    followupVideoName: r.followup_video_name
  };
}

async function loadLeads(workspaceId) {
  const rows = await sql`SELECT * FROM leads WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL ORDER BY seq ASC`;
  return rows.map(mapLeadRow);
}

// ---------- LEAD STAGES ----------
// The 11 default stages, in canonical order. These keys are load-bearing
// elsewhere (FOLLOWUP_STAGES below, the dead/engaged/connection_sent event
// logic, the phase1/2/3 SQL CASE statements) — customizing a stage here
// only ever touches its label/color/registration flags, never its key, so
// none of that logic needs to know this table exists. A row in lead_stages
// for one of these keys is an override (present only once a workspace has
// renamed/recolored/reflagged it);
// a row whose key isn't in this list is a genuinely custom stage, with
// no automation attached, freely addable/renamable/deletable.
// registerSend/registerReply/registerPositiveReply/registerCallBooked are
// the defaults for a never-customized system stage — once a workspace
// touches a stage's checkboxes (even just by opening the edit popover and
// saving), its lead_stages override row stores these explicitly, and the
// override takes over. phase1 (and everything downstream of it) defaults
// registerSend:true so manually dragging a lead there off the back of an
// outside-the-tool send credits it — the real session flow is immune to
// double-counting because POST /api/outreach already flips a lead's own
// send_registered flag the moment a real send happens, before the
// matching stage-PATCH to phase1 even runs (see both routes below).
const SYSTEM_STAGE_DEFAULTS = [
  { key: 'new', label: 'New', color: '#D1CDC7', platforms: ['instagram', 'linkedin', 'threads'] },
  // Client-account workspaces only (see loadEffectiveStages below) — a
  // holding stage between import and "actually ready to send to", so a
  // batch of freshly imported leads can be manually triaged (the
  // qualifying session, public/app.js SIMPLE_SESSION_CONFIG.qualify)
  // before any real outreach session can reach them. No registerSend/etc.
  // flags — it's a pre-send gate, not a send-tracking stage.
  { key: 'qualified', label: 'Qualified', color: '#2F6B3A', platforms: ['instagram', 'linkedin', 'threads'], clientOnly: true },
  { key: 'engaged', label: 'Engaged', color: '#696969', platforms: ['linkedin'] },
  { key: 'connection_sent', label: 'Connection sent', color: '#262627', platforms: ['linkedin'] },
  { key: 'phase1', label: 'Phase 1', color: '#A39C8E', platforms: ['instagram', 'linkedin', 'threads'], registerSend: true },
  { key: 'phase2', label: 'Phase 2', color: '#696969', platforms: ['instagram', 'linkedin', 'threads'], registerSend: true, registerPositiveReply: true },
  { key: 'phase3', label: 'Phase 3', color: '#430074', platforms: ['instagram', 'linkedin', 'threads'], registerSend: true, registerPositiveReply: true },
  { key: 'in_conversation', label: 'In conversation', color: '#9A3A0A', platforms: ['instagram', 'linkedin', 'threads'], registerSend: true, registerPositiveReply: true },
  { key: 'call_booked', label: 'Call booked', color: '#141413', platforms: ['instagram', 'linkedin', 'threads'], registerSend: true, registerPositiveReply: true, registerCallBooked: true },
  { key: 'dead', label: 'Dead', color: '#ff3131', platforms: ['instagram', 'linkedin', 'threads'], registerSend: true },
  { key: 'dead_after_reply', label: 'Dead after conversation', color: '#B5453A', platforms: ['instagram', 'linkedin', 'threads'], registerSend: true, registerPositiveReply: true },
  { key: 'cant_message', label: "Can't receive messages", color: '#E8E2DA', platforms: ['instagram', 'linkedin', 'threads'] }
];
const SYSTEM_STAGE_KEYS = SYSTEM_STAGE_DEFAULTS.map(s => s.key);
const STAGE_FLAG_COLUMNS = {
  registerSend: 'register_send',
  registerReply: 'register_reply',
  registerPositiveReply: 'register_positive_reply',
  registerCallBooked: 'register_call_booked'
};

// Cheap, single-column lookup — used anywhere a route needs to know
// whether "available to send" means the qualifying gate is in play
// (see the qualified stage above and its call sites below).
async function isClientWorkspace(workspaceId) {
  const [row] = await sql`SELECT is_client_account FROM workspaces WHERE id = ${workspaceId}`;
  return !!(row && row.is_client_account);
}

// Merges SYSTEM_STAGE_DEFAULTS with this workspace's override/custom rows
// into one ordered, effective stage list — the single source of truth
// used by GET /api/lead-stages and by /api/home's stageCounts below.
async function loadEffectiveStages(workspaceId) {
  const [rows, isClient] = await Promise.all([
    sql`SELECT * FROM lead_stages WHERE workspace_id = ${workspaceId} AND archived_at IS NULL ORDER BY created_at ASC`,
    isClientWorkspace(workspaceId)
  ]);
  const overridesByKey = {};
  const customRows = [];
  rows.forEach(r => {
    if (SYSTEM_STAGE_KEYS.includes(r.stage_key)) overridesByKey[r.stage_key] = r;
    else customRows.push(r);
  });
  const systemStages = SYSTEM_STAGE_DEFAULTS.filter(d => !d.clientOnly || isClient).map(d => {
    const o = overridesByKey[d.key];
    const flags = {};
    // A new boolean column reads NULL on every override row saved before
    // this feature existed — that NULL means "never explicitly set", so it
    // falls back to the system default rather than silently reading as
    // false and erasing e.g. call_booked's existing registerCallBooked:true.
    Object.entries(STAGE_FLAG_COLUMNS).forEach(([flagKey, column]) => {
      const overrideValue = o ? o[column] : null;
      flags[flagKey] = overrideValue != null ? overrideValue : !!d[flagKey];
    });
    return { key: d.key, label: o ? o.label : d.label, color: o ? o.color : d.color, isSystem: true, platforms: d.platforms, ...flags };
  });
  const customStages = customRows.map(r => ({
    key: r.stage_key, label: r.label, color: r.color, isSystem: false, platforms: ['instagram', 'linkedin', 'threads'],
    registerSend: !!r.register_send, registerReply: !!r.register_reply,
    registerPositiveReply: !!r.register_positive_reply, registerCallBooked: !!r.register_call_booked
  }));
  return [...systemStages, ...customStages];
}

app.get('/api/lead-stages', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const stages = await loadEffectiveStages(workspaceId);
  res.json({ stages });
}));

app.post('/api/lead-stages', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const label = String(req.body.label || '').trim();
  const color = String(req.body.color || '').trim();
  if (!label) return res.status(400).json({ error: 'Name is required.' });
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) return res.status(400).json({ error: 'A valid color is required.' });
  const id = crypto.randomUUID();
  const registerSend = !!req.body.registerSend;
  const registerReply = !!req.body.registerReply;
  const registerPositiveReply = !!req.body.registerPositiveReply;
  const registerCallBooked = !!req.body.registerCallBooked;
  await sql`
    INSERT INTO lead_stages (id, workspace_id, stage_key, label, color, register_send, register_reply, register_positive_reply, register_call_booked)
    VALUES (${id}, ${workspaceId}, ${id}, ${label}, ${color}, ${registerSend}, ${registerReply}, ${registerPositiveReply}, ${registerCallBooked})
  `;
  res.json({ ok: true, key: id });
}));

app.patch('/api/lead-stages/:key', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const label = String(req.body.label || '').trim();
  const color = String(req.body.color || '').trim();
  if (!label) return res.status(400).json({ error: 'Name is required.' });
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) return res.status(400).json({ error: 'A valid color is required.' });
  const key = req.params.key;
  const registerSend = !!req.body.registerSend;
  const registerReply = !!req.body.registerReply;
  const registerPositiveReply = !!req.body.registerPositiveReply;
  const registerCallBooked = !!req.body.registerCallBooked;
  await sql`
    INSERT INTO lead_stages (id, workspace_id, stage_key, label, color, register_send, register_reply, register_positive_reply, register_call_booked)
    VALUES (${crypto.randomUUID()}, ${workspaceId}, ${key}, ${label}, ${color}, ${registerSend}, ${registerReply}, ${registerPositiveReply}, ${registerCallBooked})
    ON CONFLICT (workspace_id, stage_key) DO UPDATE SET
      label = ${label}, color = ${color}, register_send = ${registerSend}, register_reply = ${registerReply},
      register_positive_reply = ${registerPositiveReply}, register_call_booked = ${registerCallBooked}
  `;
  res.json({ ok: true });
}));

app.delete('/api/lead-stages/:key', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const key = req.params.key;
  if (SYSTEM_STAGE_KEYS.includes(key)) return res.status(400).json({ error: "System stages can't be deleted." });
  const [{ count }] = await sql`SELECT count(*)::int AS count FROM leads WHERE workspace_id = ${workspaceId} AND stage = ${key} AND deleted_at IS NULL`;
  if (count > 0) {
    await sql`UPDATE leads SET stage = 'new' WHERE workspace_id = ${workspaceId} AND stage = ${key} AND deleted_at IS NULL`;
  }
  await sql`UPDATE lead_stages SET archived_at = now() WHERE workspace_id = ${workspaceId} AND stage_key = ${key}`;
  res.json({ ok: true, reassignedCount: count });
}));

// The full recognized-country list, for the leads page's country filter —
// every value normalizeCountry can produce, so every real country is always
// offered there even before any lead actually uses it. The page merges
// this with whatever (possibly unrecognized) country strings its own
// leads already have.
app.get('/api/countries', asyncRoute(async (req, res) => {
  res.json({ countries: CANONICAL_COUNTRIES });
}));

app.get('/api/leads', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const leads = await loadLeads(workspaceId);
  res.json({ leads });
}));

// The outreach queue: the next N leads that haven't been contacted yet, in
// import order. If fewer than `count` come back, that shortfall *is* the
// full remaining supply — no separate count query needed.
// POST (not GET) so a home-session top-up request can pass `excludeIds` —
// the leads already sitting in the current session's queue but not yet
// decided (still `stage = 'new'` in the DB) — without risking a URL-length
// limit on a large session. `count` still works the same as before.
app.post('/api/leads/next', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const body = req.body || {};
  // `|| 15` would treat an explicit count=0 as "unset" and silently hand
  // back 15 leads instead of the Math.max(1, ...) floor doing that job.
  const parsedCount = parseInt(body.count, 10);
  const count = Math.max(1, Math.min(MAX_NEXT_COUNT, Number.isFinite(parsedCount) ? parsedCount : 15));
  const platform = normalizeLeadPlatform(body.platform);
  const excludeIds = Array.isArray(body.excludeIds) ? body.excludeIds.filter(id => typeof id === 'string') : [];
  // Which stage counts as "next up" depends on the caller: a real outreach
  // session (ig_message/li_engagement) wants whatever's sendable — 'new',
  // or 'qualified' once a client workspace's qualifying gate applies — while
  // the qualifying session itself always wants the raw 'new' pool it's
  // triaging. Defaults to 'new' for any caller that doesn't pass it, so
  // nothing but the frontend call sites that actually need to change had to.
  const stage = body.stage === 'qualified' ? 'qualified' : 'new';
  const rows = excludeIds.length > 0
    ? await sql`
        SELECT * FROM leads
        WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL AND stage = ${stage} AND platform = ${platform} AND NOT (id = ANY(${excludeIds}))
        ORDER BY seq ASC
        LIMIT ${count}
      `
    : await sql`
        SELECT * FROM leads
        WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL AND stage = ${stage} AND platform = ${platform}
        ORDER BY seq ASC
        LIMIT ${count}
      `;
  res.json({ leads: rows.map(mapLeadRow) });
}));

// A saved/paused session's queued-but-undecided leads are a point-in-time
// snapshot taken at save time — if the save sits unconsumed for a while
// (a cooldown-paused account the user doesn't get back to for days, an
// abandoned combi leg, etc.) and one of those leads gets legitimately
// contacted in the meantime through a different session or account, the
// stale snapshot has no way of knowing that on its own. Resuming it blind
// would re-present (and risk re-sending to) a lead that's no longer
// actually available. Called right before a resume is applied, so the
// client can drop anything that's moved on from 'new' instead of trusting
// the snapshot outright.
app.post('/api/leads/still-available', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const leadIds = Array.isArray(req.body.leadIds) ? req.body.leadIds.filter(id => typeof id === 'string') : [];
  if (leadIds.length === 0) return res.json({ availableIds: [] });
  // Same 'new'-vs-'qualified' distinction as /api/leads/next above — the
  // caller says which pool this resumed session's leads should still be in.
  const stage = req.body.stage === 'qualified' ? 'qualified' : 'new';
  const rows = await sql`SELECT id FROM leads WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL AND stage = ${stage} AND id = ANY(${leadIds})`;
  res.json({ availableIds: rows.map(r => r.id) });
}));

// Username uniqueness (case-insensitive, among active leads) is enforced by
// the leads_username_unique_active partial index, so ON CONFLICT DO NOTHING
// here covers both "already in the list" and "duplicated within this same
// request" — Postgres resolves conflicts between rows in the same INSERT
// too, not just against rows already on disk.
app.post('/api/leads', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const b = req.body;
  const platform = normalizeLeadPlatform(b.platform);
  // LinkedIn leads have no username concept — a profile URL or full name is
  // the minimum needed instead.
  if (platform === 'linkedin') {
    if (!b.fullName && !b.profileUrl) {
      return res.status(400).json({ error: 'A lead needs at least a full name or profile URL.' });
    }
  } else if (!b.username && !b.profileUrl) {
    return res.status(400).json({ error: 'A lead needs at least a username or profile URL.' });
  }
  const id = crypto.randomUUID();
  const rows = await sql`
    INSERT INTO leads (id, workspace_id, platform, profile_url, username, full_name, bio, headline, followers, country, notes)
    VALUES (${id}, ${workspaceId}, ${platform}, ${sanitizeUrl(b.profileUrl)}, ${b.username || ''}, ${b.fullName || ''}, ${b.bio || ''},
      ${b.headline || ''}, ${toNullableInt(b.followers)}, ${normalizeCountry(b.country)}, ${b.notes || ''})
    ON CONFLICT (workspace_id, lower(username)) WHERE deleted_at IS NULL AND username <> '' DO NOTHING
    RETURNING id
  `;
  if (rows.length === 0 && b.username) {
    return res.status(409).json({ error: `A lead with username @${b.username} is already in your list.` });
  }
  res.json({ ok: true, id });
}));

app.post('/api/leads/bulk', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  // One platform per import batch — the CSV mapping modal picks it up front.
  const platform = normalizeLeadPlatform(req.body.platform);
  // Rows with nothing usable to identify them (e.g. a trailing blank line in
  // a CSV) are dropped rather than sent to the DB — an empty lead is never
  // useful and previously could be inserted with no validation. LinkedIn
  // leads have no username, so full name stands in for that check.
  const leads = (Array.isArray(req.body.leads) ? req.body.leads : [])
    .filter(l => (platform === 'linkedin' ? (l.fullName || l.profileUrl) : (l.username || l.profileUrl)));
  if (leads.length === 0) return res.json({ ok: true, inserted: 0, duplicates: 0 });
  if (leads.length > MAX_BULK_BATCH) {
    return res.status(400).json({ error: `Batch too large (${leads.length} rows) — send at most ${MAX_BULK_BATCH} at a time.` });
  }

  const ids = leads.map(() => crypto.randomUUID());
  const workspaceIds = leads.map(() => workspaceId);
  const platforms = leads.map(() => platform);
  const profileUrls = leads.map(l => sanitizeUrl(l.profileUrl));
  const usernames = leads.map(l => l.username || '');
  const fullNames = leads.map(l => l.fullName || '');
  const bios = leads.map(l => l.bio || '');
  const headlines = leads.map(l => l.headline || '');
  const followersArr = leads.map(l => toNullableInt(l.followers));
  const countriesArr = leads.map(l => normalizeCountry(l.country));

  const rows = await sql`
    INSERT INTO leads (id, workspace_id, platform, profile_url, username, full_name, bio, headline, followers, country)
    SELECT * FROM unnest(${ids}::uuid[], ${workspaceIds}::uuid[], ${platforms}::text[], ${profileUrls}::text[], ${usernames}::text[], ${fullNames}::text[], ${bios}::text[], ${headlines}::text[], ${followersArr}::integer[], ${countriesArr}::text[])
    ON CONFLICT (workspace_id, lower(username)) WHERE deleted_at IS NULL AND username <> '' DO NOTHING
    RETURNING id
  `;
  res.json({ ok: true, inserted: rows.length, duplicates: leads.length - rows.length });
}));

// Partial update — only columns actually present in the request body are
// touched, so a caller that only wants to flip `stage` (or just `notes`)
// can't accidentally blank out the rest of the lead.
const LEAD_PATCH_FIELDS = {
  profileUrl: 'profile_url',
  username: 'username',
  fullName: 'full_name',
  bio: 'bio',
  headline: 'headline',
  followers: 'followers',
  country: 'country',
  stage: 'stage',
  notes: 'notes',
  accountId: 'account_id',
  openerId: 'opener_id'
};

const FOLLOWUP_STAGES = ['phase1', 'phase2', 'phase3'];
// "Positive reply"/"call booked" credit used to be hardcoded here as fixed
// stage-name lists — phase2/phase3/call_booked/in_conversation/
// dead_after_reply for positive replies, call_booked alone for bookings.
// They're now each stage's own registerPositiveReply/registerCallBooked
// flag (see SYSTEM_STAGE_DEFAULTS and PATCH /api/lead-stages/:key) with
// those exact same stages flagged true by default, so nothing changes
// unless a workspace edits a stage's checkboxes. in_conversation still
// defaults true deliberately — an active conversation is a reply, it's
// just deliberately outside FOLLOWUP_STAGES so it stops the automated
// follow-up clock instead of nagging someone you're already talking to.
// dead_after_reply defaults true too — moving from in_conversation/phase2/
// phase3/call_booked into it (a booked call or conversation that fell
// through) shouldn't erase credit for something that genuinely happened.

app.patch('/api/leads/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const { id } = req.params;
  const b = req.body;
  const sets = [];
  const params = [];
  let i = 1;
  // Optional, only meaningful alongside a 'stage' move that fires a
  // reply/positive_reply event below — anything else is silently ignored
  // rather than rejected, same as every other stray body field here.
  const VALID_SENTIMENTS = ['interested', 'neutral', 'not_interested', 'out_of_office'];
  const sentiment = VALID_SENTIMENTS.includes(b.sentiment) ? b.sentiment : null;
  // Same deal — exactly when the lead actually replied (Finn types this in
  // manually, there's no DM API), compared later against the lead_events
  // row's own created_at (when this PATCH recorded it) to get his reply
  // latency. Invalid/missing silently becomes null rather than rejecting
  // the request.
  const respondedAtParsed = b.respondedAt ? new Date(b.respondedAt) : null;
  const respondedAt = respondedAtParsed && !isNaN(respondedAtParsed.getTime()) ? respondedAtParsed : null;

  // A stage change into a follow-up phase resets that phase's clock (fresh
  // day-0) and logs a dated event so period-based analytics (Positive
  // Replies, Appointments Set) can be computed later. These only count a
  // lead while it's *currently* sitting in a stage that implies the
  // milestone — moving it back out (e.g. undoing an accidental stage click)
  // deletes the event and un-flags it, so it stops counting immediately,
  // even retroactively for past date ranges. Re-entering later logs a fresh
  // dated event rather than silently no-op'ing.
  if (Object.prototype.hasOwnProperty.call(b, 'stage')) {
    const [current] = await sql`SELECT stage, ever_positive_reply, ever_call_booked, ever_reply, send_registered, personalized_video_url, followup_video_url, account_id, platform, username, profile_url, full_name, bio, followers FROM leads WHERE id = ${id} AND workspace_id = ${workspaceId} AND deleted_at IS NULL`;
    if (current && current.stage !== b.stage) {
      const effectiveStages = await loadEffectiveStages(workspaceId);
      const stageByKey = {};
      effectiveStages.forEach(s => { stageByKey[s.key] = s; });
      const targetInfo = stageByKey[b.stage];
      const currentInfo = stageByKey[current.stage];

      // A manual stage move into a "register as send" stage credits exactly
      // one outreach — for a lead the user actually contacted outside the
      // tool but still wants reflected in Analytics. Checked (and the
      // account resolved/validated) *before* any other side effect below
      // runs, so a rejected request — missing account, unknown account —
      // leaves nothing half-applied. A lead that already went through a
      // real session is immune to double-counting: POST /api/outreach
      // already flips send_registered the moment a real send happens,
      // before the matching stage-PATCH to phase1 (which also defaults
      // registerSend:true) even runs. LinkedIn has no account system to
      // attribute a manual send to, so it's skipped there regardless of
      // the flag.
      const needsSendRegistration = !!(targetInfo && targetInfo.registerSend) && !current.send_registered && IG_LIKE_PLATFORMS.includes(current.platform);
      let sendAccountId = null;
      if (needsSendRegistration) {
        sendAccountId = b.accountId || current.account_id;
        if (!sendAccountId) {
          return res.status(400).json({ error: 'ACCOUNT_REQUIRED' });
        }
        const [account] = await sql`SELECT id FROM ig_accounts WHERE id = ${sendAccountId} AND workspace_id = ${workspaceId}`;
        if (!account) return res.status(400).json({ error: 'That account could not be found.' });
      }

      // General "when did this lead's stage last change" — unlike
      // phase_started_at (only reset for phase1/2/3/engaged, for follow-up
      // due-date scheduling) this fires for every stage transition, so the
      // Leads page can show it for any stage, not just the ones with a
      // day-offset sequence behind them.
      sets.push('stage_changed_at = now()');
      if (FOLLOWUP_STAGES.includes(b.stage)) {
        sets.push(`phase_step = $${i++}`); params.push(0);
        sets.push('phase_started_at = now()');
        // Freezes how many steps this phase's sequence has *right now* as
        // this lead's ceiling (see every "due" query's phase_step_cap check
        // below) — so adding a new step to the sequence later only ever
        // applies to leads who enter this phase after that point, never
        // retroactively sweeping up leads already sitting here (or past it).
        const phaseNum = Number(b.stage.slice(-1));
        let stepCap;
        if (current.platform === 'linkedin') {
          const [{ count }] = await sql`SELECT count(*)::int AS count FROM followup_templates WHERE workspace_id = ${workspaceId} AND platform = 'linkedin' AND phase = ${phaseNum}`;
          stepCap = count;
        } else {
          const defaultSeqId = await getDefaultMessageSequenceId(workspaceId);
          let sequenceId = defaultSeqId;
          // This same PATCH may be assigning the account for the first time
          // (the normal flow when a lead first enters phase1) — current.account_id
          // is the pre-update value, so b.accountId (the one about to be set)
          // must be checked first or the cap is computed against the wrong
          // (or no) account, same as sendAccountId above.
          const effectiveAccountId = b.accountId || current.account_id;
          if (effectiveAccountId) {
            const [acct] = await sql`SELECT message_sequence_id FROM ig_accounts WHERE id = ${effectiveAccountId}`;
            if (acct && acct.message_sequence_id) sequenceId = acct.message_sequence_id;
          }
          const [{ count }] = await sql`SELECT count(*)::int AS count FROM message_sequence_followups WHERE sequence_id = ${sequenceId} AND phase = ${phaseNum}`;
          stepCap = count;
        }
        sets.push(`phase_step_cap = $${i++}`); params.push(stepCap);
      }
      // LinkedIn-only: 'engaged' needs its own fresh clock too (read by the
      // connection-request due query below) — it isn't a follow-up phase, so
      // it doesn't get phase_step reset along with it.
      if (b.stage === 'engaged') {
        sets.push('phase_started_at = now()');
      }
      // The video is done being useful once the lead leaves active-outreach
      // limbo — either it's already been sent (entering a follow-up phase),
      // it never can be (can't receive messages), or they've already
      // replied and moved past needing it (in conversation). Clean it up
      // rather than let it sit in Blob's 5GB free tier forever.
      // Awaited: fire-and-forget here risked the function freezing/recycling
      // right after the response was sent, before the delete fetch actually
      // completed — confirmed happening in testing on /api/leads/delete.
      if ((FOLLOWUP_STAGES.includes(b.stage) || b.stage === 'cant_message' || b.stage === 'in_conversation') && current.personalized_video_url) {
        await deleteVideoBlobs([current.personalized_video_url]);
        sets.push('personalized_video_url = NULL', 'personalized_video_status = NULL', 'personalized_video_name = NULL');
      }
      // The phase-1 follow-up video (a separate clip/lifetime from the one
      // above — see render-followup-video) is only ever useful while the
      // lead is still sitting in phase1 waiting to send step 1. Leaving
      // phase1 for any reason without having sent it (moved straight to
      // phase2, dead, in_conversation, call_booked, cant_message, or back to
      // new) means it never will be — clean it up the same way. The "it got
      // sent" case is handled separately in POST
      // /api/leads/:id/followup-sent, which clears it once step 1 actually
      // goes out rather than waiting for a later stage change.
      if (current.stage === 'phase1' && b.stage !== 'phase1' && current.followup_video_url) {
        await deleteVideoBlobs([current.followup_video_url]);
        sets.push('followup_video_url = NULL', 'followup_video_status = NULL', 'followup_video_name = NULL');
      }
      const today = todayStr();
      // registerPositiveReply/registerCallBooked are per-stage flags now
      // (editable from the stage's edit popover — see PATCH
      // /api/lead-stages/:key), not the hardcoded POSITIVE_REPLY_STAGES/
      // call_booked checks this used to be. Every system stage's flag
      // defaults to exactly what those hardcoded checks used to do, so a
      // workspace that's never touched a stage's checkboxes sees no change.
      const enteringPositive = !!(targetInfo && targetInfo.registerPositiveReply);
      const leavingPositive = !!(currentInfo && currentInfo.registerPositiveReply) && !enteringPositive;

      // ON CONFLICT DO NOTHING against the (lead_id, event) unique index
      // below is the real guarantee that a lead can never rack up more than
      // one positive_reply/call_booked/dead row — the `!current.ever_*`
      // checks are just there to skip a redundant no-op UPDATE, not to be
      // the only thing standing between here and a double-counted lead
      // (e.g. two in-flight PATCHes racing each other would both pass a
      // flag check based on stale data; they can't both pass the DB).
      if (enteringPositive && !current.ever_positive_reply) {
        sets.push('ever_positive_reply = true');
        await sql`INSERT INTO lead_events (id, workspace_id, lead_id, event, date, sentiment, responded_at) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${id},'positive_reply', ${today}, ${sentiment}, ${respondedAt}) ON CONFLICT (lead_id, event) DO NOTHING`;
      }
      if (leavingPositive) {
        sets.push('ever_positive_reply = false');
        await sql`DELETE FROM lead_events WHERE lead_id = ${id} AND event = 'positive_reply'`;
      }

      const enteringCallBooked = !!(targetInfo && targetInfo.registerCallBooked);
      if (enteringCallBooked && !current.ever_call_booked) {
        sets.push('ever_call_booked = true');
        await sql`INSERT INTO lead_events (id, workspace_id, lead_id, event, date) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${id},'call_booked', ${today}) ON CONFLICT (lead_id, event) DO NOTHING`;
      }
      // dead_after_reply excluded for the same reason it's in
      // POSITIVE_REPLY_STAGES above — a booked call that fell through
      // afterward still genuinely happened.
      if (!!(currentInfo && currentInfo.registerCallBooked) && !enteringCallBooked && b.stage !== 'dead_after_reply') {
        sets.push('ever_call_booked = false');
        await sql`DELETE FROM lead_events WHERE lead_id = ${id} AND event = 'call_booked'`;
      }

      // Generic "register as reply" — same enter/leave idempotency as
      // positive_reply above, just its own independent event/flag so it
      // never double-fires alongside the existing (untouched) dead-event
      // handling right below.
      const enteringReply = !!(targetInfo && targetInfo.registerReply);
      const leavingReply = !!(currentInfo && currentInfo.registerReply) && !enteringReply;
      if (enteringReply && !current.ever_reply) {
        sets.push('ever_reply = true');
        await sql`INSERT INTO lead_events (id, workspace_id, lead_id, event, date, sentiment, responded_at) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${id},'reply', ${today}, ${sentiment}, ${respondedAt}) ON CONFLICT (lead_id, event) DO NOTHING`;
      }
      if (leavingReply) {
        sets.push('ever_reply = false');
        await sql`DELETE FROM lead_events WHERE lead_id = ${id} AND event = 'reply'`;
      }

      // 'Replies' = Positive Replies + Dead (a "no" is still a reply) — so
      // 'dead' needs the same enter/leave symmetry as the positive-reply
      // stages above, or un-deading a lead (e.g. undoing a misclick) leaves
      // it permanently stuck counting as a reply forever.
      if (b.stage === 'dead') {
        await sql`INSERT INTO lead_events (id, workspace_id, lead_id, event, date) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${id},'dead', ${today}) ON CONFLICT (lead_id, event) DO NOTHING`;
      }
      if (current.stage === 'dead' && b.stage !== 'dead') {
        await sql`DELETE FROM lead_events WHERE lead_id = ${id} AND event = 'dead'`;
      }

      // LinkedIn funnel milestones. Unlike positive_reply/dead/call_booked
      // above (which describe a lead's *current* status and should stop
      // counting the moment a lead leaves every stage that implies them),
      // engaged/connection_sent/connection_accepted are one-time passages
      // through the funnel — a lead that gets engaged, has a connection
      // request sent, and then moves on to phase1 is still, historically,
      // "a lead whose connection request was sent". Deleting on every
      // departure (matching the pattern above) would erase that the instant
      // the lead progresses, making connectionsSent/connectionsAccepted
      // collapse into just "currently sitting in that stage" and the
      // acceptance rate impossible to compute. So the delete side here is
      // deliberately narrow: only the exact reverse transition (an explicit
      // undo of the last stage move) un-counts it, not any forward move.
      if (b.stage === 'engaged') {
        await sql`INSERT INTO lead_events (id, workspace_id, lead_id, event, date) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${id},'engaged', ${today}) ON CONFLICT (lead_id, event) DO NOTHING`;
      }
      if (current.stage === 'engaged' && b.stage === 'new') {
        await sql`DELETE FROM lead_events WHERE lead_id = ${id} AND event = 'engaged'`;
      }
      if (b.stage === 'connection_sent') {
        await sql`INSERT INTO lead_events (id, workspace_id, lead_id, event, date) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${id},'connection_sent', ${today}) ON CONFLICT (lead_id, event) DO NOTHING`;
      }
      if (current.stage === 'connection_sent' && b.stage === 'engaged') {
        await sql`DELETE FROM lead_events WHERE lead_id = ${id} AND event = 'connection_sent'`;
      }
      // "Accepted" can't be detected automatically (see /api/linkedin —
      // there's no notification for this step) — starting a phase1 message
      // session on a connection_sent lead and getting a "sent" decision out
      // of it *is* the acceptance signal, so this fires on exactly that
      // transition rather than a separate button.
      if (current.stage === 'connection_sent' && b.stage === 'phase1') {
        await sql`INSERT INTO lead_events (id, workspace_id, lead_id, event, date) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${id},'connection_accepted', ${today}) ON CONFLICT (lead_id, event) DO NOTHING`;
      }
      if (current.stage === 'phase1' && b.stage === 'connection_sent') {
        await sql`DELETE FROM lead_events WHERE lead_id = ${id} AND event = 'connection_accepted'`;
      }

      if (needsSendRegistration) {
        await sql`
          INSERT INTO outreaches (id, workspace_id, date, created_at, platform, account_id, username, profile_url, full_name, bio, followers, template, message, status)
          VALUES (${crypto.randomUUID()}, ${workspaceId}, ${today}, ${new Date().toISOString()}, ${current.platform}, ${sendAccountId}, ${current.username || ''}, ${current.profile_url || ''}, ${current.full_name || ''}, ${current.bio || ''}, ${current.followers}, '', 'Registered manually from a stage change', 'sent')
        `;
        sets.push('send_registered = true');
      }
    }
  }

  for (const [key, column] of Object.entries(LEAD_PATCH_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) continue;
    let value = b[key];
    if (key === 'followers') value = toNullableInt(value);
    if (key === 'country') value = normalizeCountry(value);
    if (key === 'profileUrl') value = sanitizeUrl(value);
    sets.push(`${column} = $${i++}`);
    params.push(value);
  }

  if (sets.length === 0) return res.json({ ok: true });
  sets.push('updated_at = now()');
  params.push(id);
  params.push(workspaceId);

  try {
    await sql.query(`UPDATE leads SET ${sets.join(', ')} WHERE id = $${i} AND workspace_id = $${i + 1} AND deleted_at IS NULL`, params);
  } catch (e) {
    if (e.code === '23505') {
      return res.status(409).json({ error: `A lead with username @${b.username} is already in your list.` });
    }
    throw e;
  }
  res.json({ ok: true });
}));

// Renders a personalized "Hey {name}" video for one lead by calling the
// separate video-render-service (kept out of this app's own deployment so
// ffmpeg's binary size doesn't bloat every route's cold start — see
// video-render-service/README.md). One lead per call, called directly by the
// browser once per lead in a batch, so a slow/failed render never blocks the
// rest of a batch and each call stays within its own timeout budget.
app.post('/api/leads/:id/render-video', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const { id } = req.params;
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name is required' });

  const [lead] = await sql`SELECT id FROM leads WHERE id = ${id} AND workspace_id = ${workspaceId} AND deleted_at IS NULL`;
  if (!lead) return res.status(404).json({ error: 'Lead not found' });

  if (!RENDER_SERVICE_URL || !RENDER_SERVICE_SECRET) {
    return res.status(500).json({ error: 'Video rendering is not configured (RENDER_SERVICE_URL / RENDER_SERVICE_SECRET missing).' });
  }

  await sql`
    UPDATE leads SET personalized_video_status = 'rendering', personalized_video_error = NULL, updated_at = now()
    WHERE id = ${id} AND workspace_id = ${workspaceId}
  `;

  // Generous timeout — this is a real ffmpeg render on the other end, not a
  // quick API call, and it has its own 300s ceiling on the render service.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 280000);
  try {
    const renderRes = await fetch(RENDER_SERVICE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-render-secret': RENDER_SERVICE_SECRET },
      body: JSON.stringify({ name, leadId: id }),
      signal: controller.signal
    });
    const data = await renderRes.json().catch(() => ({}));
    if (!renderRes.ok) {
      const errMsg = data.error || `Render service error (${renderRes.status})`;
      await sql`UPDATE leads SET personalized_video_status = 'error', personalized_video_error = ${errMsg}, updated_at = now() WHERE id = ${id} AND workspace_id = ${workspaceId}`;
      return res.status(502).json({ error: errMsg });
    }
    // The lead may have already been decided (sent, marked cant_message,
    // deleted, ...) while this render was in flight — a slow render racing
    // a fast "mark sent" click, or a preload batch outliving the session
    // that started it. The usual cleanup (stage-change handler below,
    // /api/leads/delete) only fires *at* that moment, so a video that
    // lands afterward would otherwise never get deleted — exactly how a
    // stack of orphaned blobs accumulated undetected. Checked fresh here
    // rather than trusted from before the fetch, since this render can
    // take tens of seconds.
    const [stillLead] = await sql`SELECT stage, deleted_at FROM leads WHERE id = ${id} AND workspace_id = ${workspaceId}`;
    // "Still awaiting its first-touch send" — 'new', or 'qualified' once a
    // client workspace's qualifying gate applies (same distinction as
    // /api/leads/next above).
    const sendableStage = (await isClientWorkspace(workspaceId)) ? 'qualified' : 'new';
    if (!stillLead || stillLead.deleted_at || stillLead.stage !== sendableStage) {
      await deleteVideoBlobs([data.url]);
      await sql`UPDATE leads SET personalized_video_status = NULL, personalized_video_url = NULL, personalized_video_name = NULL, personalized_video_error = NULL, updated_at = now() WHERE id = ${id} AND workspace_id = ${workspaceId}`;
      return res.json({ discarded: true, name });
    }
    await sql`
      UPDATE leads SET
        personalized_video_status = 'done',
        personalized_video_url = ${data.url},
        personalized_video_name = ${name},
        personalized_video_error = NULL,
        updated_at = now()
      WHERE id = ${id} AND workspace_id = ${workspaceId}
    `;
    res.json({ url: data.url, name });
  } catch (err) {
    const errMsg = err.name === 'AbortError' ? 'Render service timed out.' : (err.message || 'Video render failed.');
    await sql`UPDATE leads SET personalized_video_status = 'error', personalized_video_error = ${errMsg}, updated_at = now() WHERE id = ${id} AND workspace_id = ${workspaceId}`;
    res.status(502).json({ error: errMsg });
  } finally {
    clearTimeout(timer);
  }
}));

// Same pipeline as render-video above, but for a lead's first phase-1
// follow-up specifically — separate columns (followup_video_*, not
// personalized_video_*) and a separate base clip (videoType: 'followup' on
// the render service) since the two have different lifetimes: the cold
// video is wiped the instant a lead enters phase1 (see the stage-change
// handler in PATCH /api/leads/:id), while this one needs to still exist
// *during* phase1 and only gets cleared once step 1 is actually sent or the
// lead leaves phase1 without ever sending it.
app.post('/api/leads/:id/render-followup-video', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const { id } = req.params;
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name is required' });

  const [lead] = await sql`SELECT id FROM leads WHERE id = ${id} AND workspace_id = ${workspaceId} AND deleted_at IS NULL`;
  if (!lead) return res.status(404).json({ error: 'Lead not found' });

  if (!RENDER_SERVICE_URL || !RENDER_SERVICE_SECRET) {
    return res.status(500).json({ error: 'Video rendering is not configured (RENDER_SERVICE_URL / RENDER_SERVICE_SECRET missing).' });
  }

  await sql`
    UPDATE leads SET followup_video_status = 'rendering', followup_video_error = NULL, updated_at = now()
    WHERE id = ${id} AND workspace_id = ${workspaceId}
  `;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 280000);
  try {
    const renderRes = await fetch(RENDER_SERVICE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-render-secret': RENDER_SERVICE_SECRET },
      body: JSON.stringify({ name, leadId: id, videoType: 'followup' }),
      signal: controller.signal
    });
    const data = await renderRes.json().catch(() => ({}));
    if (!renderRes.ok) {
      const errMsg = data.error || `Render service error (${renderRes.status})`;
      await sql`UPDATE leads SET followup_video_status = 'error', followup_video_error = ${errMsg}, updated_at = now() WHERE id = ${id} AND workspace_id = ${workspaceId}`;
      return res.status(502).json({ error: errMsg });
    }
    // Same race as render-video above: step 1 may have already been sent
    // (or the lead moved on / got deleted) while this render was in
    // flight, which already cleared these columns once — don't let a
    // late-arriving render silently undo that and leave a video nothing
    // will ever clean up again.
    const [stillLead] = await sql`SELECT stage, phase_step, deleted_at FROM leads WHERE id = ${id} AND workspace_id = ${workspaceId}`;
    if (!stillLead || stillLead.deleted_at || stillLead.stage !== 'phase1' || stillLead.phase_step !== 0) {
      await deleteVideoBlobs([data.url]);
      await sql`UPDATE leads SET followup_video_status = NULL, followup_video_url = NULL, followup_video_name = NULL, followup_video_error = NULL, updated_at = now() WHERE id = ${id} AND workspace_id = ${workspaceId}`;
      return res.json({ discarded: true, name });
    }
    await sql`
      UPDATE leads SET
        followup_video_status = 'done',
        followup_video_url = ${data.url},
        followup_video_name = ${name},
        followup_video_error = NULL,
        updated_at = now()
      WHERE id = ${id} AND workspace_id = ${workspaceId}
    `;
    res.json({ url: data.url, name });
  } catch (err) {
    const errMsg = err.name === 'AbortError' ? 'Render service timed out.' : (err.message || 'Video render failed.');
    await sql`UPDATE leads SET followup_video_status = 'error', followup_video_error = ${errMsg}, updated_at = now() WHERE id = ${id} AND workspace_id = ${workspaceId}`;
    res.status(502).json({ error: errMsg });
  } finally {
    clearTimeout(timer);
  }
}));

app.post('/api/leads/delete', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const { ids, all } = req.body;
  // RETURNING reflects the row *after* the update, so the video URLs have
  // to be read before it — otherwise nulling them out in the same statement
  // would mean we always "return" NULL and never know what to delete.
  const toDelete = all
    ? await sql`SELECT id, personalized_video_url, followup_video_url FROM leads WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL`
    : (Array.isArray(ids) && ids.length > 0
        ? await sql`SELECT id, personalized_video_url, followup_video_url FROM leads WHERE workspace_id = ${workspaceId} AND id = ANY(${ids}::uuid[]) AND deleted_at IS NULL`
        : []);
  if (!all && toDelete.length === 0) return res.json({ ok: true, deletedIds: [] });

  let rows;
  if (all) {
    rows = await sql`
      UPDATE leads SET deleted_at = now(), personalized_video_url = NULL, personalized_video_status = NULL, personalized_video_name = NULL,
        followup_video_url = NULL, followup_video_status = NULL, followup_video_name = NULL
      WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL RETURNING id
    `;
  } else {
    const idList = toDelete.map(r => r.id);
    rows = await sql`
      UPDATE leads SET deleted_at = now(), personalized_video_url = NULL, personalized_video_status = NULL, personalized_video_name = NULL,
        followup_video_url = NULL, followup_video_status = NULL, followup_video_name = NULL
      WHERE id = ANY(${idList}::uuid[]) AND workspace_id = ${workspaceId} AND deleted_at IS NULL RETURNING id
    `;
  }
  // Disqualified leads never got their video sent — no reason to keep it
  // around in Blob storage either. Awaited — see the comment on the same
  // call in PATCH /api/leads/:id for why fire-and-forget silently drops this.
  await deleteVideoBlobs(toDelete.flatMap(r => [r.personalized_video_url, r.followup_video_url]).filter(Boolean));
  res.json({ ok: true, deletedIds: rows.map(r => r.id) });
}));

app.post('/api/leads/restore', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const idList = Array.isArray(req.body.ids) ? req.body.ids : [];
  if (idList.length === 0) return res.json({ ok: true });
  await sql`UPDATE leads SET deleted_at = NULL WHERE id = ANY(${idList}::uuid[]) AND workspace_id = ${workspaceId}`;
  res.json({ ok: true });
}));

// ---------- IG ACCOUNTS ----------
// Multiple-account rotation to avoid Instagram flagging one account for
// high-volume DMing — each account gets its own daily send cap, stricter for
// younger accounts, and a real "how many did this account send today" fact
// (outreaches.account_id) rather than the app being blind to which account
// sent what.

// Age tiers — day-based, matching the same ~30-day month approximation used
// elsewhere in this app (e.g. the reminder feature's "months" unit).
function tierCapForAge(ageDays) {
  if (ageDays < 30) return 40;
  if (ageDays < 180) return 60;
  return 80;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// createdOn/createdAt arrive as plain strings from a fresh POST body, but as
// JS Date objects when read back from the DB (the neon driver parses
// DATE/TIMESTAMPTZ columns into Date instances) — string-concatenating a
// Date produces garbage ("[object Date]T00:00:00Z"), so both shapes need
// handling everywhere a stored timestamp gets compared against now().
function toDate(value, assumeUtcMidnight) {
  if (value instanceof Date) return value;
  return assumeUtcMidnight ? new Date(value + 'T00:00:00Z') : new Date(value);
}

function ageDaysFrom(createdOn) {
  const ms = Date.now() - toDate(createdOn, true).getTime();
  return Math.floor(ms / MS_PER_DAY);
}

// Daily limits now come from whichever Timing sequence is assigned to the
// account (see Settings → Timing sequences) instead of a fixed 40/60/80
// age-tier formula — tierCapForAge lives on only as the "recommended max"
// comparison behind the over-cap ⚠️ warning, it no longer drives the actual
// limit or auto-upgrades anything.
function tierCapForAge(ageDays) {
  if (ageDays < 30) return 40;
  if (ageDays < 180) return 60;
  return 80;
}

// rampDays: that sequence's timing_sequence_ramp_days, sorted ascending by
// dayNumber. The limit for any given day is whichever defined day is the
// closest at-or-before it — rows only need to exist at the days where the
// value actually changes, it holds steady in between and past the last row
// (that's the whole "ramp then plateau" shape, no separate formula needed).
function curveLimitForDay(rampDays, dayNumber) {
  let limit = 0;
  for (const rd of rampDays) {
    if (rd.dayNumber <= dayNumber) limit = rd.dailyLimit;
    else break;
  }
  return limit;
}

// firstNonzeroDay: where "warming up" (limit 0) gives way to real sending —
// this is now what defines "how many days is the warmup", derived from the
// curve rather than a stored warmup_days column. lastDay: the last day the
// curve explicitly ramps through, beyond which it's just holding steady
// ("ready").
function curveBoundaries(rampDays) {
  const nonzero = rampDays.find(rd => rd.dailyLimit > 0);
  return {
    firstNonzeroDay: nonzero ? nonzero.dayNumber : null,
    lastDay: rampDays.length ? rampDays[rampDays.length - 1].dayNumber : null
  };
}

// warmup_age_days/ramp_start-equivalents come pre-computed from the accounts
// query (see GET /api/accounts) via the same Amsterdam-morning-boundary SQL
// functions follow-up due-times use — "day 1" is the calendar day the
// account's clock reference lands on, ticking over at the next 4am Amsterdam
// (or whatever the follow-up due hour setting is), not at the exact
// clock-time of that reference.
function mapAccountRow(r, todaySentCount, pendingPhase1FollowupCount, rampDays, limitSchedule) {
  const ageDays = ageDaysFrom(r.created_on);
  const tierCap = tierCapForAge(ageDays);
  const { firstNonzeroDay, lastDay } = curveBoundaries(rampDays);
  const zeroDayCount = firstNonzeroDay != null ? firstNonzeroDay - 1 : null;

  let phase = 'ready';
  let warmupDay = null;
  let rampDay = null;
  if (!r.rampup_skipped_at) {
    // Skipping warmup is a deliberate, instant user action — its day-count
    // stays exact-elapsed-time-based rather than morning-aligned, since
    // there's no "day it was added" boundary to align to (same reasoning as
    // before this became curve-driven).
    const dayNumber = r.warmup_skipped_at
      ? Math.floor((Date.now() - toDate(r.warmup_skipped_at).getTime()) / MS_PER_DAY) + (firstNonzeroDay || 1)
      : r.days_since_clock_start + 1;
    const limit = curveLimitForDay(rampDays, dayNumber);
    if (limit === 0) {
      phase = 'warming_up';
      // 0-indexed ("day 0 of N" the day it's added, counting up to "day N-1
      // of N" the day before ramp-up starts) — matches zeroDayCount directly
      // rather than needing a separate +1/-1 convention to keep straight.
      warmupDay = zeroDayCount != null ? Math.min(zeroDayCount - 1, Math.max(0, dayNumber - 1)) : Math.max(0, dayNumber - 1);
    } else if (lastDay != null && dayNumber <= lastDay) {
      phase = 'ramping_up';
      rampDay = Math.max(1, dayNumber - (zeroDayCount || 0));
    }
  }
  return {
    id: r.id,
    username: r.username,
    platform: r.platform,
    enabled: r.disabled_at == null,
    createdOn: r.created_on,
    profileImageUrl: r.profile_image_url,
    dailyLimit: r.daily_limit,
    ageDays,
    tierCap,
    overTierCap: r.daily_limit > tierCap,
    todaySentCount: todaySentCount || 0,
    pendingPhase1FollowupCount: pendingPhase1FollowupCount || 0,
    effectiveRemainingForNewSends: Math.max(0, r.daily_limit - (todaySentCount || 0) - (pendingPhase1FollowupCount || 0)),
    phase,
    warmupDay,
    warmupDays: zeroDayCount,
    plateauLimit: lastDay != null ? curveLimitForDay(rampDays, lastDay) : null,
    rampDay,
    timingSequenceId: r.timing_sequence_id,
    messageSequenceId: r.message_sequence_id,
    dailyLimitOverride: r.daily_limit_override,
    dailyLimitOverrideUntil: r.daily_limit_override_until,
    limitSchedule: limitSchedule || []
  };
}

// All ramp-day rows for every non-archived sequence in use, grouped by
// sequence_id — cheap to fetch entirely (a handful of rows per sequence)
// rather than a per-account correlated query, and sorted ascending so
// curveLimitForDay/curveBoundaries can just walk each list in order.
async function getRampDaysBySequence(workspaceId) {
  const rows = await sql`SELECT sequence_id, day_number, daily_limit FROM timing_sequence_ramp_days WHERE workspace_id = ${workspaceId} ORDER BY sequence_id, day_number ASC`;
  const bySequence = {};
  rows.forEach(r => {
    if (!bySequence[r.sequence_id]) bySequence[r.sequence_id] = [];
    bySequence[r.sequence_id].push({ dayNumber: r.day_number, dailyLimit: r.daily_limit });
  });
  return bySequence;
}

// An account that's been sitting at its curve's plateau for a while (the
// common case this exists for) has no good way to be nudged higher without
// either editing the shared Timing sequence itself (affecting every other
// account on it) or knowing what "day number" it's currently on in that
// sequence — which is never shown anywhere once it reaches plateau. This is
// a plain list of {date, dailyLimit} per account: whichever row's
// effective_date is the most recent one at-or-before today wins, holding
// steady past it exactly like the ramp curve holds steady past its own last
// row — no end date, no auto-revert (that's what the *other* mechanism,
// daily_limit_override, is for). Takes priority over the curve, but not
// over an active daily_limit_override (see the recompute loop below).
async function getLimitScheduleByAccount(workspaceId) {
  const rows = await sql`SELECT id, account_id, effective_date, daily_limit FROM account_limit_schedule WHERE workspace_id = ${workspaceId} ORDER BY account_id, effective_date ASC`;
  const byAccount = {};
  rows.forEach(r => {
    if (!byAccount[r.account_id]) byAccount[r.account_id] = [];
    byAccount[r.account_id].push({ id: r.id, effectiveDate: r.effective_date, dailyLimit: r.daily_limit });
  });
  return byAccount;
}

// The most recent scheduled entry whose date has arrived, or null if none
// has (today's date compares fine lexicographically against 'YYYY-MM-DD').
function dueScheduleEntry(schedule, today) {
  let due = null;
  for (const s of schedule) {
    if (s.effectiveDate <= today) due = s;
    else break;
  }
  return due;
}

app.get('/api/accounts', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const today = todayStr();
  const [dueHour, defaultMessageSeqId] = await Promise.all([getFollowupDueHour(workspaceId), getDefaultMessageSequenceId(workspaceId)]);
  // days_since_clock_start is computed here (not in JS) so "a day" ticks
  // over at the same Amsterdam morning boundary follow-ups use
  // (amsterdam_day_index()), not at the exact clock-time of the reference —
  // see mapAccountRow below. The clock starts from warmup_restarted_at when
  // set (see POST .../restart-warmup) — an account can be sent back into
  // warmup from any phase without touching created_at, which still means
  // "when this row was added to the tool" for list ordering and everywhere
  // else.
  const [accounts, rampDaysBySequence, limitScheduleByAccount] = await Promise.all([
    sql`
      SELECT *,
        (amsterdam_day_index(now(), ${dueHour}) - amsterdam_day_index(COALESCE(warmup_restarted_at, created_at), ${dueHour})) AS days_since_clock_start
      FROM ig_accounts WHERE workspace_id = ${workspaceId} AND archived_at IS NULL ORDER BY created_at ASC
    `,
    getRampDaysBySequence(workspaceId),
    getLimitScheduleByAccount(workspaceId)
  ]);
  const sentRows = await sql`
    SELECT account_id, count(*) FROM outreaches
    WHERE workspace_id = ${workspaceId} AND status = 'sent' AND date = ${today} AND account_id IS NOT NULL
    GROUP BY account_id
  `;
  // Phase-1 follow-ups are sent from the same account and count just as much
  // toward its daily cap — deliberately not stored in `outreaches` itself
  // (that would inflate Home's daily-goal/streak and Analytics' funnel
  // numbers), so today's count is this account's real sends *plus* its
  // phase-1 follow-up sends, merged here rather than in a shared table.
  const followupSentRows = await sql`
    SELECT account_id, count(*) FROM followup_sends
    WHERE workspace_id = ${workspaceId} AND phase = 1 AND date = ${today} AND account_id IS NOT NULL
    GROUP BY account_id
  `;
  const sentByAccount = {};
  sentRows.forEach(r => { sentByAccount[r.account_id] = (sentByAccount[r.account_id] || 0) + Number(r.count); });
  followupSentRows.forEach(r => { sentByAccount[r.account_id] = (sentByAccount[r.account_id] || 0) + Number(r.count); });

  // How many phase-1 follow-ups are due right now but not yet sent, per
  // account — deducted from the account's remaining daily capacity for
  // *new* cold-outreach sends (see effectiveRemainingForNewSends in
  // mapAccountRow), so starting a fresh session doesn't blow past the cap
  // once today's follow-up backlog is also sent.
  const pendingRows = await sql`
    SELECT l.account_id, count(*) FROM leads l
    JOIN ig_accounts la ON la.id = l.account_id
    JOIN message_sequence_followups msf
      ON msf.sequence_id = COALESCE(la.message_sequence_id, ${defaultMessageSeqId})
     AND msf.phase = 1 AND msf.step = l.phase_step + 1 AND msf.step <= COALESCE(l.phase_step_cap, msf.step)
    LEFT JOIN message_sequence_followups msf_prev
      ON msf_prev.sequence_id = msf.sequence_id AND msf_prev.phase = msf.phase AND msf_prev.step = msf.step - 1
    LEFT JOIN LATERAL (
      SELECT max(created_at) AS sent_at FROM followup_sends fs
      WHERE fs.lead_id = l.id AND fs.phase = msf.phase AND fs.step = l.phase_step
    ) prev_sent ON true
    WHERE l.workspace_id = ${workspaceId} AND l.deleted_at IS NULL AND l.platform = ANY(${IG_LIKE_PLATFORMS}) AND l.stage = 'phase1' AND l.account_id IS NOT NULL
      AND due_at_normalized(
        COALESCE(prev_sent.sent_at, l.phase_started_at),
        msf.day_offset - COALESCE(msf_prev.day_offset, 0),
        ${dueHour}
      ) <= now()
    GROUP BY l.account_id
  `;
  const pendingByAccount = {};
  pendingRows.forEach(r => { pendingByAccount[r.account_id] = Number(r.count); });

  // A manually-set "how many of today's due follow-ups will I actually
  // send" cap (see PUT /api/followups/cap) frees up the rest of that
  // reservation for new cold sends instead of assuming every due follow-up
  // will go out today. Only ever narrows pendingByAccount, never widens it
  // — no cap row for an account means "assume all of them," today's
  // existing behavior.
  const followupSentByAccount = {};
  followupSentRows.forEach(r => { followupSentByAccount[r.account_id] = Number(r.count); });
  const capRows = await sql`SELECT account_id, cap FROM followup_daily_caps WHERE workspace_id = ${workspaceId} AND phase = 1 AND date = ${today}`;
  capRows.forEach(r => {
    if (pendingByAccount[r.account_id] == null) return;
    const remainingCommitted = Math.max(0, Number(r.cap) - (followupSentByAccount[r.account_id] || 0));
    pendingByAccount[r.account_id] = Math.min(pendingByAccount[r.account_id], remainingCommitted);
  });

  // Lazy write-through — daily_limit stays a stored, kept-up-to-date column
  // (not purely derived) because two other endpoints read it directly: the
  // "sync to accounts max sends" daily-goal sum, and the follow-up-sent
  // overage check. Recomputed here (like the follow-up due-query, this app
  // has no background jobs) from the account's assigned Timing sequence
  // instead of the old age-tier formula — a curve reaching its plateau no
  // longer auto-upgrades with the account's age, the curve is authoritative.
  const warmupJustEnded = [];
  for (const r of accounts) {
    // A manual daily-max override (see PATCH .../limit-override) takes
    // priority over the curve entirely through its stored end date —
    // cleared automatically the first time this runs after that date has
    // passed, at which point the account falls straight back to whatever
    // the curve says for wherever its warmup/ramp clock actually is.
    if (r.daily_limit_override != null && r.daily_limit_override_until) {
      if (r.daily_limit_override_until >= today) {
        if (r.daily_limit !== r.daily_limit_override) {
          await sql`UPDATE ig_accounts SET daily_limit = ${r.daily_limit_override} WHERE id = ${r.id} AND workspace_id = ${workspaceId}`;
          r.daily_limit = r.daily_limit_override;
        }
        continue;
      }
      await sql`UPDATE ig_accounts SET daily_limit_override = NULL, daily_limit_override_until = NULL WHERE id = ${r.id} AND workspace_id = ${workspaceId}`;
      r.daily_limit_override = null;
      r.daily_limit_override_until = null;
    }
    // A scheduled increase (see account_limit_schedule, added from the ⋮
    // menu) takes priority over everything curve-related below — including
    // an already-plateaued (rampup_skipped_at) account — since it's the
    // most deliberate, date-pinned action a human can take. Unlike the
    // override above it never expires on its own; it just holds until a
    // later-dated entry's date arrives (or forever, if it's the last one).
    const dueEntry = dueScheduleEntry(limitScheduleByAccount[r.id] || [], today);
    if (dueEntry) {
      if (r.daily_limit !== dueEntry.dailyLimit) {
        await sql`UPDATE ig_accounts SET daily_limit = ${dueEntry.dailyLimit} WHERE id = ${r.id} AND workspace_id = ${workspaceId}`;
        r.daily_limit = dueEntry.dailyLimit;
      }
      continue;
    }
    if (r.rampup_skipped_at) continue; // parked at its curve's plateau already, nothing to recompute
    const rampDays = rampDaysBySequence[r.timing_sequence_id] || [];
    const { firstNonzeroDay } = curveBoundaries(rampDays);
    const dayNumber = r.warmup_skipped_at
      ? Math.floor((Date.now() - toDate(r.warmup_skipped_at).getTime()) / MS_PER_DAY) + (firstNonzeroDay || 1)
      : r.days_since_clock_start + 1;
    const computedLimit = curveLimitForDay(rampDays, dayNumber);
    if (computedLimit !== r.daily_limit) {
      // The stored value still reading 0 is what tells us this is the exact
      // moment warmup ends — the natural (non-skipped) path, since
      // skip-warmup already bumps this itself and announces separately.
      if (r.daily_limit === 0 && computedLimit > 0) {
        const zeroDayCount = firstNonzeroDay != null ? firstNonzeroDay - 1 : 0;
        await sql`
          INSERT INTO reminders (id, workspace_id, text, due_at, lead_id)
          VALUES (${crypto.randomUUID()}, ${workspaceId}, ${`🔥 @${r.username} finished its ${zeroDayCount}-day warmup and is ready to start ramping up`}, now(), NULL)
        `;
        warmupJustEnded.push(r.id);
      }
      await sql`UPDATE ig_accounts SET daily_limit = ${computedLimit} WHERE id = ${r.id} AND workspace_id = ${workspaceId}`;
      r.daily_limit = computedLimit;
    }
  }

  res.json({
    accounts: accounts.map(r => mapAccountRow(r, sentByAccount[r.id], pendingByAccount[r.id], rampDaysBySequence[r.timing_sequence_id] || [], limitScheduleByAccount[r.id] || [])),
    upgraded: warmupJustEnded
  });
}));

app.post('/api/accounts/:id/skip-warmup', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const [account] = await sql`SELECT username, timing_sequence_id FROM ig_accounts WHERE id = ${req.params.id} AND workspace_id = ${workspaceId} AND archived_at IS NULL`;
  if (!account) return res.status(404).json({ error: 'Account not found.' });
  const rampDays = await sql`SELECT day_number, daily_limit FROM timing_sequence_ramp_days WHERE sequence_id = ${account.timing_sequence_id} AND workspace_id = ${workspaceId} ORDER BY day_number ASC`;
  const { firstNonzeroDay } = curveBoundaries(rampDays.map(r => ({ dayNumber: r.day_number, dailyLimit: r.daily_limit })));
  const startLimit = firstNonzeroDay != null ? rampDays.find(r => r.day_number === firstNonzeroDay).daily_limit : 0;
  await sql`UPDATE ig_accounts SET warmup_skipped_at = now(), daily_limit = ${startLimit} WHERE id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  await sql`
    INSERT INTO reminders (id, workspace_id, text, due_at, lead_id)
    VALUES (${crypto.randomUUID()}, ${workspaceId}, ${`🔥 @${account.username}'s warmup was skipped and is ready to start ramping up`}, now(), NULL)
  `;
  res.json({ ok: true });
}));

app.post('/api/accounts/:id/skip-rampup', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const [account] = await sql`SELECT timing_sequence_id FROM ig_accounts WHERE id = ${req.params.id} AND workspace_id = ${workspaceId} AND archived_at IS NULL`;
  if (!account) return res.status(404).json({ error: 'Account not found.' });
  const [plateau] = await sql`SELECT daily_limit FROM timing_sequence_ramp_days WHERE sequence_id = ${account.timing_sequence_id} AND workspace_id = ${workspaceId} ORDER BY day_number DESC LIMIT 1`;
  await sql`UPDATE ig_accounts SET rampup_skipped_at = now(), daily_limit = ${plateau ? plateau.daily_limit : 0} WHERE id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  res.json({ ok: true });
}));

// Sends an account back into warmup from any phase (ready, ramping_up, or
// even mid-warmup) — for when something's gone wrong on Instagram's end and
// the account needs to genuinely start over, not just have its limit
// lowered. warmup_restarted_at (not created_at) becomes the new clock
// reference everywhere warmup/ramp timing is computed, so this doesn't
// disturb created_at's "when this row was added to the tool" meaning (list
// ordering) or created_on's real-world IG account age (tier eligibility).
// Clears both skip flags and zeroes the limit — a full do-over, matching a
// brand-new account's starting state.
app.post('/api/accounts/:id/restart-warmup', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const [account] = await sql`SELECT username, timing_sequence_id FROM ig_accounts WHERE id = ${req.params.id} AND workspace_id = ${workspaceId} AND archived_at IS NULL`;
  if (!account) return res.status(404).json({ error: 'Account not found.' });
  const [day1] = await sql`SELECT daily_limit FROM timing_sequence_ramp_days WHERE sequence_id = ${account.timing_sequence_id} AND workspace_id = ${workspaceId} AND day_number = 1`;
  await sql`
    UPDATE ig_accounts
    SET warmup_restarted_at = now(), warmup_skipped_at = NULL, rampup_skipped_at = NULL, daily_limit = ${day1 ? day1.daily_limit : 0}
    WHERE id = ${req.params.id} AND workspace_id = ${workspaceId}
  `;
  res.json({ ok: true });
}));

// ---------- Daily warmup activity tasks (post + scroll/engage) ----------

// Accounts still genuinely in their warmup window right now — computes
// ramp_start the same way GET /api/accounts does (due_at_normalized, morning-
// aligned) so this never drifts out of sync with what Settings shows as
// "warming up".
async function getWarmingUpAccounts(workspaceId) {
  const dueHour = await getFollowupDueHour(workspaceId);
  const [accounts, rampDaysBySequence] = await Promise.all([
    sql`
      SELECT id, username, warmup_skipped_at, rampup_skipped_at, timing_sequence_id,
        (amsterdam_day_index(now(), ${dueHour}) - amsterdam_day_index(COALESCE(warmup_restarted_at, created_at), ${dueHour})) AS days_since_clock_start
      FROM ig_accounts WHERE workspace_id = ${workspaceId} AND archived_at IS NULL
    `,
    getRampDaysBySequence(workspaceId)
  ]);
  return accounts.filter(r => {
    if (r.warmup_skipped_at || r.rampup_skipped_at) return false;
    const rampDays = rampDaysBySequence[r.timing_sequence_id] || [];
    const dayNumber = r.days_since_clock_start + 1;
    return curveLimitForDay(rampDays, dayNumber) === 0;
  });
}

function mapWarmupTaskRow(r) {
  const elapsedSeconds = r.type === 'engage'
    ? r.accumulated_seconds + (r.run_started_at ? Math.floor((Date.now() - new Date(r.run_started_at).getTime()) / 1000) : 0)
    : 0;
  return {
    id: r.id,
    accountId: r.account_id,
    accountUsername: r.account_username,
    type: r.type,
    targetSeconds: r.target_seconds,
    elapsedSeconds,
    running: !!r.run_started_at,
    completed: !!r.completed_at,
    createdAt: r.created_at
  };
}

app.get('/api/warmup-tasks/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const [row] = await sql`
    SELECT t.*, a.username AS account_username FROM account_warmup_tasks t
    JOIN ig_accounts a ON a.id = t.account_id
    WHERE t.id = ${req.params.id} AND t.workspace_id = ${workspaceId}
  `;
  if (!row) return res.status(404).json({ error: 'Task not found.' });
  // Lazy completion check — covers a session left running unattended past
  // its target with nobody around to hit Pause.
  if (row.type === 'engage' && !row.completed_at) {
    const elapsed = row.accumulated_seconds + (row.run_started_at ? Math.floor((Date.now() - new Date(row.run_started_at).getTime()) / 1000) : 0);
    if (elapsed >= row.target_seconds) {
      await sql`UPDATE account_warmup_tasks SET accumulated_seconds = ${elapsed}, run_started_at = NULL, completed_at = now() WHERE id = ${row.id}`;
      row.accumulated_seconds = elapsed; row.run_started_at = null; row.completed_at = new Date();
    }
  }
  res.json(mapWarmupTaskRow(row));
}));

app.post('/api/warmup-tasks/:id/complete', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const [row] = await sql`SELECT type FROM account_warmup_tasks WHERE id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  if (!row) return res.status(404).json({ error: 'Task not found.' });
  if (row.type !== 'post') return res.status(400).json({ error: "Only 'post' tasks can be completed directly." });
  await sql`UPDATE account_warmup_tasks SET completed_at = now() WHERE id = ${req.params.id}`;
  res.json({ ok: true });
}));

app.post('/api/warmup-tasks/:id/start', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const [row] = await sql`
    SELECT t.*, a.username AS account_username FROM account_warmup_tasks t
    JOIN ig_accounts a ON a.id = t.account_id
    WHERE t.id = ${req.params.id} AND t.workspace_id = ${workspaceId}
  `;
  if (!row) return res.status(404).json({ error: 'Task not found.' });
  if (row.type !== 'engage') return res.status(400).json({ error: "Only 'engage' tasks can be started." });
  if (!row.completed_at && !row.run_started_at) {
    await sql`UPDATE account_warmup_tasks SET run_started_at = now() WHERE id = ${req.params.id}`;
    row.run_started_at = new Date();
  }
  res.json(mapWarmupTaskRow(row));
}));

app.post('/api/warmup-tasks/:id/pause', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const [row] = await sql`
    SELECT t.*, a.username AS account_username FROM account_warmup_tasks t
    JOIN ig_accounts a ON a.id = t.account_id
    WHERE t.id = ${req.params.id} AND t.workspace_id = ${workspaceId}
  `;
  if (!row) return res.status(404).json({ error: 'Task not found.' });
  if (row.type !== 'engage') return res.status(400).json({ error: "Only 'engage' tasks can be paused." });
  const elapsed = row.accumulated_seconds + (row.run_started_at ? Math.floor((Date.now() - new Date(row.run_started_at).getTime()) / 1000) : 0);
  const completed = elapsed >= row.target_seconds;
  if (completed) {
    await sql`UPDATE account_warmup_tasks SET accumulated_seconds = ${elapsed}, run_started_at = NULL, completed_at = now() WHERE id = ${req.params.id}`;
    row.completed_at = new Date();
  } else {
    await sql`UPDATE account_warmup_tasks SET accumulated_seconds = ${elapsed}, run_started_at = NULL WHERE id = ${req.params.id}`;
  }
  row.accumulated_seconds = elapsed; row.run_started_at = null;
  res.json(mapWarmupTaskRow(row));
}));

// Base64 JSON body (not multipart/raw) — reuses the existing express.json()
// middleware as-is rather than adding route-specific body parsing, and a
// profile photo is small enough that the ~33% base64 overhead doesn't matter
// against the app's existing 15mb JSON limit.
app.post('/api/accounts/upload-image', asyncRoute(async (req, res) => {
  const { imageBase64, contentType } = req.body;
  if (!imageBase64) return res.status(400).json({ error: 'imageBase64 is required.' });
  const buffer = Buffer.from(imageBase64, 'base64');
  const ext = (contentType && contentType.split('/')[1]) || 'jpg';
  const blob = await putBlob(`ig-account-photos/${crypto.randomUUID()}.${ext}`, buffer, {
    access: 'public',
    contentType: contentType || 'image/jpeg'
  });
  res.json({ url: blob.url });
}));

// Seeded by the timing-sequences migration — a brand-new account gets
// auto-assigned whichever of these matches its real-world IG age, so it
// behaves the same as before this system existed until you deliberately
// reassign or edit a sequence.
const DEFAULT_TIMING_SEQUENCE_NAMES = { 40: 'Default — New', 60: 'Default — 1-6 months', 80: 'Default — 6+ months' };

app.post('/api/accounts', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const username = String(req.body.username || '').trim().replace('@', '');
  const createdOn = req.body.createdOn;
  if (!username) return res.status(400).json({ error: 'Username is required.' });
  if (!createdOn || Number.isNaN(new Date(createdOn).getTime())) {
    return res.status(400).json({ error: 'A valid creation date is required.' });
  }
  // Every newly-added account starts at 0 and warming up, regardless of how
  // old the real Instagram account already is — the warmup/ramp-up here is
  // about easing this *tool's* usage pattern in, not the account's own age
  // (which still separately determines which default Timing sequence it
  // starts on, editable/reassignable afterward from Settings → Timing
  // sequences).
  const tierCap = tierCapForAge(ageDaysFrom(createdOn));
  const [[defaultSeq], defaultMessageSeqId] = await Promise.all([
    sql`SELECT id FROM timing_sequences WHERE workspace_id = ${workspaceId} AND name = ${DEFAULT_TIMING_SEQUENCE_NAMES[tierCap]} AND archived_at IS NULL`,
    getDefaultMessageSequenceId(workspaceId)
  ]);
  // A custom platform's name is the platform value itself (no separate
  // label column) — "other" in the request is just how the UI's third tab
  // signals "use the typed name instead of a fixed one". Rejecting the
  // built-in names here (case-insensitively) keeps every exact `=== 'threads'`/
  // `=== 'instagram'` check elsewhere from ever seeing a custom account
  // masquerading as one of them.
  let platform;
  if (req.body.platform === 'threads') {
    platform = 'threads';
  } else if (req.body.platform === 'other') {
    const custom = String(req.body.customPlatform || '').trim();
    if (!custom) return res.status(400).json({ error: 'Enter a platform name.' });
    if (['instagram', 'threads', 'linkedin'].includes(custom.toLowerCase())) {
      return res.status(400).json({ error: `"${custom}" is already a built-in platform — pick a different name.` });
    }
    platform = custom;
  } else {
    platform = 'instagram';
  }
  const id = crypto.randomUUID();
  await sql`
    INSERT INTO ig_accounts (id, workspace_id, username, platform, created_on, profile_image_url, daily_limit, timing_sequence_id, message_sequence_id)
    VALUES (${id}, ${workspaceId}, ${username}, ${platform}, ${createdOn}, ${req.body.profileImageUrl || null}, 0, ${defaultSeq ? defaultSeq.id : null}, ${defaultMessageSeqId})
  `;
  res.json({ ok: true, id });
}));

app.patch('/api/accounts/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const { id } = req.params;
  const sets = []; const params = []; let i = 1;
  if (req.body.username !== undefined) { sets.push(`username = $${i++}`); params.push(String(req.body.username).trim().replace('@', '')); }
  if (req.body.profileImageUrl !== undefined) { sets.push(`profile_image_url = $${i++}`); params.push(req.body.profileImageUrl); }
  if (req.body.timingSequenceId !== undefined) { sets.push(`timing_sequence_id = $${i++}`); params.push(req.body.timingSequenceId); }
  if (req.body.messageSequenceId !== undefined) { sets.push(`message_sequence_id = $${i++}`); params.push(req.body.messageSequenceId); }
  // Hides the account from every "start a new session" picker without
  // touching anything else — notifications and the Follow-ups queue stay
  // unaffected, unlike archived_at (a full removal from everywhere).
  if (req.body.enabled !== undefined) { sets.push(`disabled_at = $${i++}`); params.push(req.body.enabled ? null : new Date()); }
  if (sets.length === 0) return res.json({ ok: true });
  params.push(id);
  params.push(workspaceId);
  await sql.query(`UPDATE ig_accounts SET ${sets.join(', ')} WHERE id = $${i} AND workspace_id = $${i + 1}`, params);
  res.json({ ok: true });
}));

app.delete('/api/accounts/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  await sql`UPDATE ig_accounts SET archived_at = now() WHERE id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  res.json({ ok: true });
}));

// Manual daily-max override — temporarily pins daily_limit to a fixed
// number for N days, regardless of what the assigned Timing sequence's
// ramp curve would otherwise compute (see the override check at the top of
// GET /api/accounts' recompute loop, which also auto-clears it once the
// end date has passed). Applied immediately here too, not just on the next
// GET /api/accounts, so it's reflected right away.
app.put('/api/accounts/:id/limit-override', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const { id } = req.params;
  const dailyLimit = Math.max(0, Math.round(Number(req.body.dailyLimit)) || 0);
  const days = Math.max(1, Math.round(Number(req.body.days)) || 1);
  const until = daysAgoStr(-(days - 1));
  await sql`
    UPDATE ig_accounts
    SET daily_limit_override = ${dailyLimit}, daily_limit_override_until = ${until}, daily_limit = ${dailyLimit}
    WHERE id = ${id} AND workspace_id = ${workspaceId}
  `;
  res.json({ ok: true, until });
}));

app.delete('/api/accounts/:id/limit-override', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  await sql`
    UPDATE ig_accounts SET daily_limit_override = NULL, daily_limit_override_until = NULL
    WHERE id = ${req.params.id} AND workspace_id = ${workspaceId}
  `;
  res.json({ ok: true });
}));

// Scheduled (permanent, date-pinned) daily-limit changes — see
// getLimitScheduleByAccount/dueScheduleEntry and the recompute loop above.
// One row per {account, date}; adding a second entry for a date that
// already has one replaces it rather than creating a duplicate, so there's
// never ambiguity about which limit a given date means.
app.post('/api/accounts/:id/limit-schedule', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const { id } = req.params;
  const [account] = await sql`SELECT id FROM ig_accounts WHERE id = ${id} AND workspace_id = ${workspaceId} AND archived_at IS NULL`;
  if (!account) return res.status(404).json({ error: 'Account not found.' });
  const effectiveDate = String(req.body.effectiveDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)) return res.status(400).json({ error: 'Enter a valid date.' });
  const dailyLimit = Math.max(0, Math.round(Number(req.body.dailyLimit)) || 0);

  const [existing] = await sql`SELECT id FROM account_limit_schedule WHERE account_id = ${id} AND workspace_id = ${workspaceId} AND effective_date = ${effectiveDate}`;
  if (existing) {
    await sql`UPDATE account_limit_schedule SET daily_limit = ${dailyLimit} WHERE id = ${existing.id}`;
  } else {
    await sql`
      INSERT INTO account_limit_schedule (id, workspace_id, account_id, effective_date, daily_limit)
      VALUES (${crypto.randomUUID()}, ${workspaceId}, ${id}, ${effectiveDate}, ${dailyLimit})
    `;
  }

  // Applied immediately if its date has already arrived (same promise the
  // override makes) — found fresh here rather than reusing GET's bulk
  // fetch, since this only ever touches the one account.
  const today = todayStr();
  if (effectiveDate <= today) {
    const schedule = await sql`SELECT effective_date, daily_limit FROM account_limit_schedule WHERE account_id = ${id} AND workspace_id = ${workspaceId} ORDER BY effective_date ASC`;
    const due = dueScheduleEntry(schedule.map(s => ({ effectiveDate: s.effective_date, dailyLimit: s.daily_limit })), today);
    if (due) await sql`UPDATE ig_accounts SET daily_limit = ${due.dailyLimit} WHERE id = ${id} AND workspace_id = ${workspaceId}`;
  }
  res.json({ ok: true });
}));

app.delete('/api/accounts/:id/limit-schedule/:scheduleId', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  await sql`DELETE FROM account_limit_schedule WHERE id = ${req.params.scheduleId} AND account_id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  res.json({ ok: true });
}));

// Account health events — a manual log of Instagram action blocks/login
// challenges, since this tool has no automated way to detect either (no
// read receipts or delivery status are exposed to it). Feeds Analytics'
// Account health trust score and event log; not required for anything else
// to function.
const ACCOUNT_HEALTH_EVENT_TYPES = ['action_block', 'login_challenge'];

app.get('/api/accounts/:id/health-events', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const rows = await sql`
    SELECT id, event_type, note, occurred_at FROM account_health_events
    WHERE account_id = ${req.params.id} AND workspace_id = ${workspaceId}
    ORDER BY occurred_at DESC
  `;
  res.json({ events: rows.map(mapHealthEventRow) });
}));

app.post('/api/accounts/:id/health-events', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const { id } = req.params;
  const [account] = await sql`SELECT id FROM ig_accounts WHERE id = ${id} AND workspace_id = ${workspaceId} AND archived_at IS NULL`;
  if (!account) return res.status(404).json({ error: 'Account not found.' });
  const eventType = req.body.eventType;
  if (!ACCOUNT_HEALTH_EVENT_TYPES.includes(eventType)) return res.status(400).json({ error: 'Invalid eventType.' });
  const note = String(req.body.note || '').trim();
  const eventId = crypto.randomUUID();
  await sql`
    INSERT INTO account_health_events (id, workspace_id, account_id, event_type, note)
    VALUES (${eventId}, ${workspaceId}, ${id}, ${eventType}, ${note})
  `;
  res.json({ ok: true, id: eventId });
}));

app.delete('/api/accounts/:id/health-events/:eventId', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  await sql`DELETE FROM account_health_events WHERE id = ${req.params.eventId} AND account_id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  res.json({ ok: true });
}));

// ---------- TIMING SEQUENCES ----------
// Named, reusable presets bundling a day-by-day daily-limit ramp curve
// (timing_sequence_ramp_days) and a repeating in-session send/pause pattern
// (timing_sequence_pacing_blocks), assignable per Instagram account
// (ig_accounts.timing_sequence_id) — see Settings → Timing sequences.
// Instagram-only, matching the rest of the account system.

app.get('/api/timing-sequences', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const [sequences, rampDayRows, pacingBlockRows, accountRows] = await Promise.all([
    sql`SELECT * FROM timing_sequences WHERE workspace_id = ${workspaceId} AND archived_at IS NULL ORDER BY created_at ASC`,
    sql`SELECT * FROM timing_sequence_ramp_days WHERE workspace_id = ${workspaceId} ORDER BY sequence_id, day_number ASC`,
    sql`SELECT * FROM timing_sequence_pacing_blocks WHERE workspace_id = ${workspaceId} ORDER BY sequence_id, position ASC`,
    sql`SELECT id, username, timing_sequence_id FROM ig_accounts WHERE workspace_id = ${workspaceId} AND archived_at IS NULL AND timing_sequence_id IS NOT NULL`
  ]);
  res.json({
    sequences: sequences.map(s => ({
      id: s.id,
      name: s.name,
      rampDays: rampDayRows.filter(r => r.sequence_id === s.id).map(r => ({ dayNumber: r.day_number, dailyLimit: r.daily_limit })),
      pacingBlocks: pacingBlockRows.filter(b => b.sequence_id === s.id).map(b => ({
        id: b.id, position: b.position, blockType: b.block_type, minValue: b.min_value, maxValue: b.max_value, label: b.label, message: b.message
      })),
      // "Always include at least one scroll break" — for a session whose
      // volume is too low to naturally trip the pacing pattern's send-block
      // threshold, one gets forced in right before the session would
      // otherwise end (see app.js shouldForceEndOfSessionBreak), so a
      // session with real sends never finishes without at least one.
      guaranteeMinOnePause: s.guarantee_min_one_pause,
      accountsUsing: accountRows.filter(a => a.timing_sequence_id === s.id).map(a => ({ id: a.id, username: a.username }))
    }))
  });
}));

app.post('/api/timing-sequences', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name is required.' });
  const id = crypto.randomUUID();
  if (req.body.duplicateFrom) {
    const [source] = await sql`SELECT guarantee_min_one_pause FROM timing_sequences WHERE id = ${req.body.duplicateFrom} AND workspace_id = ${workspaceId}`;
    await sql`INSERT INTO timing_sequences (id, workspace_id, name, guarantee_min_one_pause) VALUES (${id}, ${workspaceId}, ${name}, ${source ? source.guarantee_min_one_pause : false})`;
    const [rampDays, pacingBlocks] = await Promise.all([
      sql`SELECT day_number, daily_limit FROM timing_sequence_ramp_days WHERE sequence_id = ${req.body.duplicateFrom} AND workspace_id = ${workspaceId} ORDER BY day_number ASC`,
      sql`SELECT position, block_type, min_value, max_value, label, message FROM timing_sequence_pacing_blocks WHERE sequence_id = ${req.body.duplicateFrom} AND workspace_id = ${workspaceId} ORDER BY position ASC`
    ]);
    for (const r of rampDays) {
      await sql`INSERT INTO timing_sequence_ramp_days (id, workspace_id, sequence_id, day_number, daily_limit) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${id}, ${r.day_number}, ${r.daily_limit})`;
    }
    for (const b of pacingBlocks) {
      await sql`
        INSERT INTO timing_sequence_pacing_blocks (id, workspace_id, sequence_id, position, block_type, min_value, max_value, label, message)
        VALUES (${crypto.randomUUID()}, ${workspaceId}, ${id}, ${b.position}, ${b.block_type}, ${b.min_value}, ${b.max_value}, ${b.label}, ${b.message})
      `;
    }
  } else {
    await sql`INSERT INTO timing_sequences (id, workspace_id, name) VALUES (${id}, ${workspaceId}, ${name})`;
  }
  res.json({ ok: true, id });
}));

app.patch('/api/timing-sequences/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const sets = []; const params = []; let i = 1;
  if (req.body.name !== undefined) {
    const name = String(req.body.name).trim();
    if (!name) return res.status(400).json({ error: 'Name is required.' });
    sets.push(`name = $${i++}`); params.push(name);
  }
  if (req.body.guaranteeMinOnePause !== undefined) { sets.push(`guarantee_min_one_pause = $${i++}`); params.push(!!req.body.guaranteeMinOnePause); }
  if (sets.length === 0) return res.json({ ok: true });
  params.push(req.params.id);
  params.push(workspaceId);
  await sql.query(`UPDATE timing_sequences SET ${sets.join(', ')} WHERE id = $${i} AND workspace_id = $${i + 1}`, params);
  res.json({ ok: true });
}));

app.delete('/api/timing-sequences/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const [inUse] = await sql`SELECT count(*)::int AS count FROM ig_accounts WHERE timing_sequence_id = ${req.params.id} AND workspace_id = ${workspaceId} AND archived_at IS NULL`;
  if (inUse.count > 0) {
    return res.status(400).json({ error: `${inUse.count} account${inUse.count === 1 ? ' is' : 's are'} still using this sequence — reassign them first.` });
  }
  await sql`UPDATE timing_sequences SET archived_at = now() WHERE id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  res.json({ ok: true });
}));

// Bulk replace — the client edits each day as "+N days after the previous
// one" (see the Timing sequences page), so changing one offset cascades to
// every day after it; simplest to just send the whole recomputed list back
// rather than track that cascade as individual per-row updates.
app.put('/api/timing-sequences/:id/ramp-days', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const days = Array.isArray(req.body.days) ? req.body.days : [];
  await sql`DELETE FROM timing_sequence_ramp_days WHERE sequence_id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  for (const d of days) {
    const dayNumber = Math.max(1, Math.round(Number(d.dayNumber)) || 1);
    const dailyLimit = Math.max(0, Math.round(Number(d.dailyLimit)) || 0);
    await sql`INSERT INTO timing_sequence_ramp_days (id, workspace_id, sequence_id, day_number, daily_limit) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${req.params.id}, ${dayNumber}, ${dailyLimit})`;
  }
  res.json({ ok: true });
}));

// Bulk replace, not per-row CRUD like ramp days — a drag-and-drop reorder
// touches every block's position at once, so the client just sends the
// full ordered list back on every change.
app.put('/api/timing-sequences/:id/pacing-blocks', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const blocks = Array.isArray(req.body.blocks) ? req.body.blocks : [];
  await sql`DELETE FROM timing_sequence_pacing_blocks WHERE sequence_id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const blockType = b.blockType === 'pause' ? 'pause' : 'send';
    const minValue = Math.max(0, Math.round(Number(b.minValue)) || 0);
    const maxValue = Math.max(minValue, Math.round(Number(b.maxValue)) || minValue);
    await sql`
      INSERT INTO timing_sequence_pacing_blocks (id, workspace_id, sequence_id, position, block_type, min_value, max_value, label, message)
      VALUES (${crypto.randomUUID()}, ${workspaceId}, ${req.params.id}, ${i}, ${blockType}, ${minValue}, ${maxValue}, ${b.label || null}, ${b.message || null})
    `;
  }
  res.json({ ok: true });
}));

// ---------- MESSAGE SEQUENCES ----------
// Named, reusable presets bundling a single first-message block (text + a
// with/without-video flag) and a drag-and-drop-reorderable phase1/2/3
// follow-up step list, assignable per Instagram account
// (ig_accounts.message_sequence_id) — see Settings → Messaging sequences.
// Instagram-only, same as Timing sequences — LinkedIn keeps its own
// completely separate single-template + global follow-up system untouched.

app.get('/api/message-sequences', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const [sequences, openerRows, followupRows, accountRows] = await Promise.all([
    sql`SELECT * FROM message_sequences WHERE workspace_id = ${workspaceId} AND archived_at IS NULL ORDER BY created_at ASC`,
    sql`SELECT * FROM message_sequence_openers WHERE workspace_id = ${workspaceId} ORDER BY sequence_id, position ASC`,
    sql`SELECT * FROM message_sequence_followups WHERE workspace_id = ${workspaceId} ORDER BY sequence_id, phase, step ASC`,
    sql`SELECT id, username, message_sequence_id FROM ig_accounts WHERE workspace_id = ${workspaceId} AND archived_at IS NULL AND message_sequence_id IS NOT NULL`
  ]);
  res.json({
    sequences: sequences.map(s => ({
      id: s.id,
      name: s.name,
      firstMessageHasVideo: s.first_message_has_video,
      followupVideoEnabled: s.followup_video_enabled,
      // Up to 4 opening-line variants, randomly assigned per lead (see
      // app.js updateMessage()) for A/B testing — replaces the single fixed
      // first-message text this used to be. removed_at-filtered: a variant a
      // lead already received stays in the table forever (leads.opener_id is
      // a permanent record — see GET /api/analytics/openers) but shouldn't
      // keep showing up in the editor or get picked for new leads once
      // removed.
      openers: openerRows.filter(r => r.sequence_id === s.id && r.removed_at === null).map(r => ({ id: r.id, position: r.position, text: r.text })),
      followups: followupRows.filter(r => r.sequence_id === s.id).map(r => ({
        phase: r.phase, step: r.step, dayOffset: r.day_offset, type: r.type, message: r.message, mediaNote: r.media_note
      })),
      accountsUsing: accountRows.filter(a => a.message_sequence_id === s.id).map(a => ({ id: a.id, username: a.username }))
    }))
  });
}));

app.post('/api/message-sequences', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name is required.' });
  const id = crypto.randomUUID();
  if (req.body.duplicateFrom) {
    const [source] = await sql`SELECT first_message_has_video, followup_video_enabled FROM message_sequences WHERE id = ${req.body.duplicateFrom} AND workspace_id = ${workspaceId}`;
    await sql`
      INSERT INTO message_sequences (id, workspace_id, name, first_message_has_video, followup_video_enabled)
      VALUES (${id}, ${workspaceId}, ${name}, ${source ? source.first_message_has_video : false}, ${source ? source.followup_video_enabled : false})
    `;
    const openers = await sql`SELECT position, text FROM message_sequence_openers WHERE sequence_id = ${req.body.duplicateFrom} AND workspace_id = ${workspaceId} AND removed_at IS NULL ORDER BY position`;
    for (const o of openers) {
      await sql`INSERT INTO message_sequence_openers (id, workspace_id, sequence_id, position, text) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${id}, ${o.position}, ${o.text})`;
    }
    const followups = await sql`SELECT phase, step, day_offset, type, message, media_note FROM message_sequence_followups WHERE sequence_id = ${req.body.duplicateFrom} AND workspace_id = ${workspaceId} ORDER BY phase, step`;
    for (const f of followups) {
      await sql`
        INSERT INTO message_sequence_followups (id, workspace_id, sequence_id, phase, step, day_offset, type, message, media_note)
        VALUES (${crypto.randomUUID()}, ${workspaceId}, ${id}, ${f.phase}, ${f.step}, ${f.day_offset}, ${f.type}, ${f.message}, ${f.media_note})
      `;
    }
  } else {
    await sql`INSERT INTO message_sequences (id, workspace_id, name) VALUES (${id}, ${workspaceId}, ${name})`;
    await sql`INSERT INTO message_sequence_openers (id, workspace_id, sequence_id, position, text) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${id}, 0, '')`;
  }
  res.json({ ok: true, id });
}));

app.patch('/api/message-sequences/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const sets = []; const params = []; let i = 1;
  if (req.body.name !== undefined) {
    const name = String(req.body.name).trim();
    if (!name) return res.status(400).json({ error: 'Name is required.' });
    sets.push(`name = $${i++}`); params.push(name);
  }
  if (req.body.firstMessageHasVideo !== undefined) { sets.push(`first_message_has_video = $${i++}`); params.push(!!req.body.firstMessageHasVideo); }
  if (req.body.followupVideoEnabled !== undefined) { sets.push(`followup_video_enabled = $${i++}`); params.push(!!req.body.followupVideoEnabled); }
  if (sets.length === 0) return res.json({ ok: true });
  params.push(req.params.id);
  params.push(workspaceId);
  await sql.query(`UPDATE message_sequences SET ${sets.join(', ')} WHERE id = $${i} AND workspace_id = $${i + 1}`, params);
  res.json({ ok: true });
}));

// Bulk replace — up to 4 opening-line variants, edited/saved as one unit
// (add/remove/edit all go through this single endpoint, same reasoning as
// ramp-days/followup-steps/pacing-blocks elsewhere in this app). Matched by
// id (not array position) so an edit never misattributes one variant's
// wording onto another variant's id when a variant in the middle is removed.
// A kept variant is UPDATEd in place (same id — any lead already assigned it
// stays correctly attributed); a variant dropped from the list is hard-
// deleted if no lead was ever assigned it, or soft-removed (removed_at) if
// one was — a straight DELETE there would violate leads_opener_id_fkey.
app.put('/api/message-sequences/:id/openers', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const incoming = Array.isArray(req.body.openers) ? req.body.openers.slice(0, 4) : [];
  if (incoming.length === 0) return res.status(400).json({ error: 'At least one opener variant is required.' });
  const existing = await sql`SELECT id FROM message_sequence_openers WHERE sequence_id = ${req.params.id} AND workspace_id = ${workspaceId} AND removed_at IS NULL`;
  const existingIds = new Set(existing.map(r => r.id));
  const keptIds = new Set(incoming.map(o => o.id).filter(id => id && existingIds.has(id)));
  // Removed first, before any position is reassigned below — a kept row
  // moving into a removed row's old slot would otherwise collide with the
  // (sequence_id, position) unique constraint while the removed row still
  // physically holds it.
  for (const id of existingIds) {
    if (keptIds.has(id)) continue;
    const [inUse] = await sql`SELECT count(*)::int AS count FROM leads WHERE opener_id = ${id} AND workspace_id = ${workspaceId}`;
    if (inUse.count > 0) {
      await sql`UPDATE message_sequence_openers SET removed_at = now() WHERE id = ${id}`;
    } else {
      await sql`DELETE FROM message_sequence_openers WHERE id = ${id}`;
    }
  }
  for (let i = 0; i < incoming.length; i++) {
    const text = String(incoming[i].text || '');
    if (incoming[i].id && keptIds.has(incoming[i].id)) {
      await sql`UPDATE message_sequence_openers SET position = ${i}, text = ${text} WHERE id = ${incoming[i].id}`;
    } else {
      await sql`INSERT INTO message_sequence_openers (id, workspace_id, sequence_id, position, text) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${req.params.id}, ${i}, ${text})`;
    }
  }
  // Returned so the client can resync seq.openers with the real ids newly-
  // inserted variants got — without this, a variant added in one save has no
  // id to match on next save and would get inserted again as a duplicate.
  const result = await sql`SELECT id, position, text FROM message_sequence_openers WHERE sequence_id = ${req.params.id} AND workspace_id = ${workspaceId} AND removed_at IS NULL ORDER BY position ASC`;
  res.json({ ok: true, openers: result.map(r => ({ id: r.id, position: r.position, text: r.text })) });
}));

app.delete('/api/message-sequences/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const [inUse] = await sql`SELECT count(*)::int AS count FROM ig_accounts WHERE message_sequence_id = ${req.params.id} AND workspace_id = ${workspaceId} AND archived_at IS NULL`;
  if (inUse.count > 0) {
    return res.status(400).json({ error: `${inUse.count} account${inUse.count === 1 ? ' is' : 's are'} still using this sequence — reassign them first.` });
  }
  await sql`UPDATE message_sequences SET archived_at = now() WHERE id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  res.json({ ok: true });
}));

// Bulk replace, one phase at a time — the client edits each step as "+N days
// after the previous step in this phase" (same reasoning as Timing
// sequences' ramp days: one offset change cascades through the rest of that
// phase's steps), and phases are independent step lists so a save to one
// never touches the other two.
app.put('/api/message-sequences/:id/followups/:phase', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const phase = Number(req.params.phase);
  if (![1, 2, 3].includes(phase)) return res.status(400).json({ error: 'phase must be 1, 2, or 3' });
  const steps = Array.isArray(req.body.steps) ? req.body.steps : [];
  await sql`DELETE FROM message_sequence_followups WHERE sequence_id = ${req.params.id} AND workspace_id = ${workspaceId} AND phase = ${phase}`;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const dayOffset = Math.max(0, Math.round(Number(s.dayOffset)) || 0);
    const type = s.type || 'text';
    await sql`
      INSERT INTO message_sequence_followups (id, workspace_id, sequence_id, phase, step, day_offset, type, message, media_note)
      VALUES (${crypto.randomUUID()}, ${workspaceId}, ${req.params.id}, ${phase}, ${i + 1}, ${dayOffset}, ${type}, ${s.message || null}, ${s.mediaNote || null})
    `;
  }
  res.json({ ok: true });
}));

// ---------- SAVED SESSIONS ----------
// "Quit & Save" on an in-progress outreach session: the profiles not yet
// decided are stashed here (full profile state, so resuming looks exactly
// like the session was never interrupted), alongside a summary of what was
// already decided this session (for the saved-sessions list/detail views —
// those decisions are already reflected in outreaches/leads regardless, this
// is just for display). Nothing is created if a session has no decisions
// yet — see the client-side check before this is ever called.

function mapSavedSessionRow(r) {
  return {
    id: r.id,
    createdAt: r.created_at,
    sessionKind: r.session_kind,
    sessionMode: r.session_mode,
    sessionTarget: r.session_target,
    sentCount: r.sent_count,
    results: r.results || [],
    remainingProfiles: r.remaining_profiles || [],
    isDailyGoal: r.is_daily_goal,
    igCooldownUntil: r.ig_cooldown_until,
    igCooldownAccountId: r.ig_cooldown_account_id
  };
}

app.post('/api/saved-sessions', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const { sessionKind, sessionMode, sessionTarget, sentCount, results, remainingProfiles, isDailyGoal, igCooldownUntil, igCooldownAccountId } = req.body;
  const remaining = Array.isArray(remainingProfiles) ? remainingProfiles : [];
  if (remaining.length === 0) return res.status(400).json({ error: 'Nothing to save — no remaining profiles.' });
  const id = crypto.randomUUID();
  await sql`
    INSERT INTO saved_sessions (id, workspace_id, session_kind, session_mode, session_target, sent_count, results, remaining_profiles, is_daily_goal, ig_cooldown_until, ig_cooldown_account_id)
    VALUES (${id}, ${workspaceId}, ${sessionKind || 'ig_message'}, ${sessionMode || 'fixed'}, ${sessionTarget ?? null}, ${sentCount || 0}, ${JSON.stringify(Array.isArray(results) ? results : [])}, ${JSON.stringify(remaining)}, ${!!isDailyGoal}, ${igCooldownUntil || null}, ${igCooldownAccountId || null})
  `;
  res.json({ ok: true, id });
}));

app.get('/api/saved-sessions', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const rows = await sql`SELECT * FROM saved_sessions WHERE workspace_id = ${workspaceId} ORDER BY created_at DESC`;
  res.json({ sessions: rows.map(mapSavedSessionRow) });
}));

app.delete('/api/saved-sessions/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  await sql`DELETE FROM saved_sessions WHERE id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  res.json({ ok: true });
}));

// ---------- FOLLOW-UP SEQUENCING ----------

function firstName(fullName, username) {
  const base = (fullName || username || '').trim();
  return base.split(' ')[0] || username;
}

// Server-side twin of public/templates.js's resolveSpintax — same regex,
// same reasoning (a group needs a '|' so {naam}/{link} placeholders, which
// have none, are never mistaken for a one-option group — though an option
// may itself CONTAIN one of those placeholders, e.g.
// "{Hoi {naam}!|Hey {naam}!}", since PLACEHOLDER matches that specific
// no-pipe shape without swallowing the outer group's own braces; repeating
// the replace resolves nesting from the inside out; capped so a malformed
// input can't hang the request). Follow-up messages are composed here on
// the server (not client-side like the opener), so this can't just reuse
// the browser-loaded function — it needs its own copy.
function resolveSpintax(str) {
  let result = String(str || '');
  const PLACEHOLDER = '\\{[a-zA-Z0-9_]+\\}';
  const OPTION = `(?:[^{}|]|${PLACEHOLDER})*`;
  const groupPattern = new RegExp(`\\{(${OPTION}\\|${OPTION}(?:\\|${OPTION})*)\\}`);
  let match;
  let guard = 0;
  while ((match = groupPattern.exec(result)) && guard < 100) {
    const options = match[1].split('|');
    const choice = options[Math.floor(Math.random() * options.length)];
    result = result.slice(0, match.index) + choice + result.slice(match.index + match[0].length);
    guard++;
  }
  return result;
}

function renderFollowupMessage(message, lead, calendarLink) {
  if (!message) return null;
  // Spintax resolves fresh on every call (same as the parts-recombination
  // wording variation below already does) — no per-lead locking needed here
  // the way the opener variant is, since follow-ups aren't A/B-tracked.
  return resolveSpintax(message)
    .replace(/\{naam\}/g, firstName(lead.full_name, lead.username))
    .replace(/\{link\}/g, calendarLink || '');
}

// Each follow-up step's message is split into 1-3 ordered components (see the
// migration that seeded followup_template_parts), each with several
// independently-worded versions. `partsByStep[step]` is an array of component
// groups in composition order; picking one random version per group and
// joining them means leads due for the same step at the same time don't all
// get the literal same nudge. Falls back to the flat template message when a
// step has no parts (the media-only GIF/meme steps with no caption).
function composeFollowupMessage(componentGroups, fallbackMessage, lead, calendarLink) {
  if (!componentGroups || componentGroups.length === 0) {
    return renderFollowupMessage(fallbackMessage, lead, calendarLink);
  }
  const text = componentGroups
    .map(versions => versions[Math.floor(Math.random() * versions.length)])
    .join(' ');
  return renderFollowupMessage(text, lead, calendarLink);
}

async function getFollowupPartsByPhase(workspaceId, phase, platform) {
  const rows = await sql`
    SELECT step, part_order, text FROM followup_template_parts
    WHERE workspace_id = ${workspaceId} AND phase = ${phase} AND platform = ${platform} ORDER BY step, part_order, sort_order
  `;
  const byStep = {};
  rows.forEach(r => {
    if (!byStep[r.step]) byStep[r.step] = [];
    if (!byStep[r.step][r.part_order]) byStep[r.step][r.part_order] = [];
    byStep[r.step][r.part_order].push(r.text);
  });
  return byStep;
}

async function getCalendarLink(workspaceId) {
  const rows = await sql`SELECT value FROM app_settings WHERE workspace_id = ${workspaceId} AND key = 'calendar_link'`;
  return rows.length ? rows[0].value : '';
}

async function getLinkedinConnectionDelayDays(workspaceId) {
  const rows = await sql`SELECT value FROM app_settings WHERE workspace_id = ${workspaceId} AND key = 'linkedin_connection_delay_days'`;
  const n = rows.length ? Number(rows[0].value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : 2;
}

// The Amsterdam-local hour all follow-up/connection due-times normalize to
// (see due_at_normalized() in the DB) — so a full day's follow-ups are all
// visible together first thing, instead of trickling in at the exact hour
// of the original send throughout the day.
async function getFollowupDueHour(workspaceId) {
  const rows = await sql`SELECT value FROM app_settings WHERE workspace_id = ${workspaceId} AND key = 'followup_due_hour'`;
  const n = rows.length ? Number(rows[0].value) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 23 ? n : 4;
}

// Fallback for an Instagram lead/account with no Messaging sequence assigned
// (shouldn't normally happen — every account gets one at creation — but a
// lead predating the account system, or an account whose sequence was
// deleted out from under it, still needs somewhere to resolve to instead of
// silently vanishing from due-queries).
async function getDefaultMessageSequenceId(workspaceId) {
  const [row] = await sql`SELECT id FROM message_sequences WHERE workspace_id = ${workspaceId} AND name = 'Default' AND archived_at IS NULL`;
  return row ? row.id : null;
}

// Which leads have a follow-up due right now, grouped by (platform, phase). A
// lead is "due" once phase_started_at + the next step's day_offset has
// passed — works for both on-time and overdue (haven't opened the app in
// days). Instagram and LinkedIn each have their own phase1/2/3 content (see
// the platform column on followup_templates), so the join has to match
// platform too or a LinkedIn lead could pick up Instagram's day-offsets.
// Dismissing a follow-up/connections notification group (see POST below)
// doesn't touch any lead — there's no real record behind "48 leads to
// follow up with" to delete, it's a live count. Instead it hides that group
// until leads *newly* cross their due threshold after the dismissal, by
// filtering each group's rows to due_at > dismissed_at rather than just
// suppressing the group outright — so it reappears on its own once there's
// actually new work, not just on some arbitrary timer.
async function getNotificationDismissals(workspaceId) {
  const rows = await sql`SELECT group_key, dismissed_at FROM notification_dismissals WHERE workspace_id = ${workspaceId}`;
  const map = {};
  rows.forEach(r => { map[r.group_key] = r.dismissed_at; });
  return map;
}

app.get('/api/notifications', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const [connectionDelayDays, dueHour, defaultMessageSeqId, dismissals, reminderRows] = await Promise.all([
    getLinkedinConnectionDelayDays(workspaceId),
    getFollowupDueHour(workspaceId),
    getDefaultMessageSequenceId(workspaceId),
    getNotificationDismissals(workspaceId),
    sql`
      SELECT r.id, r.text, r.due_at, r.lead_id, l.platform, l.username, l.full_name
      FROM reminders r
      LEFT JOIN leads l ON l.id = r.lead_id AND l.deleted_at IS NULL
      WHERE r.workspace_id = ${workspaceId} AND r.due_at <= now()
      ORDER BY r.due_at ASC
    `
  ]);

  // Instagram resolves its follow-up content through the lead's account's
  // assigned Messaging sequence; LinkedIn is untouched, still the one global
  // followup_templates set — two separate queries (a single join can't
  // switch which table it hits per row) concatenated below.
  const [followupRowsIg, followupRowsLi] = await Promise.all([
    sql`
      SELECT
        l.platform AS platform,
        CASE l.stage WHEN 'phase1' THEN 1 WHEN 'phase2' THEN 2 WHEN 'phase3' THEN 3 END AS phase,
        l.account_id,
        a.username AS account_username,
        due_at_normalized(COALESCE(prev_sent.sent_at, l.phase_started_at), msf.day_offset - COALESCE(msf_prev.day_offset, 0), ${dueHour}) AS due_at
      FROM leads l
      LEFT JOIN ig_accounts a ON a.id = l.account_id
      JOIN message_sequence_followups msf
        ON msf.sequence_id = COALESCE(a.message_sequence_id, ${defaultMessageSeqId})
       AND msf.phase = CASE l.stage WHEN 'phase1' THEN 1 WHEN 'phase2' THEN 2 WHEN 'phase3' THEN 3 END
       AND msf.step = l.phase_step + 1 AND msf.step <= COALESCE(l.phase_step_cap, msf.step)
      LEFT JOIN message_sequence_followups msf_prev
        ON msf_prev.sequence_id = msf.sequence_id AND msf_prev.phase = msf.phase AND msf_prev.step = msf.step - 1
      LEFT JOIN LATERAL (
        SELECT max(created_at) AS sent_at FROM followup_sends fs
        WHERE fs.lead_id = l.id AND fs.phase = msf.phase AND fs.step = l.phase_step
      ) prev_sent ON true
      WHERE l.workspace_id = ${workspaceId} AND l.deleted_at IS NULL AND l.platform = ANY(${IG_LIKE_PLATFORMS})
        AND l.stage IN ('phase1', 'phase2', 'phase3')
        AND due_at_normalized(COALESCE(prev_sent.sent_at, l.phase_started_at), msf.day_offset - COALESCE(msf_prev.day_offset, 0), ${dueHour}) <= now()
    `,
    sql`
      SELECT
        'linkedin' AS platform,
        CASE l.stage WHEN 'phase1' THEN 1 WHEN 'phase2' THEN 2 WHEN 'phase3' THEN 3 END AS phase,
        NULL::uuid AS account_id,
        NULL AS account_username,
        due_at_normalized(COALESCE(prev_sent.sent_at, l.phase_started_at), ft.day_offset - COALESCE(ft_prev.day_offset, 0), ${dueHour}) AS due_at
      FROM leads l
      JOIN followup_templates ft
        ON ft.workspace_id = ${workspaceId}
       AND ft.platform = 'linkedin'
       AND ft.phase = CASE l.stage WHEN 'phase1' THEN 1 WHEN 'phase2' THEN 2 WHEN 'phase3' THEN 3 END
       AND ft.step = l.phase_step + 1 AND ft.step <= COALESCE(l.phase_step_cap, ft.step)
      LEFT JOIN followup_templates ft_prev
        ON ft_prev.workspace_id = ft.workspace_id AND ft_prev.platform = ft.platform
       AND ft_prev.phase = ft.phase AND ft_prev.step = ft.step - 1
      LEFT JOIN LATERAL (
        SELECT max(created_at) AS sent_at FROM followup_sends fs
        WHERE fs.lead_id = l.id AND fs.phase = ft.phase AND fs.step = l.phase_step
      ) prev_sent ON true
      WHERE l.workspace_id = ${workspaceId} AND l.deleted_at IS NULL AND l.platform = 'linkedin'
        AND l.stage IN ('phase1', 'phase2', 'phase3')
        AND due_at_normalized(COALESCE(prev_sent.sent_at, l.phase_started_at), ft.day_offset - COALESCE(ft_prev.day_offset, 0), ${dueHour}) <= now()
    `
  ]);
  const followupRows = [...followupRowsIg, ...followupRowsLi];

  // Instagram follow-ups are grouped per-account too (so each account with
  // due follow-ups gets its own notification, showing which account and
  // letting the resulting session auto-select it) — LinkedIn has no account
  // system, so it stays grouped by (platform, phase) only.
  const byKey = {};
  followupRows.forEach(r => {
    const accountPart = r.platform !== 'linkedin' ? `:${r.account_id || 'none'}` : '';
    const key = `followup:${r.platform}:${r.phase}${accountPart}`;
    const dismissedAt = dismissals[key];
    if (dismissedAt && new Date(r.due_at) <= new Date(dismissedAt)) return;
    if (!byKey[key]) {
      byKey[key] = {
        type: 'followup', groupKey: key, platform: r.platform, phase: r.phase, count: 0, earliestDue: r.due_at,
        accountId: r.platform !== 'linkedin' ? r.account_id : undefined,
        accountUsername: r.platform !== 'linkedin' ? r.account_username : undefined
      };
    }
    byKey[key].count++;
    if (new Date(r.due_at) < new Date(byKey[key].earliestDue)) byKey[key].earliestDue = r.due_at;
  });

  const connectionRows = await sql`
    SELECT due_at_normalized(phase_started_at, ${connectionDelayDays}, ${dueHour}) AS due_at
    FROM leads
    WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL AND platform = 'linkedin' AND stage = 'engaged'
      AND due_at_normalized(phase_started_at, ${connectionDelayDays}, ${dueHour}) <= now()
  `;
  const connKey = 'connections:linkedin';
  const connDismissedAt = dismissals[connKey];
  const liveConnectionRows = connDismissedAt
    ? connectionRows.filter(r => new Date(r.due_at) > new Date(connDismissedAt))
    : connectionRows;
  if (liveConnectionRows.length > 0) {
    const earliestDue = liveConnectionRows.reduce((min, r) => (new Date(r.due_at) < new Date(min) ? r.due_at : min), liveConnectionRows[0].due_at);
    byKey[connKey] = { type: 'connections', groupKey: connKey, platform: 'linkedin', count: liveConnectionRows.length, earliestDue };
  }

  const grouped = Object.values(byKey).sort((a, b) => (a.platform === b.platform ? (a.phase || 0) - (b.phase || 0) : a.platform.localeCompare(b.platform)));
  // Reminders are individual, not grouped — each has its own text, unlike
  // "N leads due" — so they're listed one per row rather than counted.
  const reminders = reminderRows.map(r => ({
    type: 'reminder', id: r.id, text: r.text, earliestDue: r.due_at,
    leadId: r.lead_id, leadPlatform: r.platform, leadUsername: r.username, leadFullName: r.full_name
  }));

  // The Instagram account-switch cooldown — computed live from saved_sessions
  // rather than a separate stored notification, same "compute from real
  // state" approach as everything else here. Kept non-null even once expired
  // (with `expired: true`) so the global banner can render a "ready" state on
  // a fresh page load, not just while the same tab counted it down live.
  const [pendingCooldown] = await sql`
    SELECT s.id AS saved_session_id, s.ig_cooldown_until, s.ig_cooldown_account_id, a.username AS account_username
    FROM saved_sessions s
    LEFT JOIN ig_accounts a ON a.id = s.ig_cooldown_account_id
    WHERE s.workspace_id = ${workspaceId} AND s.ig_cooldown_until IS NOT NULL
    ORDER BY s.ig_cooldown_until DESC
    LIMIT 1
  `;
  let igCooldown = null;
  const cooldownReadyNotifications = [];
  if (pendingCooldown) {
    const expired = new Date(pendingCooldown.ig_cooldown_until) <= new Date();
    igCooldown = {
      until: pendingCooldown.ig_cooldown_until,
      accountId: pendingCooldown.ig_cooldown_account_id,
      accountUsername: pendingCooldown.account_username,
      savedSessionId: pendingCooldown.saved_session_id,
      expired
    };
    if (expired) {
      cooldownReadyNotifications.push({
        type: 'ig_cooldown_ready',
        savedSessionId: pendingCooldown.saved_session_id,
        accountUsername: pendingCooldown.account_username,
        earliestDue: pendingCooldown.ig_cooldown_until
      });
    }
  }

  // Daily warmup activity nudges (post + scroll/engage), one pair per
  // account still genuinely in its warmup window — created lazily here (the
  // first /api/notifications call of the day for that account) rather than
  // via a cron, same as everything else time-sensitive in this app.
  const warmingUpAccounts = await getWarmingUpAccounts(workspaceId);
  const today = todayStr();
  let warmupTaskNotifications = [];
  if (warmingUpAccounts.length > 0) {
    for (const a of warmingUpAccounts) {
      const engageTarget = Math.floor(Math.random() * 301) + 600; // 600-900s = 10-15 min
      await sql`
        INSERT INTO account_warmup_tasks (id, workspace_id, account_id, date, type) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${a.id}, ${today}, 'post')
        ON CONFLICT (account_id, date, type) DO NOTHING
      `;
      await sql`
        INSERT INTO account_warmup_tasks (id, workspace_id, account_id, date, type, target_seconds) VALUES (${crypto.randomUUID()}, ${workspaceId}, ${a.id}, ${today}, 'engage', ${engageTarget})
        ON CONFLICT (account_id, date, type) DO NOTHING
      `;
    }
    const warmingUpIds = warmingUpAccounts.map(a => a.id);
    const taskRows = await sql`
      SELECT t.*, a.username AS account_username FROM account_warmup_tasks t
      JOIN ig_accounts a ON a.id = t.account_id
      WHERE t.workspace_id = ${workspaceId} AND t.date = ${today} AND t.completed_at IS NULL AND t.account_id = ANY(${warmingUpIds})
      ORDER BY t.created_at ASC
    `;
    warmupTaskNotifications = taskRows.map(r => {
      const mapped = mapWarmupTaskRow(r);
      return {
        type: r.type === 'post' ? 'warmup_post' : 'warmup_engage',
        groupKey: `warmup_${r.type}:${r.account_id}:${today}`,
        taskId: r.id,
        accountId: r.account_id,
        accountUsername: r.account_username,
        earliestDue: r.created_at,
        targetSeconds: mapped.targetSeconds,
        elapsedSeconds: mapped.elapsedSeconds,
        running: mapped.running
      };
    });
  }

  // No follow-up/connection/cooldown-ready nudges on Sundays — outreach
  // doesn't happen that day (see the streak's own Sunday-skip above), so
  // there's nothing to act on until Monday, when anything that became due
  // over the weekend shows up as normal. Reminders and warmup tasks are
  // exempt — reminders because you may have deliberately scheduled one for a
  // Sunday, warmup tasks because building the account is the one thing that
  // *should* still happen every day.
  const sundaySafeGrouped = isSundayAmsterdam() ? [] : grouped;
  const sundaySafeCooldownReady = isSundayAmsterdam() ? [] : cooldownReadyNotifications;
  res.json({ notifications: [...sundaySafeGrouped, ...reminders, ...sundaySafeCooldownReady, ...warmupTaskNotifications], igCooldown });
}));

app.post('/api/notifications/dismiss', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const { groupKey } = req.body;
  if (!groupKey) return res.status(400).json({ error: 'groupKey is required' });
  await sql`
    INSERT INTO notification_dismissals (workspace_id, group_key, dismissed_at) VALUES (${workspaceId}, ${groupKey}, now())
    ON CONFLICT (workspace_id, group_key) DO UPDATE SET dismissed_at = now()
  `;
  res.json({ ok: true });
}));

// ---------- REMINDERS ----------

function mapReminderRow(r) {
  return {
    id: r.id,
    text: r.text,
    dueAt: r.due_at,
    leadId: r.lead_id,
    leadPlatform: r.platform,
    leadUsername: r.username,
    leadFullName: r.full_name,
    createdAt: r.created_at
  };
}

app.get('/api/reminders', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const rows = await sql`
    SELECT r.id, r.text, r.due_at, r.lead_id, r.created_at, l.platform, l.username, l.full_name
    FROM reminders r
    LEFT JOIN leads l ON l.id = r.lead_id AND l.deleted_at IS NULL
    WHERE r.workspace_id = ${workspaceId}
    ORDER BY r.due_at ASC
  `;
  res.json({ reminders: rows.map(mapReminderRow) });
}));

app.post('/api/reminders', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const text = String(req.body.text || '').trim();
  const dueAt = req.body.dueAt ? new Date(req.body.dueAt) : null;
  if (!text) return res.status(400).json({ error: 'A reminder needs some text.' });
  if (!dueAt || Number.isNaN(dueAt.getTime())) return res.status(400).json({ error: 'A valid due date/time is required.' });
  const leadId = req.body.leadId || null;
  const id = crypto.randomUUID();
  await sql`
    INSERT INTO reminders (id, workspace_id, text, due_at, lead_id) VALUES (${id}, ${workspaceId}, ${text}, ${dueAt.toISOString()}, ${leadId})
  `;
  res.json({ ok: true, id });
}));

app.delete('/api/reminders/:id', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  await sql`DELETE FROM reminders WHERE id = ${req.params.id} AND workspace_id = ${workspaceId}`;
  res.json({ ok: true });
}));

// The due leads for one platform+phase, each with its exact next message pre-rendered.
app.get('/api/followups/due', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const phase = Number(req.query.phase);
  const platform = normalizeLeadPlatform(req.query.platform);
  const accountId = platform !== 'linkedin' && req.query.accountId ? req.query.accountId : null;
  if (![1, 2, 3].includes(phase)) return res.status(400).json({ error: 'phase must be 1, 2, or 3' });
  const stageVal = 'phase' + phase;
  const calendarLink = await getCalendarLink(workspaceId);

  let rows;
  if (platform !== 'linkedin') {
    const [dueHour, defaultSeqId] = await Promise.all([getFollowupDueHour(workspaceId), getDefaultMessageSequenceId(workspaceId)]);
    rows = await sql`
      SELECT l.id, l.username, l.profile_url, l.full_name, l.account_id, a.username AS account_username,
             l.followup_video_url, l.followup_video_status, l.followup_video_error, l.followup_video_name,
             ms.followup_video_enabled,
             msf.step, msf.type, msf.message, msf.media_note,
             due_at_normalized(COALESCE(prev_sent.sent_at, l.phase_started_at), msf.day_offset - COALESCE(msf_prev.day_offset, 0), ${dueHour}) AS due_at
      FROM leads l
      LEFT JOIN ig_accounts a ON a.id = l.account_id
      LEFT JOIN message_sequences ms ON ms.id = COALESCE(a.message_sequence_id, ${defaultSeqId})
      JOIN message_sequence_followups msf
        ON msf.sequence_id = COALESCE(a.message_sequence_id, ${defaultSeqId})
       AND msf.phase = ${phase} AND msf.step = l.phase_step + 1 AND msf.step <= COALESCE(l.phase_step_cap, msf.step)
      LEFT JOIN message_sequence_followups msf_prev
        ON msf_prev.sequence_id = msf.sequence_id AND msf_prev.phase = msf.phase AND msf_prev.step = msf.step - 1
      LEFT JOIN LATERAL (
        SELECT max(created_at) AS sent_at FROM followup_sends fs
        WHERE fs.lead_id = l.id AND fs.phase = msf.phase AND fs.step = l.phase_step
      ) prev_sent ON true
      WHERE l.workspace_id = ${workspaceId} AND l.deleted_at IS NULL
        AND l.platform = ${platform}
        AND l.stage = ${stageVal}
        AND due_at_normalized(COALESCE(prev_sent.sent_at, l.phase_started_at), msf.day_offset - COALESCE(msf_prev.day_offset, 0), ${dueHour}) <= now()
        AND (${accountId}::uuid IS NULL OR l.account_id = ${accountId}::uuid)
      ORDER BY due_at ASC
    `;
  } else {
    // LinkedIn — untouched, still the one global followup_templates set with
    // its own wording-variation parts system (composeFollowupMessage/
    // getFollowupPartsByPhase), no account/sequence concept to resolve.
    const [partsByStep, dueHour] = await Promise.all([getFollowupPartsByPhase(workspaceId, phase, platform), getFollowupDueHour(workspaceId)]);
    const liRows = await sql`
      SELECT l.id, l.username, l.profile_url, l.full_name,
             ft.step, ft.type, ft.message, ft.media_note,
             due_at_normalized(COALESCE(prev_sent.sent_at, l.phase_started_at), ft.day_offset - COALESCE(ft_prev.day_offset, 0), ${dueHour}) AS due_at
      FROM leads l
      JOIN followup_templates ft ON ft.workspace_id = ${workspaceId} AND ft.platform = 'linkedin' AND ft.phase = ${phase} AND ft.step = l.phase_step + 1 AND ft.step <= COALESCE(l.phase_step_cap, ft.step)
      LEFT JOIN followup_templates ft_prev
        ON ft_prev.workspace_id = ft.workspace_id AND ft_prev.platform = ft.platform
       AND ft_prev.phase = ft.phase AND ft_prev.step = ft.step - 1
      LEFT JOIN LATERAL (
        SELECT max(created_at) AS sent_at FROM followup_sends fs
        WHERE fs.lead_id = l.id AND fs.phase = ft.phase AND fs.step = l.phase_step
      ) prev_sent ON true
      WHERE l.workspace_id = ${workspaceId} AND l.deleted_at IS NULL
        AND l.platform = 'linkedin'
        AND l.stage = ${stageVal}
        AND due_at_normalized(COALESCE(prev_sent.sent_at, l.phase_started_at), ft.day_offset - COALESCE(ft_prev.day_offset, 0), ${dueHour}) <= now()
      ORDER BY due_at ASC
    `;
    const leads = liRows.map(r => ({
      id: r.id, platform, username: r.username, profileUrl: r.profile_url, fullName: r.full_name,
      accountId: null, accountUsername: null, phase, step: r.step, type: r.type, mediaNote: r.media_note,
      message: composeFollowupMessage(partsByStep[r.step], r.message, r, calendarLink)
    }));
    // No per-day cap for LinkedIn — it has no account/daily-limit concept for
    // this to free up capacity against, so it stays fully uncapped as before.
    return res.json({ leads, trueDueCount: leads.length, cap: null, accountUsername: null });
  }

  const leads = rows.map(r => ({
    id: r.id,
    platform,
    username: r.username,
    profileUrl: r.profile_url,
    fullName: r.full_name,
    accountId: r.account_id,
    accountUsername: r.account_username,
    phase,
    step: r.step,
    type: r.type,
    mediaNote: r.media_note,
    // No wording-variation system for the new sequence model — one message
    // per step, composeFollowupMessage's no-componentGroups fallback path.
    message: composeFollowupMessage(null, r.message, r, calendarLink),
    // Only ever true for phase 1's first follow-up step — that's the only
    // one this feature covers (see render-followup-video). Exposed per-lead
    // (not just per-request) since different leads in the same queue can be
    // on accounts assigned different Messaging sequences.
    followupVideoEnabled: phase === 1 && r.step === 1 && !!r.followup_video_enabled,
    followupVideoUrl: r.followup_video_url,
    followupVideoStatus: r.followup_video_status,
    followupVideoError: r.followup_video_error,
    followupVideoName: r.followup_video_name
  }));
  const trueDueCount = leads.length;
  // Captured from the full (unsliced) list — survives the cap slicing the
  // visible leads down to zero, which would otherwise lose the "sending as
  // @account" context entirely once today's cap is fully used up.
  const accountUsername = leads[0] ? leads[0].accountUsername : null;
  let cap = null;
  let slicedLeads = leads;
  if (accountId) {
    const [capRow] = await sql`SELECT cap FROM followup_daily_caps WHERE workspace_id = ${workspaceId} AND account_id = ${accountId} AND phase = ${phase} AND date = ${todayStr()}`;
    if (capRow) {
      cap = Number(capRow.cap);
      const [{ count: sentTodayForPhase }] = await sql`
        SELECT count(*)::int AS count FROM followup_sends
        WHERE workspace_id = ${workspaceId} AND account_id = ${accountId} AND phase = ${phase} AND date = ${todayStr()}
      `;
      const remainingForToday = Math.max(0, cap - sentTodayForPhase);
      slicedLeads = leads.slice(0, remainingForToday);
    }
  }
  res.json({ leads: slicedLeads, trueDueCount, cap, accountUsername });
}));

// Sets how many of today's due follow-ups (for one account + phase) the
// user actually intends to send today — anything beyond that no longer
// gets reserved out of the account's daily send capacity (see the
// pendingByAccount clamp in GET /api/accounts and the sync-to-accounts
// daily-goal SUM in /api/home), freeing it up for new cold sends instead.
// Upserted per (workspace, account, phase, day) — defaults to "assume
// every due follow-up goes out today" until the user sets this explicitly.
app.put('/api/followups/cap', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const accountId = req.body.accountId;
  const phase = Number(req.body.phase);
  const cap = Math.round(Number(req.body.cap));
  if (!accountId) return res.status(400).json({ error: 'accountId is required.' });
  if (![1, 2, 3].includes(phase)) return res.status(400).json({ error: 'phase must be 1, 2, or 3' });
  if (!Number.isFinite(cap) || cap < 0) return res.status(400).json({ error: 'A valid, non-negative cap is required.' });
  const today = todayStr();
  await sql`
    INSERT INTO followup_daily_caps (id, workspace_id, account_id, phase, date, cap)
    VALUES (${crypto.randomUUID()}, ${workspaceId}, ${accountId}, ${phase}, ${today}, ${cap})
    ON CONFLICT (workspace_id, account_id, phase, date) DO UPDATE SET cap = ${cap}, updated_at = now()
  `;
  res.json({ ok: true });
}));

// The LinkedIn leads whose connection-request delay has elapsed since being
// marked "Engaged" — no message to compose, this just drives the simple
// swipeable "Connected / Delete" session (see public/app.js).
app.get('/api/linkedin/connections/due', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const [connectionDelayDays, dueHour] = await Promise.all([getLinkedinConnectionDelayDays(workspaceId), getFollowupDueHour(workspaceId)]);
  const rows = await sql`
    SELECT id, full_name, profile_url, headline
    FROM leads
    WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL AND platform = 'linkedin' AND stage = 'engaged'
      AND due_at_normalized(phase_started_at, ${connectionDelayDays}, ${dueHour}) <= now()
    ORDER BY phase_started_at ASC
  `;
  res.json({ leads: rows.map(r => ({ id: r.id, fullName: r.full_name, profileUrl: r.profile_url, headline: r.headline })) });
}));

// Logs the send (for analytics) and advances the lead to that step.
app.post('/api/leads/:id/followup-sent', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const { id } = req.params;
  const phase = Number(req.body.phase);
  const step = Number(req.body.step);
  if (![1, 2, 3].includes(phase) || !step) {
    return res.status(400).json({ error: 'phase and step are required' });
  }
  const [lead] = await sql`SELECT username, profile_url, account_id, followup_video_url FROM leads WHERE id = ${id} AND workspace_id = ${workspaceId} AND deleted_at IS NULL`;
  if (!lead) return res.status(404).json({ error: 'Lead not found' });

  await sql`
    INSERT INTO followup_sends (id, workspace_id, lead_id, username, profile_url, phase, step, message, date, account_id)
    VALUES (${crypto.randomUUID()}, ${workspaceId}, ${id}, ${lead.username}, ${lead.profile_url}, ${phase}, ${step}, ${req.body.message || ''}, ${todayStr()}, ${lead.account_id})
  `;
  // The phase-1/step-1 follow-up video (if this lead had one) has done its
  // job the moment step 1 actually sends — same cleanup the stage-change
  // handler does for every other way a lead can leave it behind (see PATCH
  // /api/leads/:id), just triggered by "sent" instead of "moved stage".
  if (phase === 1 && step === 1 && lead.followup_video_url) {
    await deleteVideoBlobs([lead.followup_video_url]);
  }
  await sql`
    UPDATE leads SET phase_step = ${step}, updated_at = now()
      ${phase === 1 && step === 1 && lead.followup_video_url ? sql`, followup_video_url = NULL, followup_video_status = NULL, followup_video_name = NULL` : sql``}
    WHERE id = ${id} AND workspace_id = ${workspaceId} AND deleted_at IS NULL
  `;

  // Phase-1 follow-ups are sent from the same account as the original cold
  // message and count just as much toward its daily cap — surfaced here as a
  // plain warning (not blocked) since the real prevention already happened
  // up front via effectiveRemainingForNewSends when the session was started.
  let accountTodaySentCount = null, accountDailyLimit = null;
  if (phase === 1 && lead.account_id) {
    const today = todayStr();
    const [account] = await sql`SELECT daily_limit FROM ig_accounts WHERE id = ${lead.account_id} AND workspace_id = ${workspaceId}`;
    if (account) {
      const [{ count: outreachCount }] = await sql`SELECT count(*)::int AS count FROM outreaches WHERE account_id = ${lead.account_id} AND workspace_id = ${workspaceId} AND status = 'sent' AND date = ${today}`;
      const [{ count: followupCount }] = await sql`SELECT count(*)::int AS count FROM followup_sends WHERE account_id = ${lead.account_id} AND workspace_id = ${workspaceId} AND phase = 1 AND date = ${today}`;
      accountTodaySentCount = outreachCount + followupCount;
      accountDailyLimit = account.daily_limit;
    }
  }
  res.json({ ok: true, accountId: lead.account_id, accountTodaySentCount, accountDailyLimit });
}));

// ---------- SETTINGS ----------

// Instagram's initial-message category system (message_templates/
// message_template_parts, 6 stats-suggested categories x 4 recombinable
// slots) is retired — replaced by the one-message-per-Messaging-sequence
// first-message block, so the Settings card that edited category labels and
// its PUT endpoint are gone. The GET below stays: LinkedIn stores its own
// single fixed template in this same table (no suggestion, always been just
// one row) and still needs it, loaded via loadTemplatesFromServer('linkedin')
// — nothing about LinkedIn's template system is changing here.
app.get('/api/settings/templates', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const platform = req.query.platform === 'linkedin' ? 'linkedin' : 'instagram';
  const templates = await sql`SELECT id, label FROM message_templates WHERE workspace_id = ${workspaceId} AND platform = ${platform} ORDER BY sort_order`;
  const parts = await sql`SELECT id, template_id, slot, text FROM message_template_parts WHERE workspace_id = ${workspaceId} ORDER BY template_id, slot, sort_order`;
  res.json({
    templates: templates.map(t => {
      const forTemplate = parts.filter(p => p.template_id === t.id);
      const bySlot = {};
      for (const slot of ['opener', 'hook', 'value', 'cta']) {
        bySlot[slot] = forTemplate.filter(p => p.slot === slot).map(p => ({ id: p.id, text: p.text }));
      }
      return { id: t.id, label: t.label, parts: bySlot };
    })
  });
}));

// Edits LinkedIn's single first-message opener — the one piece of the
// (otherwise retired) message_templates/message_template_parts system
// LinkedIn still actually depends on at send time (see the GET above and
// templates.js/renderMessageText). It had no editing UI at all since the
// Settings card for Instagram's old category system went away — this is a
// dedicated endpoint for just this one template/slot rather than reviving
// that whole generic editor for what's really a single message box.
// Looked up by (workspace_id, platform) rather than a hardcoded template id
// — message_templates.id is a bare, globally-unique text primary key (not
// scoped per workspace), so a literal shared id like 'linkedin_opener'
// would collide if another workspace ever needed its own row.
app.put('/api/settings/templates/linkedin-opener', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const text = String(req.body.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Message text is required.' });

  const [template] = await sql`SELECT id FROM message_templates WHERE workspace_id = ${workspaceId} AND platform = 'linkedin' LIMIT 1`;
  let templateId = template ? template.id : null;
  if (!templateId) {
    templateId = crypto.randomUUID();
    await sql`INSERT INTO message_templates (id, workspace_id, platform, label, sort_order) VALUES (${templateId}, ${workspaceId}, 'linkedin', 'LinkedIn opener', 0)`;
  }

  const [existingPart] = await sql`
    SELECT id FROM message_template_parts
    WHERE workspace_id = ${workspaceId} AND template_id = ${templateId} AND slot = 'opener'
    ORDER BY sort_order LIMIT 1
  `;
  if (existingPart) {
    await sql`UPDATE message_template_parts SET text = ${text}, updated_at = now() WHERE id = ${existingPart.id} AND workspace_id = ${workspaceId}`;
  } else {
    await sql`
      INSERT INTO message_template_parts (id, workspace_id, template_id, slot, text, sort_order)
      VALUES (${crypto.randomUUID()}, ${workspaceId}, ${templateId}, 'opener', ${text}, 0)
    `;
  }
  res.json({ ok: true, text });
}));

// Instagram's follow-up sequence now lives per Messaging sequence (see
// /api/message-sequences) — these two endpoints are LinkedIn-only going
// forward, its own global followup_templates set unchanged.
app.get('/api/settings/followups', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const platform = 'linkedin';
  const rows = await sql`SELECT phase, step, day_offset, type, message, media_note FROM followup_templates WHERE workspace_id = ${workspaceId} AND platform = ${platform} ORDER BY phase, step`;
  res.json({
    followups: rows.map(r => ({
      phase: r.phase, step: r.step, dayOffset: r.day_offset,
      type: r.type, message: r.message, mediaNote: r.media_note
    }))
  });
}));

app.put('/api/settings/followups/:phase/:step', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const phase = Number(req.params.phase);
  const step = Number(req.params.step);
  const platform = 'linkedin';
  const { dayOffset, type, message, mediaNote } = req.body;
  const sets = []; const params = []; let i = 1;
  if (dayOffset !== undefined) {
    // Matches the input's own min="0" — without this, a negative or
    // non-numeric value (NaN) could reach the day_offset column and produce
    // a due-date that's always in the past (or a raw SQL error for NaN).
    const clamped = Math.max(0, Math.round(Number(dayOffset)) || 0);
    sets.push(`day_offset = $${i++}`); params.push(clamped);
  }
  if (type !== undefined) { sets.push(`type = $${i++}`); params.push(type); }
  if (message !== undefined) { sets.push(`message = $${i++}`); params.push(message); }
  if (mediaNote !== undefined) { sets.push(`media_note = $${i++}`); params.push(mediaNote); }
  if (sets.length === 0) return res.json({ ok: true });
  sets.push('updated_at = now()');
  params.push(workspaceId, platform, phase, step);
  await sql.query(`UPDATE followup_templates SET ${sets.join(', ')} WHERE workspace_id = $${i++} AND platform = $${i++} AND phase = $${i++} AND step = $${i}`, params);
  res.json({ ok: true });
}));

app.get('/api/settings/app', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const rows = await sql`SELECT key, value FROM app_settings WHERE workspace_id = ${workspaceId}`;
  const settings = {};
  rows.forEach(r => { settings[r.key] = r.value; });
  res.json({ settings });
}));

app.put('/api/settings/app', asyncRoute(async (req, res) => {
  const workspaceId = await getWorkspaceId(req);
  const { calendarLink, viewsThreshold, linkedinConnectionDelayDays, followupDueHour, dailyGoalInstagram, dailyGoalInstagramSync, dailyGoalLinkedin } = req.body;
  if (calendarLink !== undefined) {
    await sql`
      INSERT INTO app_settings (workspace_id, key, value) VALUES (${workspaceId}, 'calendar_link', ${calendarLink})
      ON CONFLICT (workspace_id, key) DO UPDATE SET value =${calendarLink}
    `;
  }
  if (viewsThreshold !== undefined) {
    await sql`
      INSERT INTO app_settings (workspace_id, key, value) VALUES (${workspaceId}, 'views_threshold', ${String(viewsThreshold)})
      ON CONFLICT (workspace_id, key) DO UPDATE SET value =${String(viewsThreshold)}
    `;
  }
  if (linkedinConnectionDelayDays !== undefined) {
    const clamped = Math.max(0, Math.round(Number(linkedinConnectionDelayDays)) || 0);
    await sql`
      INSERT INTO app_settings (workspace_id, key, value) VALUES (${workspaceId}, 'linkedin_connection_delay_days', ${String(clamped)})
      ON CONFLICT (workspace_id, key) DO UPDATE SET value =${String(clamped)}
    `;
  }
  if (followupDueHour !== undefined) {
    const clamped = Math.min(23, Math.max(0, Math.round(Number(followupDueHour)) || 0));
    await sql`
      INSERT INTO app_settings (workspace_id, key, value) VALUES (${workspaceId}, 'followup_due_hour', ${String(clamped)})
      ON CONFLICT (workspace_id, key) DO UPDATE SET value =${String(clamped)}
    `;
  }
  if (dailyGoalInstagram !== undefined) {
    const clamped = Math.max(0, Math.round(Number(dailyGoalInstagram)) || 0);
    await sql`
      INSERT INTO app_settings (workspace_id, key, value) VALUES (${workspaceId}, 'daily_goal_instagram', ${String(clamped)})
      ON CONFLICT (workspace_id, key) DO UPDATE SET value =${String(clamped)}
    `;
  }
  if (dailyGoalInstagramSync !== undefined) {
    const value = dailyGoalInstagramSync ? 'true' : 'false';
    await sql`
      INSERT INTO app_settings (workspace_id, key, value) VALUES (${workspaceId}, 'daily_goal_instagram_sync', ${value})
      ON CONFLICT (workspace_id, key) DO UPDATE SET value =${value}
    `;
  }
  if (dailyGoalLinkedin !== undefined) {
    const clamped = Math.max(0, Math.round(Number(dailyGoalLinkedin)) || 0);
    await sql`
      INSERT INTO app_settings (workspace_id, key, value) VALUES (${workspaceId}, 'daily_goal_linkedin', ${String(clamped)})
      ON CONFLICT (workspace_id, key) DO UPDATE SET value =${String(clamped)}
    `;
  }
  res.json({ ok: true });
}));

// Catches body-parser errors (e.g. payload too large) and anything else
// that reaches next(err), so the client always gets JSON back instead of
// Express's default HTML error page.
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(err.status || 500).json({ error: err.message || 'Something went wrong on the server.' });
});

const PORT = process.env.PORT || 4173;
app.listen(PORT, () => {
  console.log(`Outreach tool running at http://localhost:${PORT}`);
});
