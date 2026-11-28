/**
 * IDARATI Company - Production Web Server & Database API
 * Supports Railway PostgreSQL (DATABASE_URL), Google Sheets backup, and Meta Pixel CAPI.
 */

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Database initialization
let pool = null;
let dbType = 'none';
let dbConnected = false;
let dbInitError = null;
const dataDir = path.join(__dirname, 'data');
const fallbackDbFile = path.join(dataDir, 'leads.json');
const fallbackEventsFile = path.join(dataDir, 'events.json');
const fallbackUsersFile = path.join(dataDir, 'users.json');

const databaseUrl = process.env.DATABASE_URL || process.env.DATABASE_PUBLIC_URL || process.env.PGURL;

if (databaseUrl && (databaseUrl.startsWith('postgres://') || databaseUrl.startsWith('postgresql://'))) {
  try {
    const { Pool } = require('pg');
    const isLocalhost = databaseUrl.includes('localhost') || databaseUrl.includes('127.0.0.1');
    pool = new Pool({
      connectionString: databaseUrl,
      ssl: isLocalhost ? false : { rejectUnauthorized: false }
    });
    dbType = 'postgres';
    console.log('[DB] PostgreSQL pool initialized from DATABASE_URL');
  } catch (err) {
    console.error('[DB] Failed to load pg module, falling back to JSON:', err.message);
  }
}

// SQL expression to normalize Algerian phones (strips non-digits and leading +213/00213/0)
const PG_PHONE_EXPR = "REGEXP_REPLACE(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), '^(00213|213)?0*', '')";

// Helper: Canonical Algerian phone digits key for deduplication
function phoneKey(p) {
  if (!p) return '';
  let s = String(p).replace(/\D/g, '');
  if (s.startsWith('00213')) s = s.slice(5);
  else if (s.startsWith('213')) s = s.slice(3);
  s = s.replace(/^0+/, '');
  return s;
}

// Helper: Clean raw phone formatting
function normalizePhone(p) {
  if (!p) return '';
  return String(p).replace(/[\s.\-()']/g, '').trim();
}

// Helper: Strip automated noise/resend banners and return unique note segments
function sanitizeNoteSegments(raw) {
  const seen = new Set();
  const cleanList = [];
  for (const seg of String(raw || '').split('|')) {
    const clean = seg.trim();
    if (!clean) continue;
    if (/^إعادة إرسال طلب/i.test(clean)) continue;
    if (/^Nouvelle soumission avec le même numéro$/i.test(clean)) continue;
    if (/^Importé\s*\(/i.test(clean)) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    cleanList.push(clean);
  }
  return cleanList;
}

// Helper: Merge pipe-separated notes while deduplicating identical segments in order
function mergeUniqueNotes(existingNotes, incomingNotes) {
  const seen = new Set();
  const merged = [];
  const added = [];
  for (const clean of sanitizeNoteSegments(existingNotes)) {
    seen.add(clean);
    merged.push(clean);
  }
  for (const clean of sanitizeNoteSegments(incomingNotes)) {
    if (seen.has(clean)) continue;
    seen.add(clean);
    merged.push(clean);
    added.push(clean);
  }
  return {
    merged: merged.join(' | '),
    addedNote: added.join(' | ')
  };
}

/**
 * Compute lead/event repair operations once so PostgreSQL and JSON fallback run identical logic.
 */
function buildHistoryCleanupPlan(leadRows, eventRows) {
  const leadById = new Map();
  const leadUpdates = [];

  for (const l of leadRows) {
    leadById.set(String(l.id), l);
    let nextPhone = l.phone || '';
    const digits = nextPhone.replace(/\D/g, '');
    if (digits.length === 9 && /^[567]/.test(digits)) {
      nextPhone = '0' + digits;
    }
    const nextNotes = sanitizeNoteSegments(l.notes).join(' | ');
    if (nextPhone !== (l.phone || '') || nextNotes !== (l.notes || '')) {
      leadUpdates.push({ id: l.id, phone: nextPhone, notes: nextNotes });
    }
  }

  const eventsByLead = new Map();
  const orderedEvents = [...eventRows].sort(
    (a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0) || String(a.id).localeCompare(String(b.id))
  );
  for (const ev of orderedEvents) {
    const lid = String(ev.lead_id || '');
    if (!eventsByLead.has(lid)) eventsByLead.set(lid, []);
    eventsByLead.get(lid).push(ev);
  }

  const eventUpdates = [];
  const deleteEventIds = [];

  for (const [lid, evList] of eventsByLead.entries()) {
    const lead = leadById.get(lid);
    const leadSource = String(lead?.source || '').toLowerCase();
    const seenNoteSegments = new Set();
    let keptCreation = false;
    const lastActionTs = { appel: 0, whatsapp: 0 };

    const sorted = [
      ...evList.filter(e => e.type === 'creation'),
      ...evList.filter(e => e.type !== 'creation')
    ];

    for (const ev of sorted) {
      if (ev.type === 'creation') {
        if (keptCreation) {
          deleteEventIds.push(ev.id);
          continue;
        }
        keptCreation = true;
        const cleanSegs = sanitizeNoteSegments(ev.note);
        cleanSegs.forEach(s => seenNoteSegments.add(s));
        const cleanNote = (ev.note === 'Création manuelle') ? 'Création manuelle' : cleanSegs.join(' | ');

        let nextAuteur = ev.auteur || 'Admin';
        if (leadSource.includes('sheet') || leadSource.includes('csv') || leadSource.includes('import') || leadSource.includes('local')) {
          if (nextAuteur === 'Admin' || nextAuteur === 'Import') nextAuteur = 'Google Sheets';
        } else if (lead && leadSource !== 'direct' && leadSource !== 'dashboard' && nextAuteur === 'Admin') {
          nextAuteur = 'Landing page';
        }

        if (cleanNote !== (ev.note || '') || nextAuteur !== (ev.auteur || '')) {
          eventUpdates.push({ id: ev.id, note: cleanNote, auteur: nextAuteur });
        }
      } else if (ev.type === 'note') {
        const unseenSegs = sanitizeNoteSegments(ev.note).filter(s => !seenNoteSegments.has(s));
        if (!unseenSegs.length) {
          deleteEventIds.push(ev.id);
          continue;
        }
        unseenSegs.forEach(s => seenNoteSegments.add(s));
        const mergedNote = unseenSegs.join(' | ');
        if (mergedNote !== (ev.note || '')) {
          eventUpdates.push({ id: ev.id, note: mergedNote, auteur: ev.auteur || 'Admin' });
        }
      } else if (ev.type === 'appel' || ev.type === 'whatsapp') {
        const ts = new Date(ev.created_at || 0).getTime() || 0;
        if (lastActionTs[ev.type] && Math.abs(ts - lastActionTs[ev.type]) <= 15000) {
          deleteEventIds.push(ev.id);
          continue;
        }
        lastActionTs[ev.type] = ts;
      }
    }
  }

  return { leadUpdates, eventUpdates, deleteEventIds };
}

// Auto-clean corrupted sync/history records once on startup (phones, duplicated notes, resend noise, rapid double calls)
async function cleanCorruptedHistoryAndLeads() {
  if (pool) {
    const leadsRes = await pool.query('SELECT id, phone, notes, source, created_at FROM leads');
    const eventsRes = await pool.query('SELECT id, lead_id, type, note, auteur, created_at FROM events ORDER BY created_at ASC, id ASC');
    const plan = buildHistoryCleanupPlan(leadsRes.rows, eventsRes.rows);

    for (const u of plan.leadUpdates) {
      await pool.query('UPDATE leads SET phone = $1, notes = $2 WHERE id = $3', [u.phone, u.notes, u.id]);
    }
    for (const u of plan.eventUpdates) {
      await pool.query('UPDATE events SET note = $1, auteur = $2 WHERE id = $3', [u.note, u.auteur, u.id]);
    }
    if (plan.deleteEventIds.length > 0) {
      await pool.query('DELETE FROM events WHERE id = ANY($1::text[])', [plan.deleteEventIds]);
    }
    if (plan.leadUpdates.length || plan.eventUpdates.length || plan.deleteEventIds.length) {
      console.log(`[DB] Auto-cleaned corrupted data: ${plan.leadUpdates.length} leads fixed, ${plan.eventUpdates.length} events cleaned, ${plan.deleteEventIds.length} duplicate/noise events deleted.`);
    }
  } else {
    const fLeads = readFallbackLeads();
    const fEvents = readFallbackEvents();
    const plan = buildHistoryCleanupPlan(fLeads, fEvents);

    if (plan.leadUpdates.length) {
      const updById = new Map(plan.leadUpdates.map(u => [String(u.id), u]));
      for (const l of fLeads) {
        const u = updById.get(String(l.id));
        if (u) { l.phone = u.phone; l.notes = u.notes; }
      }
      writeFallbackLeads(fLeads);
    }
    if (plan.eventUpdates.length || plan.deleteEventIds.length) {
      const evUpdById = new Map(plan.eventUpdates.map(u => [String(u.id), u]));
      const delSet = new Set(plan.deleteEventIds.map(String));
      const cleaned = [];
      for (const ev of fEvents) {
        if (delSet.has(String(ev.id))) continue;
        const u = evUpdById.get(String(ev.id));
        if (u) { ev.note = u.note; ev.auteur = u.auteur; }
        cleaned.push(ev);
      }
      writeFallbackEvents(cleaned);
    }
  }
}

// Authoritative calendar dates (DD/MM/YYYY -> YYYY-MM-DD) from CRM PDF export (63 records, 28/11/2026 19:42)
// Only updates already-existing DB leads matching by phone; never inserts missing or deletes unmatched rows.
const PDF_HISTORICAL_DATES = {
  '667139437': '2026-11-26', // #1 alaa dinne
  '770707680': '2026-11-26', // #2
  '554099999': '2026-11-26', // #3
  '655141779': '2026-11-26', // #4
  '660138988': '2026-11-26', // #5
  '555438865': '2026-11-26', // #6 BOUSMAHA
  '774191560': '2026-11-26', // #7 belabed karim
  '551943147': '2026-11-26', // #8
  '772439794': '2026-11-26', // #9 MR HICHAM
  '542097535': '2026-11-26', // #10 مكيد غانم
  '672679327': '2026-11-25', // #11 بن علية احمد
  '673705253': '2026-11-25', // #12 Hicham Benhamdi
  '771442354': '2026-11-25', // #13 دهيني
  '791145886': '2026-11-26', // #14 Imad
  '666702961': '2026-11-26', // #15 DJEBAILI KHALED
  '797022164': '2026-11-25', // #16 abdelmalek mohamed salhi
  '666759352': '2026-11-25', // #17 AMIR
  '540048713': '2026-11-25', // #18
  '553003638': '2026-11-25', // #19 OUMECHOUK YOUCEF
  '557431462': '2026-11-25', // #20 Makhloufi Amel
  '777284962': '2026-11-25', // #21
  '549489793': '2026-11-24', // #22
  '556538705': '2026-11-24', // #23
  '33676009861': '2026-11-25', // #24 مباركي عبد الرحيم
  '656878903': '2026-11-25', // #25 Boubakar Saib
  '777284928': '2026-11-25', // #26 ايمن صحراوي
  '550095962': '2026-11-23', // #27 Mouhammed ALi Belkheiri
  '770800536': '2026-11-23', // #28 جمال
  '668400633': '2026-11-23', // #29 محمد الأمين عقون
  '798384213': '2026-11-24', // #30 ishak Hemici
  '550814122': '2026-11-24', // #31 ballout lazhar
  '550532648': '2026-11-24', // #32 خرشوش كريم Kherchouche
  '675251328': '2026-11-24', // #33 زائدة سمير
  '555376193': '2026-11-24', // #34 Sofiane Biskou
  '540342595': '2026-11-24', // #35 El Hadj Abdelkader Mansour Ouahchia
  '665906780': '2026-11-24', // #36 محمد مجدوبي
  '675757407': '2026-11-24', // #37 Islam Mohamed
  '791002340': '2026-11-24', // #38 ياسين
  '770915253': '2026-11-24', // #39 fateh
  '551057421': '2026-11-24', // #40 KM PRO
  '555228848': '2026-11-24', // #41 YACINE KADRI
  '661969680': '2026-11-24', // #42
  '540738765': '2026-11-24', // #43 JALIL NASSIM
  '550909615': '2026-11-24', // #44 MAHMOUDI MUSTAPHA
  '674223100': '2026-11-24', // #45 HICHEM CHEHH
  '772958376': '2026-11-24', // #46 YACINE LAZREG
  '661813395': '2026-11-24', // #47 بن برايم رضوان
  '560092071': '2026-11-24', // #48 جعدي نيبيل
  '776836624': '2026-11-24', // #49 Kaced sami
  '797303402': '2026-11-24', // #50 شمام علاء الدين
  '540143164': '2026-11-24', // #51 شيماء بلخطاب
  '675619199': '2026-11-24', // #52 Hadj MAHAMMED
  '559407512': '2026-11-23', // #53 جيهان
  '770881980': '2026-11-22', // #54 فريد
  '564143771': '2026-11-22', // #55 دحان سيداحمد مالك
  '672979769': '2026-11-22', // #56 Imen Abdouahad
  '781799943': '2026-11-22', // #57 Merouane
  '243899639009': '2026-11-22', // #58 Jonathan Ralif Ongeni
  '557772151': '2026-10-22', // #59 LAROUCI NASSEREDDINE
  '771034952': '2026-10-23', // #60 Mld
  '558576243': '2026-10-23', // #61 Ali Sky
  '792581917': '2026-10-23', // #62 Abdelkader Addad
  '791226500': '2026-10-23'  // #63 مخناش مصطفى
};

/**
 * Replace calendar YYYY-MM-DD in Africa/Algiers (UTC+1 fixed) while keeping existing HH:MM:SS.ms verbatim.
 */
function replaceAlgiersDateKeepingTime(existingDate, targetYmd) {
  if (!targetYmd) return null;
  const baseMs = existingDate ? new Date(existingDate).getTime() : NaN;
  if (isNaN(baseMs)) return null;
  const algiers = new Date(baseMs + 3600000);
  const pad2 = n => String(n).padStart(2, '0');
  const curYmd = `${algiers.getUTCFullYear()}-${pad2(algiers.getUTCMonth() + 1)}-${pad2(algiers.getUTCDate())}`;
  if (curYmd === targetYmd) return null;
  const [yr, mo, day] = targetYmd.split('-').map(Number);
  const nextUtcMs = Date.UTC(yr, mo - 1, day, algiers.getUTCHours(), algiers.getUTCMinutes(), algiers.getUTCSeconds(), algiers.getUTCMilliseconds()) - 3600000;
  return new Date(nextUtcMs).toISOString();
}

function buildPdfDateRepairPlan(leadRows, eventRows) {
  const leadUpdates = [];
  const targetByLeadId = new Map();

  for (const l of leadRows) {
    let key = phoneKey(l.phone);
    if (key.startsWith('00')) key = key.slice(2);
    const targetYmd = PDF_HISTORICAL_DATES[key];
    if (!targetYmd) continue;
    targetByLeadId.set(String(l.id), targetYmd);
    const nextIso = replaceAlgiersDateKeepingTime(l.created_at, targetYmd);
    if (nextIso) {
      leadUpdates.push({ id: l.id, created_at: nextIso });
    }
  }

  const eventUpdates = [];
  for (const ev of eventRows) {
    if (ev.type !== 'creation') continue;
    const targetYmd = targetByLeadId.get(String(ev.lead_id));
    if (!targetYmd) continue;
    const nextIso = replaceAlgiersDateKeepingTime(ev.created_at, targetYmd);
    if (nextIso) {
      eventUpdates.push({ id: ev.id, created_at: nextIso });
    }
  }

  return { leadUpdates, eventUpdates };
}

async function applyPdfDateRepairs() {
  if (pool) {
    const leadsRes = await pool.query('SELECT id, phone, created_at FROM leads');
    const eventsRes = await pool.query("SELECT id, lead_id, type, created_at FROM events WHERE type = 'creation'");
    const plan = buildPdfDateRepairPlan(leadsRes.rows, eventsRes.rows);
    for (const u of plan.leadUpdates) {
      await pool.query('UPDATE leads SET created_at = $1 WHERE id = $2', [u.created_at, u.id]);
    }
    for (const u of plan.eventUpdates) {
      await pool.query('UPDATE events SET created_at = $1 WHERE id = $2', [u.created_at, u.id]);
    }
    if (plan.leadUpdates.length || plan.eventUpdates.length) {
      console.log(`[DB] Repaired PDF dates (kept existing hours): ${plan.leadUpdates.length} leads, ${plan.eventUpdates.length} creation events.`);
    }
  } else {
    const fLeads = readFallbackLeads();
    const fEvents = readFallbackEvents();
    const plan = buildPdfDateRepairPlan(fLeads, fEvents);
    if (plan.leadUpdates.length) {
      const updById = new Map(plan.leadUpdates.map(u => [String(u.id), u.created_at]));
      for (const l of fLeads) {
        const nextTs = updById.get(String(l.id));
        if (nextTs) l.created_at = nextTs;
      }
      writeFallbackLeads(fLeads);
    }
    if (plan.eventUpdates.length) {
      const evById = new Map(plan.eventUpdates.map(u => [String(u.id), u.created_at]));
      for (const ev of fEvents) {
        const nextTs = evById.get(String(ev.id));
        if (nextTs) ev.created_at = nextTs;
      }
      writeFallbackEvents(fEvents);
    }
  }
}

function getDefaultPin() {
  return (process.env.ADMIN_PIN || 'admin2026').trim();
}

// Auto-create PostgreSQL tables (leads, events, users) and seed defaults
async function initDb() {
  if (pool) {
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS leads (
          id VARCHAR(128) PRIMARY KEY,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          full_name VARCHAR(255) NOT NULL,
          company_name VARCHAR(255),
          activity VARCHAR(255),
          phone VARCHAR(64) NOT NULL,
          email VARCHAR(255),
          wilaya VARCHAR(64),
          lang VARCHAR(16) DEFAULT 'ar',
          source TEXT,
          page TEXT,
          status VARCHAR(64) DEFAULT 'Nouveau',
          notes TEXT,
          service VARCHAR(255),
          amount VARCHAR(64),
          fbp VARCHAR(255),
          fbc VARCHAR(255),
          date_rappel VARCHAR(64),
          type_rappel VARCHAR(32),
          rappel_statut VARCHAR(32),
          tentatives INTEGER DEFAULT 0
        );
        ALTER TABLE leads ADD COLUMN IF NOT EXISTS service VARCHAR(255);
        ALTER TABLE leads ADD COLUMN IF NOT EXISTS amount VARCHAR(64);
        ALTER TABLE leads ADD COLUMN IF NOT EXISTS fbp VARCHAR(255);
        ALTER TABLE leads ADD COLUMN IF NOT EXISTS fbc VARCHAR(255);
        ALTER TABLE leads ADD COLUMN IF NOT EXISTS page TEXT;
        ALTER TABLE leads ADD COLUMN IF NOT EXISTS date_rappel VARCHAR(64);
        ALTER TABLE leads ADD COLUMN IF NOT EXISTS type_rappel VARCHAR(32);
        ALTER TABLE leads ADD COLUMN IF NOT EXISTS rappel_statut VARCHAR(32);
        ALTER TABLE leads ADD COLUMN IF NOT EXISTS tentatives INTEGER DEFAULT 0;
        CREATE INDEX IF NOT EXISTS idx_leads_phone ON leads(phone);
        CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status);

        CREATE TABLE IF NOT EXISTS events (
          id VARCHAR(128) PRIMARY KEY,
          lead_id VARCHAR(128) NOT NULL,
          type VARCHAR(64) NOT NULL,
          ancien_statut VARCHAR(64),
          nouveau_statut VARCHAR(64),
          note TEXT,
          date_rappel VARCHAR(64),
          auteur VARCHAR(128),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_events_lead_id ON events(lead_id);
        CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at DESC);

        CREATE TABLE IF NOT EXISTS users (
          id SERIAL PRIMARY KEY,
          username VARCHAR(64) UNIQUE NOT NULL,
          pin VARCHAR(128) NOT NULL,
          full_name VARCHAR(128) NOT NULL,
          role VARCHAR(32) DEFAULT 'admin',
          active BOOLEAN DEFAULT TRUE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
      `);

      // Seed default admin user if users table is empty
      await pool.query(
        `INSERT INTO users (username, pin, full_name, role, active)
         VALUES ('admin', $1, 'Admin', 'admin', TRUE)
         ON CONFLICT (username) DO NOTHING`,
        [getDefaultPin()]
      );

      // Ensure every existing lead has a baseline 'creation' event
      await pool.query(`
        INSERT INTO events (id, lead_id, type, ancien_statut, nouveau_statut, note, date_rappel, auteur, created_at)
        SELECT
          'ev-init-' || l.id,
          l.id,
          'creation',
          '',
          COALESCE(l.status, 'Nouveau'),
          COALESCE(l.notes, ''),
          '',
          CASE
            WHEN l.source IN ('google_sheet', 'google_sheet_import') THEN 'Google Sheets'
            WHEN l.source IN ('direct', 'Dashboard') THEN 'Admin'
            ELSE 'Landing page'
          END,
          COALESCE(l.created_at, CURRENT_TIMESTAMP)
        FROM leads l
        WHERE NOT EXISTS (
          SELECT 1 FROM events e WHERE e.lead_id = l.id AND e.type = 'creation'
        )
        ON CONFLICT (id) DO NOTHING
      `);

      // Auto-heal any corrupted notes, missing leading 0 phones, and duplicate/noise history events
      await cleanCorruptedHistoryAndLeads();
      // Apply day-only date corrections for leads matching the authoritative PDF (preserves existing hour:min and unmatched leads)
      await applyPdfDateRepairs();

      dbConnected = true;
      dbInitError = null;
      console.log('[DB] PostgreSQL tables "leads", "events", and "users" verified/created successfully (standalone PostgreSQL mode).');
    } catch (err) {
      dbConnected = false;
      dbInitError = err.message;
      console.error('[DB] PostgreSQL init error:', err.message);
    }
  } else {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    if (!fs.existsSync(fallbackDbFile)) {
      fs.writeFileSync(fallbackDbFile, JSON.stringify([], null, 2), 'utf-8');
    }
    if (!fs.existsSync(fallbackEventsFile)) {
      fs.writeFileSync(fallbackEventsFile, JSON.stringify([], null, 2), 'utf-8');
    }
    if (!fs.existsSync(fallbackUsersFile)) {
      fs.writeFileSync(
        fallbackUsersFile,
        JSON.stringify([{ id: 1, username: 'admin', pin: getDefaultPin(), full_name: 'Admin', role: 'admin', active: true }], null, 2),
        'utf-8'
      );
    }
    console.log('[DB] Local fallback JSON database initialized at data/leads.json, data/events.json, and data/users.json');
    await cleanCorruptedHistoryAndLeads();
    await applyPdfDateRepairs();
  }
}

const dbReadyPromise = initDb();

// Ensure DB migration settles before serving any /api request
app.use('/api', async (req, res, next) => {
  await dbReadyPromise;
  next();
});

// Core logic: Sync & Inject leads from Google Sheet into Database (deduplicating by phone)
async function syncSheetLeads(sheetUrl) {
  sheetUrl = String(sheetUrl || '').trim();
  if (!sheetUrl) return { ok: false, error: 'SHEET_URL is required' };
  if (sheetUrl.includes('docs.google.com/spreadsheets')) {
    throw new Error('SHEET_URL points to Google Sheets spreadsheet HTML instead of Apps Script Web App (/exec). Set the https://script.google.com/macros/s/.../exec URL.');
  }
  if (!/\/exec(\?|$)/i.test(sheetUrl) && /\/(dev|edit)(\?|$)/i.test(sheetUrl)) {
    throw new Error(`SHEET_URL must end with /exec (not /dev or /edit): ...${sheetUrl.slice(-28)}`);
  }

  const fetchUrl = sheetUrl + (sheetUrl.includes('?') ? '&' : '?') + 'action=get_leads&t=' + Date.now();
  const response = await fetch(fetchUrl, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(20000)
  });
  const rawBody = await response.text();
  if (response.status === 404) {
    throw new Error(`Apps Script Web App HTTP 404 (...${sheetUrl.slice(-28)}): النشر غير موجود أو الرابط قديم. قم بعمل Deploy ← New deployment ← Web app (Anyone) وضع رابط /exec الجديد في SHEET_URL على Railway.`);
  }
  if (!response.ok) {
    throw new Error(`Google Sheets returned HTTP ${response.status} (...${sheetUrl.slice(-24)}): ${rawBody.slice(0, 140)}`);
  }
  let json;
  try {
    json = JSON.parse(rawBody);
  } catch (parseErr) {
    throw new Error(`Google Sheets did not return JSON (ensure "Execute as: Me" and "Who has access: Anyone"): ${rawBody.slice(0, 120)}`);
  }
  if (!json || !json.ok || !Array.isArray(json.leads)) {
    throw new Error(`Unexpected JSON from Google Sheets: ${JSON.stringify(json).slice(0, 160)}`);
  }

  // Process oldest -> newest if get_leads returned newest -> oldest
  const result = await upsertLeadsBatch([...json.leads].reverse(), {
    defaultSource: 'google_sheet_import',
    auteurLabel: 'Google Sheets'
  });
  console.log(`[DB] Sheet sync completed: ${result.inserted} inserted, ${result.updated} updated, ${result.skipped} skipped out of ${result.total} rows.`);
  return result;
}

// Shared batch upsert helper for Google Sheets sync, CSV import, and local CRM migration
async function upsertLeadsBatch(items, { defaultSource = 'import', auteurLabel = 'Import' } = {}) {
  let inserted = 0;
  let updated = 0;
  let skipped = 0;
  const seenKeysInBatch = new Set();
  const list = Array.isArray(items) ? items : [];

  for (const item of list) {
    if (!item || typeof item !== 'object') {
      skipped++;
      continue;
    }
    const fullName = String(item.full_name || item.name || '').trim();
    let phone = normalizePhone(item.phone || '');
    const pKey = phoneKey(phone);
    if (!fullName || !phone || !pKey) {
      skipped++;
      continue;
    }
    // Restore leading 0 if Excel/Sheets stripped it from a 9-digit DZ mobile (5/6/7xxxxxxxx)
    const rawDigits = phone.replace(/\D/g, '');
    if (rawDigits.length === 9 && /^[567]/.test(rawDigits)) {
      phone = '0' + rawDigits;
    }
    if (seenKeysInBatch.has(pKey)) {
      skipped++;
      continue;
    }
    seenKeysInBatch.add(pKey);

    const rawId = item.id ? String(item.id).trim() : '';
    const leadId = (rawId && !rawId.startsWith('lead-row-'))
      ? rawId
      : ('lead-imp-' + pKey.slice(-9) + '-' + crypto.randomBytes(2).toString('hex'));

    let hasExplicitDate = false;
    let createdAt = new Date().toISOString();
    const rawDate = item.created_at || item.date || item.createdAt;
    if (rawDate) {
      const parsedDate = new Date(rawDate);
      if (!isNaN(parsedDate.getTime())) {
        createdAt = parsedDate.toISOString();
        hasExplicitDate = true;
      }
    }

    const rowStatus = String(item.status || 'Nouveau').trim() || 'Nouveau';
    const rowNotes = mergeUniqueNotes('', item.notes || '').merged;
    const rowSource = String(item.source || defaultSource).trim() || defaultSource;
    const rowCompany = String(item.company_name || item.company || '').trim();
    const rowActivity = String(item.activity || '').trim();
    const rowEmail = String(item.email || '').trim();
    const rowWilaya = String(item.wilaya || 'Alger').trim() || 'Alger';
    const rowLang = String(item.lang || 'ar').trim() || 'ar';
    const rowPage = String(item.page || '').trim();
    const rowDue = item.date_rappel || null;
    const rowDueType = item.type_rappel || null;
    const rowDueStat = item.rappel_statut || '';
    const rowTentatives = Number.isFinite(Number(item.tentatives))
      ? parseInt(item.tentatives, 10)
      : (rowStatus.toLowerCase().includes('pas de r') ? 1 : 0);

    if (pool) {
      const check = await pool.query(
        `SELECT id, phone, created_at, source, status, notes, company_name, activity, email, date_rappel, type_rappel, rappel_statut, tentatives
         FROM leads WHERE ${PG_PHONE_EXPR} = $1 LIMIT 1`,
        [pKey]
      );
      if (check.rows.length > 0) {
        const existing = check.rows[0];
        let needUpdate = false;
        let newPhone = existing.phone || phone;
        let newCreatedAt = existing.created_at;
        let newStatus = existing.status;
        let newNotes = existing.notes || '';
        let newCompany = existing.company_name || '';
        let newActivity = existing.activity || '';
        let newEmail = existing.email || '';
        let newDue = existing.date_rappel || null;
        let newDueType = existing.type_rappel || null;
        let newDueStat = existing.rappel_statut || '';
        let newTentatives = existing.tentatives || 0;
        let repairedDate = false;

        // Non-destructive date repair: only update created_at when import supplies an explicit valid timestamp
        if (hasExplicitDate) {
          const parsedNew = new Date(createdAt).getTime();
          const existingTs = new Date(existing.created_at || 0).getTime();
          const existingIso = isNaN(existingTs) ? '' : new Date(existingTs).toISOString();
          const isBuggyNov28Import = existingIso.startsWith('2026-11-28T');
          if (!isNaN(parsedNew) && (!existingTs || parsedNew < existingTs - 60000 || (isBuggyNov28Import && Math.abs(parsedNew - existingTs) > 60000))) {
            newCreatedAt = createdAt;
            needUpdate = true;
            repairedDate = true;
          }
        }

        const existingDigits = String(existing.phone || '').replace(/\D/g, '');
        if (existingDigits.length === 9 && /^[567]/.test(existingDigits) && phone.startsWith('0')) {
          newPhone = phone;
          needUpdate = true;
        }
        if (rowStatus !== 'Nouveau' && existing.status === 'Nouveau') {
          newStatus = rowStatus;
          needUpdate = true;
        }
        if (rowNotes) {
          const noteMerge = mergeUniqueNotes(existing.notes, rowNotes);
          if (noteMerge.merged && noteMerge.merged !== (existing.notes || '').trim()) {
            newNotes = noteMerge.merged;
            needUpdate = true;
          }
        }
        if (!newCompany && rowCompany) { newCompany = rowCompany; needUpdate = true; }
        if (!newActivity && rowActivity) { newActivity = rowActivity; needUpdate = true; }
        if (!newEmail && rowEmail) { newEmail = rowEmail; needUpdate = true; }
        if (!newDue && rowDue) {
          newDue = rowDue;
          newDueType = rowDueType || 'rappel';
          newDueStat = rowDueStat || 'a_faire';
          needUpdate = true;
        }
        if (rowTentatives > newTentatives) {
          newTentatives = rowTentatives;
          needUpdate = true;
        }

        if (needUpdate) {
          await pool.query(
            `UPDATE leads
             SET phone = $1, created_at = $2, status = $3, notes = $4, company_name = $5, activity = $6, email = $7,
                 date_rappel = $8, type_rappel = $9, rappel_statut = $10, tentatives = $11
             WHERE id = $12`,
            [newPhone, newCreatedAt, newStatus, newNotes, newCompany, newActivity, newEmail, newDue, newDueType, newDueStat, newTentatives, existing.id]
          );
          if (repairedDate) {
            await pool.query(
              `UPDATE events
               SET created_at = $1,
                   auteur = CASE WHEN auteur IN ('Admin', 'Import') THEN $2 ELSE auteur END
               WHERE lead_id = $3 AND type = 'creation'`,
              [newCreatedAt, String(item.auteur || auteurLabel), existing.id]
            );
          }
          updated++;
        } else {
          skipped++;
        }
        if (Array.isArray(item.events) && item.events.length) {
          await mergeHistoricalEventsForLead(existing.id, item.events);
        }
      } else {
        await pool.query(
          `INSERT INTO leads (
             id, created_at, full_name, company_name, activity, phone, email, wilaya, lang,
             source, page, status, notes, date_rappel, type_rappel, rappel_statut, tentatives
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [
            leadId, createdAt, fullName, rowCompany, rowActivity, phone, rowEmail,
            rowWilaya, rowLang, rowSource, rowPage, rowStatus, rowNotes,
            rowDue, rowDueType, rowDueStat, rowTentatives
          ]
        );
        await pool.query(
          `INSERT INTO events (id, lead_id, type, ancien_statut, nouveau_statut, note, date_rappel, auteur, created_at)
           VALUES ($1, $2, 'creation', '', $3, $4, '', $5, $6)
           ON CONFLICT (id) DO NOTHING`,
          ['ev-init-' + leadId, leadId, rowStatus, rowNotes || `Importé (${auteurLabel})`, String(item.auteur || auteurLabel), createdAt]
        );
        if (Array.isArray(item.events) && item.events.length) {
          await mergeHistoricalEventsForLead(leadId, item.events);
        }
        inserted++;
      }
    } else {
      const fallbackLeads = readFallbackLeads();
      const existing = fallbackLeads.find(l => phoneKey(l.phone) === pKey);
      if (existing) {
        let fbUpdated = false;
        let fbDateRepaired = false;
        if (hasExplicitDate) {
          const parsedNew = new Date(createdAt).getTime();
          const existingTs = new Date(existing.created_at || 0).getTime();
          const existingIso = isNaN(existingTs) ? '' : new Date(existingTs).toISOString();
          const isBuggyNov28 = existingIso.startsWith('2026-11-28T');
          if (!isNaN(parsedNew) && (!existingTs || parsedNew < existingTs - 60000 || (isBuggyNov28 && Math.abs(parsedNew - existingTs) > 60000))) {
            existing.created_at = createdAt;
            fbUpdated = true;
            fbDateRepaired = true;
          }
        }
        const exDigits = String(existing.phone || '').replace(/\D/g, '');
        if (exDigits.length === 9 && /^[567]/.test(exDigits) && phone.startsWith('0')) {
          existing.phone = phone;
          fbUpdated = true;
        }
        if (rowNotes) {
          const noteMerge = mergeUniqueNotes(existing.notes, rowNotes);
          if (noteMerge.merged && noteMerge.merged !== (existing.notes || '').trim()) {
            existing.notes = noteMerge.merged;
            fbUpdated = true;
          }
        }
        if (!existing.company_name && rowCompany) { existing.company_name = rowCompany; fbUpdated = true; }
        if (!existing.activity && rowActivity) { existing.activity = rowActivity; fbUpdated = true; }
        if (!existing.email && rowEmail) { existing.email = rowEmail; fbUpdated = true; }
        if (fbUpdated) {
          writeFallbackLeads(fallbackLeads);
          if (fbDateRepaired) {
            const fbEvents = readFallbackEvents();
            let evChanged = false;
            for (const ev of fbEvents) {
              if (String(ev.lead_id) === String(existing.id) && ev.type === 'creation') {
                ev.created_at = existing.created_at;
                if (ev.auteur === 'Admin' || ev.auteur === 'Import') ev.auteur = String(item.auteur || auteurLabel);
                evChanged = true;
              }
            }
            if (evChanged) writeFallbackEvents(fbEvents);
          }
          updated++;
        } else {
          skipped++;
        }
        if (Array.isArray(item.events) && item.events.length) {
          await mergeHistoricalEventsForLead(existing.id, item.events);
        }
      } else {
        fallbackLeads.push({
          id: leadId, created_at: createdAt, full_name: fullName, company_name: rowCompany,
          activity: rowActivity, phone, email: rowEmail, wilaya: rowWilaya, lang: rowLang,
          source: rowSource, page: rowPage, status: rowStatus, notes: rowNotes,
          date_rappel: rowDue, type_rappel: rowDueType, rappel_statut: rowDueStat, tentatives: rowTentatives
        });
        inserted++;
        writeFallbackLeads(fallbackLeads);

        const fallbackEvents = readFallbackEvents();
        if (!fallbackEvents.some(e => String(e.lead_id) === String(leadId) && e.type === 'creation')) {
          fallbackEvents.push({
            id: 'ev-init-' + leadId, lead_id: leadId, type: 'creation', ancien_statut: '',
            nouveau_statut: rowStatus, note: rowNotes || `Importé (${auteurLabel})`, date_rappel: '',
            auteur: String(item.auteur || auteurLabel), created_at: createdAt
          });
          writeFallbackEvents(fallbackEvents);
        }
        if (Array.isArray(item.events) && item.events.length) {
          await mergeHistoricalEventsForLead(leadId, item.events);
        }
      }
    }
  }

  return { ok: true, total: list.length, inserted, updated, skipped };
}

/**
 * Merge historical events (e.g. from localStorage or JSON backup) onto a target lead_id cleanly.
 */
async function mergeHistoricalEventsForLead(targetLeadId, rawEvents) {
  if (!Array.isArray(rawEvents) || !rawEvents.length || !targetLeadId) return 0;
  let addedCount = 0;

  const normalizeEv = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const rawType = String(raw.type || '').trim();
    const type = rawType === 'created' ? 'creation' : (rawType === 'status' ? 'changement_statut' : rawType);
    if (!type || type === 'creation') return null;
    const tsRaw = raw.created_at || raw.at;
    const parsed = tsRaw ? new Date(tsRaw) : null;
    if (!parsed || isNaN(parsed.getTime())) return null;
    const rawNote = String(raw.note ?? raw.text ?? '').trim();
    const cleanNote = sanitizeNoteSegments(rawNote).join(' | ');
    if (type === 'note' && !cleanNote) return null;
    return {
      id: String(raw.id || ('ev-imp-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'))),
      lead_id: String(targetLeadId),
      type,
      ancien_statut: String(raw.ancien_statut ?? raw.from ?? ''),
      nouveau_statut: String(raw.nouveau_statut ?? raw.to ?? ''),
      note: cleanNote,
      date_rappel: raw.date_rappel || (raw.due ? new Date(raw.due).toISOString() : ''),
      auteur: String(raw.auteur || raw.by || 'Admin'),
      created_at: parsed.toISOString()
    };
  };

  if (pool) {
    const existingRes = await pool.query(
      'SELECT id, type, ancien_statut, nouveau_statut, note, created_at FROM events WHERE lead_id = $1',
      [targetLeadId]
    );
    const existingList = existingRes.rows;
    for (const raw of rawEvents) {
      const ev = normalizeEv(raw);
      if (!ev) continue;
      const evTs = new Date(ev.created_at).getTime();
      const dup = existingList.some(ex =>
        ex.type === ev.type &&
        String(ex.note || '').trim() === ev.note &&
        String(ex.ancien_statut || '') === ev.ancien_statut &&
        String(ex.nouveau_statut || '') === ev.nouveau_statut &&
        Math.abs(new Date(ex.created_at || 0).getTime() - evTs) <= 5000
      );
      if (dup) continue;
      await pool.query(
        `INSERT INTO events (id, lead_id, type, ancien_statut, nouveau_statut, note, date_rappel, auteur, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (id) DO NOTHING`,
        [ev.id, ev.lead_id, ev.type, ev.ancien_statut, ev.nouveau_statut, ev.note, ev.date_rappel, ev.auteur, ev.created_at]
      );
      existingList.push(ev);
      addedCount++;
    }
  } else {
    const fallbackEvents = readFallbackEvents();
    const existingList = fallbackEvents.filter(e => String(e.lead_id) === String(targetLeadId));
    for (const raw of rawEvents) {
      const ev = normalizeEv(raw);
      if (!ev) continue;
      const evTs = new Date(ev.created_at).getTime();
      const dup = existingList.some(ex =>
        ex.id === ev.id || (
          ex.type === ev.type &&
          String(ex.note || '').trim() === ev.note &&
          String(ex.ancien_statut || '') === ev.ancien_statut &&
          String(ex.nouveau_statut || '') === ev.nouveau_statut &&
          Math.abs(new Date(ex.created_at || 0).getTime() - evTs) <= 5000
        )
      );
      if (dup) continue;
      fallbackEvents.push(ev);
      existingList.push(ev);
      addedCount++;
    }
    if (addedCount > 0) writeFallbackEvents(fallbackEvents);
  }
  return addedCount;
}

// Helper: Read/Write JSON fallbacks (used only if DATABASE_URL is absent)
function readFallbackLeads() {
  try {
    if (!fs.existsSync(fallbackDbFile)) return [];
    return JSON.parse(fs.readFileSync(fallbackDbFile, 'utf-8') || '[]');
  } catch (e) {
    console.error('[Fallback DB] Read error:', e.message);
    return [];
  }
}

function writeFallbackLeads(leads) {
  try {
    fs.writeFileSync(fallbackDbFile, JSON.stringify(leads, null, 2), 'utf-8');
  } catch (e) {
    console.error('[Fallback DB] Write error:', e.message);
  }
}

function readFallbackEvents() {
  try {
    if (!fs.existsSync(fallbackEventsFile)) return [];
    return JSON.parse(fs.readFileSync(fallbackEventsFile, 'utf-8') || '[]');
  } catch (e) {
    console.error('[Fallback Events] Read error:', e.message);
    return [];
  }
}

function writeFallbackEvents(events) {
  try {
    fs.writeFileSync(fallbackEventsFile, JSON.stringify(events, null, 2), 'utf-8');
  } catch (e) {
    console.error('[Fallback Events] Write error:', e.message);
  }
}

function readFallbackUsers() {
  try {
    if (!fs.existsSync(fallbackUsersFile)) return [];
    return JSON.parse(fs.readFileSync(fallbackUsersFile, 'utf-8') || '[]');
  } catch (e) {
    return [];
  }
}

function writeFallbackUsers(users) {
  try {
    fs.writeFileSync(fallbackUsersFile, JSON.stringify(users, null, 2), 'utf-8');
  } catch (e) {}
}

// Helper: Forward lead asynchronously to Google Sheets using fetch (follows 302 redirects + 10s timeout)
async function forwardToGoogleSheet(lead, extraAction) {
  const sheetUrl = process.env.SHEET_URL || process.env.GOOGLE_SHEET_URL;
  if (!sheetUrl) return { ok: false, skipped: true };

  try {
    const hasServerCapi = Boolean(process.env.FB_ACCESS_TOKEN || process.env.META_ACCESS_TOKEN);
    const params = {
      full_name: lead.full_name || '',
      company_name: lead.company_name || '',
      activity: lead.activity || '',
      phone: lead.phone || '',
      email: lead.email || '',
      wilaya: lead.wilaya || 'Alger',
      lang: lead.lang || 'ar',
      source: lead.source || 'railway_api',
      page: lead.page || '',
      status: lead.status || 'Nouveau',
      notes: lead.notes || '',
      service: lead.service || '',
      amount: lead.amount || '',
      event_id: lead.event_id || lead.id || '',
      fbp: lead.fbp || '',
      fbc: lead.fbc || ''
    };
    if (extraAction) params.action = extraAction;
    if (hasServerCapi) params.skip_capi = '1';

    const res = await fetch(sheetUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) {
      console.warn(`[Sheet Backup] HTTP ${res.status} while forwarding lead ${lead.id}`);
      return { ok: false, status: res.status };
    }
    return { ok: true };
  } catch (e) {
    console.warn('[Sheet Backup] Non-blocking forward failed:', e.message);
    return { ok: false, error: e.message };
  }
}

// Helper: Dispatch Meta CAPI (Server-Side Events) for Lead & CompleteRegistration
async function dispatchMetaCapi(lead) {
  const pixelId = process.env.FB_PIXEL_ID || process.env.META_PIXEL_ID || '1446779740729835';
  const token = process.env.FB_ACCESS_TOKEN || process.env.META_ACCESS_TOKEN;
  if (!token || !pixelId) return { ok: false, skipped: true };

  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const cleanId = String(lead.id || '').startsWith('IDR-')
      ? lead.id
      : (String(lead.event_id || '').startsWith('lead_IDR-')
          ? String(lead.event_id).replace('lead_', '')
          : String(lead.id || '').replace(/^lead_/, ''));
    const eventId = String(lead.event_id || '').startsWith('lead_') ? lead.event_id : ('lead_' + cleanId);

    const digits = phoneKey(lead.phone || '');
    const normPhone = digits ? ('213' + digits) : '';

    const hashedPhone = normPhone ? crypto.createHash('sha256').update(normPhone).digest('hex') : undefined;
    const hashedEmail = (lead.email && lead.email.trim())
      ? crypto.createHash('sha256').update(lead.email.trim().toLowerCase()).digest('hex')
      : undefined;

    const userData = {};
    if (hashedPhone) userData.ph = [hashedPhone];
    if (hashedEmail) userData.em = [hashedEmail];
    if (lead.ip) userData.client_ip_address = String(lead.ip).split(',')[0].trim();
    if (lead.userAgent || lead.user_agent) userData.client_user_agent = lead.userAgent || lead.user_agent;
    if (lead.fbp) userData.fbp = lead.fbp;
    if (lead.fbc) userData.fbc = lead.fbc;

    const testEventCode = lead.test_event_code || process.env.META_TEST_EVENT_CODE;

    const capiPayload = {
      data: [
        {
          event_name: 'Lead',
          event_time: nowSec,
          event_id: eventId,
          action_source: 'website',
          event_source_url: lead.page || 'https://idarati-company.africacold.fr/',
          user_data: userData,
          custom_data: {
            content_name: 'Creation entreprise',
            content_category: lead.wilaya || 'Alger',
            currency: 'DZD',
            value: 1
          }
        },
        {
          event_name: 'CompleteRegistration',
          event_time: nowSec,
          event_id: eventId,
          action_source: 'website',
          event_source_url: lead.page || 'https://idarati-company.africacold.fr/',
          user_data: userData,
          custom_data: {
            content_name: 'Creation entreprise',
            content_category: lead.wilaya || 'Alger',
            currency: 'DZD',
            status: true,
            value: 1
          }
        }
      ]
    };

    if (testEventCode) {
      capiPayload.test_event_code = String(testEventCode).trim();
    }

    const res = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(capiPayload),
        signal: AbortSignal.timeout(8000)
      }
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      console.warn(`[Meta CAPI] HTTP ${res.status}:`, txt.slice(0, 200));
      return { ok: false, status: res.status };
    }
    return { ok: true };
  } catch (e) {
    console.warn('[Meta CAPI] Exception:', e.message);
    return { ok: false, error: e.message };
  }
}

/* ==========================================================================
   API ENDPOINTS
   ========================================================================== */

// Health check with PostgreSQL table verification
app.get('/api/health', async (req, res) => {
  let tables = [];
  if (pool) {
    try {
      const tRes = await pool.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
      );
      tables = tRes.rows.map(r => r.table_name);
      dbConnected = true;
      dbInitError = null;
    } catch (err) {
      dbConnected = false;
      dbInitError = err.message;
    }
  }
  res.json({
    status: 'ok',
    database: dbType,
    hasPool: Boolean(pool),
    dbConnected,
    dbInitError,
    tables,
    sheetConfigured: Boolean(process.env.SHEET_URL || process.env.GOOGLE_SHEET_URL),
    capiConfigured: Boolean(process.env.FB_ACCESS_TOKEN || process.env.META_ACCESS_TOKEN),
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

// Runtime public config for frontend
app.get('/api/config', (req, res) => {
  res.json({
    pixelId: process.env.FB_PIXEL_ID || process.env.META_PIXEL_ID || '1446779740729835',
    whatsapp: process.env.WHATSAPP || '213770345869',
    phone: process.env.PHONE || '+213773345816',
    sheetUrl: process.env.SHEET_URL || process.env.GOOGLE_SHEET_URL || '',
    databaseMode: dbType,
    dbConnected
  });
});

// AUTH: Login via PostgreSQL users table (POST /api/auth/login)
app.post('/api/auth/login', async (req, res) => {
  try {
    const pin = String(req.body?.pin || '').trim();
    const username = req.body?.username ? String(req.body.username).trim() : '';
    if (!pin) {
      return res.status(400).json({ ok: false, error: 'PIN is required.' });
    }

    if (pool) {
      let query = 'SELECT id, username, full_name, role FROM users WHERE active = TRUE AND pin = $1';
      const params = [pin];
      if (username) {
        query += ' AND username = $2';
        params.push(username);
      }
      query += ' LIMIT 1';
      const result = await pool.query(query, params);
      if (result.rows.length > 0) {
        return res.json({ ok: true, user: result.rows[0] });
      }
      // Check env ADMIN_PIN override if explicitly provided
      if (process.env.ADMIN_PIN && pin === process.env.ADMIN_PIN.trim()) {
        return res.json({ ok: true, user: { id: 1, username: 'admin', full_name: 'Admin', role: 'admin' } });
      }
      return res.status(401).json({ ok: false, error: 'PIN incorrect' });
    } else {
      const users = readFallbackUsers();
      const user = users.find(u => u.active !== false && u.pin === pin && (!username || u.username === username));
      if (user || (process.env.ADMIN_PIN && pin === process.env.ADMIN_PIN.trim())) {
        return res.json({
          ok: true,
          user: user ? { id: user.id, username: user.username, full_name: user.full_name, role: user.role } : { id: 1, username: 'admin', full_name: 'Admin', role: 'admin' }
        });
      }
      return res.status(401).json({ ok: false, error: 'PIN incorrect' });
    }
  } catch (err) {
    console.error('[API Auth] Error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// AUTH: Update admin PIN in PostgreSQL users table (POST /api/auth/update-pin)
app.post('/api/auth/update-pin', async (req, res) => {
  try {
    const newPin = String(req.body?.pin || '').trim();
    const username = String(req.body?.username || 'admin').trim();
    if (!newPin || newPin.length < 4) {
      return res.status(400).json({ ok: false, error: 'PIN must be at least 4 characters.' });
    }
    if (pool) {
      await pool.query(
        `INSERT INTO users (username, pin, full_name, role, active)
         VALUES ($1, $2, 'Admin', 'admin', TRUE)
         ON CONFLICT (username) DO UPDATE SET pin = EXCLUDED.pin`,
        [username, newPin]
      );
    } else {
      const users = readFallbackUsers();
      const idx = users.findIndex(u => u.username === username);
      if (idx !== -1) users[idx].pin = newPin;
      else users.push({ id: Date.now(), username, pin: newPin, full_name: 'Admin', role: 'admin', active: true });
      writeFallbackUsers(users);
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('[API Auth] Update PIN error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// CREATE LEAD (POST /api/leads) — PostgreSQL FIRST, then async Google Sheets + Meta CAPI
app.post(['/api/leads', '/api/orders', '/api/submit'], async (req, res) => {
  try {
    const body = req.body || {};

    // Honeypot anti-spam
    if (body.website) {
      return res.json({ ok: true, ignored: true });
    }

    const fullName = String(body.full_name || body.name || '').trim();
    const phone = normalizePhone(body.phone || '');
    const pKey = phoneKey(phone);

    if (!fullName || !phone || !pKey) {
      return res.status(400).json({ ok: false, error: 'Full name and valid phone are required.' });
    }

    const leadId = String(body.id || '').trim() || ('IDR-' + Math.floor(100000 + Math.random() * 900000));
    const eventId = String(body.event_id || '').trim() || (leadId.startsWith('lead_') ? leadId : ('lead_' + leadId));
    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    const userAgent = body.userAgent || body.user_agent || req.headers['user-agent'] || '';
    const sourceVal = String(body.source || 'landing').trim();
    const isManualSource = ['direct', 'Dashboard', 'phone', 'walkin', 'referral', 'local_sync', 'csv_import'].includes(sourceVal) || Boolean(body.manual);
    const createdBy = String(body.auteur || (sourceVal === 'direct' || sourceVal === 'Dashboard' ? 'Admin' : 'Landing page')).trim();
    const initialStatus = String(body.status || 'Nouveau').trim();
    const tentativesVal = Number.isFinite(Number(body.tentatives)) ? parseInt(body.tentatives, 10) : (initialStatus === 'Pas de réponse' ? 1 : 0);

    // Public landing submissions always get strict authoritative server UTC timestamp; manual/historical imports keep explicit timestamp
    const explicitTs = (isManualSource || body.historical) && (body.created_at || body.date) ? new Date(body.created_at || body.date) : null;
    const strictCreatedAt = (explicitTs && !isNaN(explicitTs.getTime())) ? explicitTs.toISOString() : new Date().toISOString();

    const newLead = {
      id: leadId,
      event_id: eventId,
      created_at: strictCreatedAt,
      full_name: fullName,
      company_name: String(body.company_name || body.company || '').trim(),
      activity: String(body.activity || '').trim(),
      phone,
      email: String(body.email || '').trim(),
      wilaya: String(body.wilaya || 'Alger').trim() || 'Alger',
      lang: String(body.lang || 'ar').trim() || 'ar',
      source: sourceVal,
      page: String(body.page || '').trim(),
      status: initialStatus,
      notes: String(body.notes || '').trim(),
      service: String(body.service || '').trim(),
      amount: String(body.amount || '').trim(),
      fbp: String(body.fbp || '').trim(),
      fbc: String(body.fbc || '').trim(),
      date_rappel: body.date_rappel || null,
      type_rappel: body.type_rappel || null,
      rappel_statut: body.rappel_statut || '',
      tentatives: tentativesVal,
      test_event_code: body.test_event_code || req.query.test_event_code || '',
      ip: clientIp,
      userAgent
    };

    let isDuplicate = false;
    let savedRow = { ...newLead };
    let savedLeadId = newLead.id;

    // 1) Save FIRST into PostgreSQL (or fallback JSON)
    if (pool) {
      const existCheck = await pool.query(
        `SELECT * FROM leads WHERE ${PG_PHONE_EXPR} = $1 LIMIT 1`,
        [pKey]
      );
      if (existCheck.rows.length > 0) {
        isDuplicate = true;
        const existing = existCheck.rows[0];
        savedLeadId = existing.id;

        // Avoid exponential duplication: merge only genuinely distinct note segments
        const noteMerge = mergeUniqueNotes(existing.notes, newLead.notes);
        let noteAddedToLog = '';

        if (noteMerge.addedNote) {
          noteAddedToLog = noteMerge.addedNote;
          const updRes = await pool.query(
            'UPDATE leads SET notes = $1 WHERE id = $2 RETURNING *',
            [noteMerge.merged, existing.id]
          );
          savedRow = updRes.rows[0] || existing;
        } else {
          savedRow = existing;
        }

        if (noteAddedToLog) {
          await pool.query(
            `INSERT INTO events (id, lead_id, type, ancien_statut, nouveau_statut, note, date_rappel, auteur, created_at)
             VALUES ($1, $2, 'note', '', '', $3, '', $4, CURRENT_TIMESTAMP)`,
            ['ev-dup-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'), existing.id, noteAddedToLog, createdBy]
          );
        } else if (!isManualSource) {
          // Only record a quiet landing re-submission event if no identical note was created in the last 60s
          const recentDup = await pool.query(
            `SELECT id FROM events WHERE lead_id = $1 AND type = 'note' AND note = 'Nouvelle soumission avec le même numéro' AND created_at > CURRENT_TIMESTAMP - INTERVAL '60 seconds' LIMIT 1`,
            [existing.id]
          );
          if (recentDup.rows.length === 0) {
            await pool.query(
              `INSERT INTO events (id, lead_id, type, ancien_statut, nouveau_statut, note, date_rappel, auteur, created_at)
               VALUES ($1, $2, 'note', '', '', 'Nouvelle soumission avec le même numéro', '', $3, CURRENT_TIMESTAMP)`,
              ['ev-dup-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'), existing.id, createdBy]
            );
          }
        }
      } else {
        const insRes = await pool.query(
          `INSERT INTO leads (
             id, created_at, full_name, company_name, activity, phone, email, wilaya, lang,
             source, page, status, notes, service, amount, fbp, fbc,
             date_rappel, type_rappel, rappel_statut, tentatives
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
           RETURNING *`,
          [
            newLead.id, newLead.created_at, newLead.full_name, newLead.company_name, newLead.activity,
            newLead.phone, newLead.email, newLead.wilaya, newLead.lang, newLead.source,
            newLead.page, newLead.status, newLead.notes, newLead.service, newLead.amount,
            newLead.fbp, newLead.fbc, newLead.date_rappel, newLead.type_rappel,
            newLead.rappel_statut, newLead.tentatives
          ]
        );
        savedRow = insRes.rows[0] || newLead;

        await pool.query(
          `INSERT INTO events (id, lead_id, type, ancien_statut, nouveau_statut, note, date_rappel, auteur, created_at)
           VALUES ($1, $2, 'creation', '', $3, $4, '', $5, $6)
           ON CONFLICT (id) DO NOTHING`,
          [
            'ev-init-' + newLead.id,
            newLead.id,
            newLead.status,
            sourceVal === 'direct' ? 'Création manuelle' : (newLead.notes || ''),
            createdBy,
            newLead.created_at
          ]
        );
      }
    } else {
      const fallbackLeads = readFallbackLeads();
      const existingIdx = fallbackLeads.findIndex(l => phoneKey(l.phone) === pKey);
      const fallbackEvents = readFallbackEvents();

      if (existingIdx !== -1) {
        isDuplicate = true;
        const existing = fallbackLeads[existingIdx];
        savedLeadId = existing.id;
        const noteMerge = mergeUniqueNotes(existing.notes, newLead.notes);
        let noteAddedToLog = '';
        if (noteMerge.addedNote) {
          existing.notes = noteMerge.merged;
          noteAddedToLog = noteMerge.addedNote;
          writeFallbackLeads(fallbackLeads);
        }
        savedRow = existing;
        if (noteAddedToLog) {
          fallbackEvents.unshift({
            id: 'ev-dup-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
            lead_id: existing.id,
            type: 'note',
            ancien_statut: '',
            nouveau_statut: '',
            note: noteAddedToLog,
            date_rappel: '',
            auteur: createdBy,
            created_at: new Date().toISOString()
          });
          writeFallbackEvents(fallbackEvents);
        }
      } else {
        fallbackLeads.unshift(newLead);
        writeFallbackLeads(fallbackLeads);
        fallbackEvents.unshift({
          id: 'ev-init-' + newLead.id,
          lead_id: newLead.id,
          type: 'creation',
          ancien_statut: '',
          nouveau_statut: newLead.status,
          note: sourceVal === 'direct' ? 'Création manuelle' : (newLead.notes || ''),
          date_rappel: '',
          auteur: createdBy,
          created_at: newLead.created_at
        });
        writeFallbackEvents(fallbackEvents);
      }
    }

    // 2) Dispatch Meta CAPI asynchronously (no Google Sheets forwarding so deleted leads never resurrect)
    if (!body.skip_capi && !isManualSource) {
      void dispatchMetaCapi({ ...newLead, id: savedLeadId }).catch(err =>
        console.warn('[Meta CAPI] Unhandled async error:', err.message)
      );
    }

    return res.json({
      ok: true,
      id: savedLeadId,
      event_id: newLead.event_id,
      duplicate: isDuplicate,
      data: savedRow,
      message: isDuplicate ? 'Lead already exists, updated record' : 'Lead created successfully'
    });
  } catch (err) {
    console.error('[API Leads] Error:', err);
    res.status(500).json({ ok: false, error: 'Internal server error while saving lead' });
  }
});

// GET ALL LEADS (GET /api/leads)
app.get('/api/leads', async (req, res) => {
  try {
    if (pool) {
      const result = await pool.query('SELECT * FROM leads ORDER BY created_at DESC LIMIT 5000');
      return res.json({ ok: true, data: result.rows, database: dbType });
    } else {
      const leads = readFallbackLeads().sort((a, b) => new Date(b.created_at || b.date || 0) - new Date(a.created_at || a.date || 0));
      return res.json({ ok: true, data: leads, database: dbType });
    }
  } catch (err) {
    console.error('[API Leads] Fetch error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// UPDATE LEAD STATUS/FIELDS/REMINDERS (PATCH /api/leads/:id)
app.patch('/api/leads/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      status, notes, date_rappel, type_rappel, rappel_statut, tentatives,
      full_name, company_name, activity, wilaya, email, source
    } = req.body || {};

    if (pool) {
      const updates = [];
      const values = [];
      let idx = 1;

      if (status !== undefined) { updates.push(`status = $${idx++}`); values.push(status); }
      if (notes !== undefined) { updates.push(`notes = $${idx++}`); values.push(notes); }
      if (date_rappel !== undefined) { updates.push(`date_rappel = $${idx++}`); values.push(date_rappel); }
      if (type_rappel !== undefined) { updates.push(`type_rappel = $${idx++}`); values.push(type_rappel); }
      if (rappel_statut !== undefined) { updates.push(`rappel_statut = $${idx++}`); values.push(rappel_statut); }
      if (tentatives !== undefined) { updates.push(`tentatives = $${idx++}`); values.push(parseInt(tentatives, 10) || 0); }
      if (full_name !== undefined) { updates.push(`full_name = $${idx++}`); values.push(full_name); }
      if (company_name !== undefined) { updates.push(`company_name = $${idx++}`); values.push(company_name); }
      if (activity !== undefined) { updates.push(`activity = $${idx++}`); values.push(activity); }
      if (wilaya !== undefined) { updates.push(`wilaya = $${idx++}`); values.push(wilaya); }
      if (email !== undefined) { updates.push(`email = $${idx++}`); values.push(email); }
      if (source !== undefined) { updates.push(`source = $${idx++}`); values.push(source); }

      let updatedRow = null;
      if (updates.length > 0) {
        values.push(id);
        const updRes = await pool.query(`UPDATE leads SET ${updates.join(', ')} WHERE id = $${idx} RETURNING *`, values);
        updatedRow = updRes.rows[0] || null;
      }
      return res.json({ ok: true, updated: Boolean(updatedRow), data: updatedRow });
    } else {
      const leads = readFallbackLeads();
      const item = leads.find(l => String(l.id) === String(id));
      if (item) {
        if (status !== undefined) item.status = status;
        if (notes !== undefined) item.notes = notes;
        if (date_rappel !== undefined) item.date_rappel = date_rappel;
        if (type_rappel !== undefined) item.type_rappel = type_rappel;
        if (rappel_statut !== undefined) item.rappel_statut = rappel_statut;
        if (tentatives !== undefined) item.tentatives = parseInt(tentatives, 10) || 0;
        if (full_name !== undefined) item.full_name = full_name;
        if (company_name !== undefined) item.company_name = company_name;
        if (activity !== undefined) item.activity = activity;
        if (wilaya !== undefined) item.wilaya = wilaya;
        if (email !== undefined) item.email = email;
        if (source !== undefined) item.source = source;
        writeFallbackLeads(leads);
      }
      return res.json({ ok: true, updated: Boolean(item), data: item || null });
    }
  } catch (err) {
    console.error('[API Leads] Update error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET EVENTS (GET /api/events)
app.get('/api/events', async (req, res) => {
  try {
    const { lead_id } = req.query || {};
    if (pool) {
      let query = 'SELECT * FROM events';
      const params = [];
      if (lead_id) {
        query += ' WHERE lead_id = $1';
        params.push(lead_id);
      }
      query += ' ORDER BY created_at DESC LIMIT 10000';
      const result = await pool.query(query, params);
      return res.json({ ok: true, data: result.rows });
    } else {
      let events = readFallbackEvents();
      if (lead_id) {
        events = events.filter(e => String(e.lead_id) === String(lead_id));
      }
      events.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      return res.json({ ok: true, data: events });
    }
  } catch (err) {
    console.error('[API Events] Fetch error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// CREATE EVENT (POST /api/events)
app.post('/api/events', async (req, res) => {
  try {
    const b = req.body || {};
    const histDate = (b.historical === true && b.created_at) ? new Date(b.created_at) : null;
    const strictEvTs = (histDate && !isNaN(histDate.getTime())) ? histDate.toISOString() : new Date().toISOString();
    const ev = {
      id: b.id || ('ev_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex')),
      lead_id: String(b.lead_id || ''),
      type: String(b.type || 'note'),
      ancien_statut: String(b.ancien_statut || ''),
      nouveau_statut: String(b.nouveau_statut || ''),
      note: String(b.note || ''),
      date_rappel: String(b.date_rappel || ''),
      auteur: String(b.auteur || 'Admin'),
      created_at: strictEvTs
    };

    if (!ev.lead_id) {
      return res.status(400).json({ ok: false, error: 'lead_id is required' });
    }

    if (pool) {
      await pool.query(
        `INSERT INTO events (id, lead_id, type, ancien_statut, nouveau_statut, note, date_rappel, auteur, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (id) DO NOTHING`,
        [ev.id, ev.lead_id, ev.type, ev.ancien_statut, ev.nouveau_statut, ev.note, ev.date_rappel, ev.auteur, ev.created_at]
      );
      return res.json({ ok: true, data: ev });
    } else {
      const events = readFallbackEvents();
      if (!events.some(x => x.id === ev.id)) {
        events.unshift(ev);
        writeFallbackEvents(events);
      }
      return res.json({ ok: true, data: ev });
    }
  } catch (err) {
    console.error('[API Events] Create error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// DELETE LEAD + ITS EVENTS (DELETE /api/leads/:id)
app.delete('/api/leads/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (pool) {
      await pool.query('DELETE FROM events WHERE lead_id = $1', [id]);
      const delRes = await pool.query('DELETE FROM leads WHERE id = $1 RETURNING id', [id]);
      return res.json({ ok: true, deleted: delRes.rowCount > 0 });
    } else {
      let leads = readFallbackLeads();
      const before = leads.length;
      leads = leads.filter(l => String(l.id) !== String(id));
      writeFallbackLeads(leads);
      let events = readFallbackEvents().filter(e => String(e.lead_id) !== String(id));
      writeFallbackEvents(events);
      return res.json({ ok: true, deleted: leads.length < before });
    }
  } catch (err) {
    console.error('[API Leads] Delete error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// DEDUPLICATE LEADS IN POSTGRESQL BY PHONE (POST /api/leads/dedupe)
app.post('/api/leads/dedupe', async (req, res) => {
  try {
    let removed = 0;
    if (pool) {
      const all = (await pool.query('SELECT * FROM leads ORDER BY created_at ASC')).rows;
      const byPhone = new Map();
      for (const row of all) {
        const key = phoneKey(row.phone) || ('id_' + row.id);
        if (!byPhone.has(key)) {
          byPhone.set(key, row);
        } else {
          const keeper = byPhone.get(key);
          // Prefer keeping non-Nouveau status or richer record
          let status = keeper.status;
          if (row.status && row.status !== 'Nouveau' && status === 'Nouveau') status = row.status;
          let notes = keeper.notes || '';
          if (row.notes && !notes.includes(row.notes)) notes = (notes ? notes + ' | ' : '') + row.notes;
          await pool.query('UPDATE leads SET status = $1, notes = $2 WHERE id = $3', [status, notes, keeper.id]);
          await pool.query('UPDATE events SET lead_id = $1 WHERE lead_id = $2 AND type <> $3', [keeper.id, row.id, 'creation']);
          await pool.query('DELETE FROM events WHERE lead_id = $1', [row.id]);
          await pool.query('DELETE FROM leads WHERE id = $1', [row.id]);
          removed++;
        }
      }
    } else {
      const all = readFallbackLeads();
      const seen = new Map();
      const kept = [];
      for (const row of all) {
        const key = phoneKey(row.phone) || ('id_' + row.id);
        if (!seen.has(key)) {
          seen.set(key, row);
          kept.push(row);
        } else {
          removed++;
        }
      }
      writeFallbackLeads(kept);
    }
    return res.json({ ok: true, removed });
  } catch (err) {
    console.error('[API Leads Dedupe] Error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// WIPE ALL LEADS & EVENTS IN POSTGRESQL (Protected behind Admin PIN + explicit confirm token)
app.post('/api/leads/wipe-all', async (req, res) => {
  try {
    const pin = String(req.body?.pin || '').trim();
    const confirm = String(req.body?.confirm || '').trim();
    let authorized = Boolean(process.env.ADMIN_PIN && pin === process.env.ADMIN_PIN.trim());
    if (!authorized && pin) {
      if (pool) {
        const uRes = await pool.query("SELECT id FROM users WHERE role = 'admin' AND active = TRUE AND pin = $1 LIMIT 1", [pin]);
        authorized = uRes.rows.length > 0;
      } else {
        authorized = readFallbackUsers().some(u => u.role === 'admin' && u.active !== false && u.pin === pin);
      }
    }
    if (!authorized || confirm !== 'CONFIRM_WIPE_ALL_LEADS') {
      return res.status(403).json({ ok: false, error: 'Protected endpoint: valid Admin PIN and explicit confirmation token required.' });
    }
    if (pool) {
      await pool.query('TRUNCATE TABLE events, leads');
    } else {
      writeFallbackLeads([]);
      writeFallbackEvents([]);
    }
    console.log('[DB] All leads and events permanently wiped via authorized /api/leads/wipe-all');
    return res.json({ ok: true, wiped: true });
  } catch (err) {
    console.error('[API Wipe All] Error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// BATCH IMPORT LEADS (CSV / JSON / LOCAL BROWSER MIGRATION -> PostgreSQL)
app.post('/api/leads/import-batch', async (req, res) => {
  try {
    const items = Array.isArray(req.body?.leads) ? req.body.leads : (Array.isArray(req.body) ? req.body : []);
    if (!items.length) {
      return res.status(400).json({ ok: false, error: 'leads array is required.' });
    }
    const result = await upsertLeadsBatch(items, {
      defaultSource: req.body?.defaultSource || 'csv_import',
      auteurLabel: req.body?.auteur || 'Import'
    });
    console.log(`[API Import Batch] Completed: inserted=${result.inserted}, updated=${result.updated}, skipped=${result.skipped} (total=${result.total})`);
    return res.json(result);
  } catch (err) {
    console.error('[API Import Batch] Error:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// TRIGGER CORRUPTED HISTORY & DATE REPAIRS ON DEMAND (POST /api/admin/clean-history)
app.post('/api/admin/clean-history', async (req, res) => {
  try {
    await cleanCorruptedHistoryAndLeads();
    await applyPdfDateRepairs();
    res.json({ ok: true, message: 'History and PDF dates successfully cleaned and repaired.' });
  } catch (err) {
    console.error('[API Clean History] Error:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// IMPORT & INJECT GOOGLE SHEET LEADS INTO DATABASE (POST /api/leads/import-sheet)
app.post('/api/leads/import-sheet', async (req, res) => {
  try {
    const envSheetUrl = (process.env.SHEET_URL || process.env.GOOGLE_SHEET_URL || '').trim();
    const bodySheetUrl = (req.body && req.body.sheetUrl) ? String(req.body.sheetUrl).trim() : '';
    // Always prefer Railway environment variable SHEET_URL unless explicitly overridden from Settings
    const sheetUrl = (req.body && req.body.forceOverride && bodySheetUrl) ? bodySheetUrl : (envSheetUrl || bodySheetUrl);
    if (!sheetUrl) {
      return res.status(400).json({ ok: false, error: 'SHEET_URL is not configured.' });
    }
    const result = await syncSheetLeads(sheetUrl);
    return res.json(result);
  } catch (err) {
    console.error('[API Import Sheet] Error:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ==========================================================================
   STATIC FILES & ROUTING
   ========================================================================== */

// Explicit subpage routes
app.get(['/thank-you', '/thank-you/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'thank-you', 'index.html'));
});

app.get(['/merci', '/merci/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'merci', 'index.html'));
});

app.get(['/admin', '/admin/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'admin', 'index.html'));
});

app.get(['/form', '/form/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'form', 'index.html'));
});

app.get(['/services', '/services/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'services', 'index.html'));
});

app.get(['/offer', '/offer/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'offer', 'index.html'));
});

app.get(['/about', '/about/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'about', 'index.html'));
});

app.get(['/how-it-works', '/how-it-works/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'how-it-works', 'index.html'));
});

app.get(['/steps', '/steps/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'steps', 'index.html'));
});

app.get(['/order', '/order/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'order', 'index.html'));
});

app.get(['/testimonials', '/testimonials/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'testimonials', 'index.html'));
});

app.get(['/contact', '/contact/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'contact', 'index.html'));
});

app.get(['/faq', '/faq/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'faq', 'index.html'));
});

// Static assets (css, js, media, audio, video)
app.use(express.static(__dirname, {
  extensions: ['html', 'htm']
}));

// Root route
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// 404 handler
app.use((req, res) => {
  const custom404 = path.join(__dirname, '404.html');
  if (fs.existsSync(custom404)) {
    res.status(404).sendFile(custom404);
  } else {
    res.status(404).send('Not Found');
  }
});

// Start Server only after database tables / fallback files are verified/created
dbReadyPromise.finally(() => {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`=========================================`);
    console.log(`🚀 IDARATI Server running on port ${PORT}`);
    console.log(`📦 Database Mode: ${dbType} (connected: ${dbConnected})`);
    console.log(`🌐 Local URL: http://localhost:${PORT}`);
    console.log(`=========================================`);
  });
});
