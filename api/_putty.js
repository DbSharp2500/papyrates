// api/_putty.js
// The ONLY door Putty (the AI data-entry agent on the server) has into the database. Not a route itself
// (Vercel excludes files starting with "_"); api/db-proxy/[...path].js hands every request that carries an
// x-putty-token header to puttyHandle() below, so the site stays within Vercel's 12-function limit.
//
// What Putty may do, and nothing else:
//   READ   letters, people, manuscripts, institutions, letter_people, letter_manuscripts, manuscript_registry
//   ADD    letters (always saved as AI-only: ai_only = true, ai_agent, ai_run_id and ai_entered_at are set HERE,
//          never taken from the request), people (description is stamped "Added by Putty ... not yet checked"),
//          letter_people and letter_manuscripts links - but only onto letters that are still AI-only
//   EDIT   its own letters, but only while they are still AI-only (a person's "I have checked this record"
//          locks the record against Putty), and never the ai_* columns
//   REMOVE its own people/manuscript links on a letter that is still AI-only (to redo them)
// It cannot: delete a letter or a person, edit a record a person has checked, create a manuscript,
// touch any other table, or call a database function.
// Every write needs an x-putty-run header (the run number) so a whole run can be listed or undone.

import crypto from 'crypto';
import { sb } from './_sb.js';

const PATH_KEY = '...path';
const RUN_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{2,39}$/;

const READ_TABLES = new Set(['letters', 'people', 'manuscripts', 'institutions', 'letter_people', 'letter_manuscripts', 'manuscript_registry']);

const DOC_TYPES = ['Correspondence', 'Institutional Record', 'Financial Document', 'Interview / Oral History', 'Scholarly Work', 'Press / Media', 'Legal Document', 'Journal / Diary', 'Manuscript Image', 'Literary Manuscript'];
const CONTENT_STATUSES = ['available', 'transcription_only', 'citation_only', 'do_not_have', 'does_not_exist'];
const ROLES = ['author', 'recipient', 'subject', 'annotator', 'mentioned'];
const SHARE_RE = /^https:\/\/[a-z0-9-]+(-my)?\.sharepoint\.com\//i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// field -> kind. Anything not listed here is refused.
const LETTER_FIELDS = {
  title: 'title', author_id: 'id', recipient_id: 'id', institution_id: 'id',
  date_of_letter: 'date', date_from: 'date', date_to: 'date',
  description: 'bigtext', translation: 'bigtext', full_text: 'bigtext',
  language: 'short', sharing_link: 'link', papyri_id: 'short',
  author_name: 'name', recipient_name: 'name',
  document_type: 'doctype', content_status: 'status',
  publication_stage: 'mid', publication_venue: 'mid', currency: 'short', photographer: 'mid', image_format: 'mid', condition_notes: 'mid',
  amount: 'number',
};

export function puttyRequested(req) {
  return req.headers['x-putty-token'] !== undefined;
}

export function puttyAuthorized(req) {
  const expected = process.env.PUTTY_TOKEN || '';
  if (expected.length < 32) return false;            // refuse to run with a weak/missing secret
  const given = String(req.headers['x-putty-token'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function bad(res, msg, code = 400) { return res.status(code).json({ error: msg }); }

function cleanValue(kind, v) {
  if (v === null || v === undefined || v === '') return { v: null };
  switch (kind) {
    case 'title': { if (typeof v !== 'string' || !v.trim() || v.length > 300) return { err: 'title must be 1-300 characters' }; return { v: v.trim() }; }
    case 'id': { const n = Number(v); if (!Number.isInteger(n) || n < 1) return { err: 'id must be a positive integer' }; return { v: n }; }
    case 'date': { if (typeof v !== 'string' || !DATE_RE.test(v) || Number.isNaN(Date.parse(v))) return { err: 'date must be YYYY-MM-DD' }; return { v }; }
    case 'bigtext': { if (typeof v !== 'string' || v.length > 600000) return { err: 'text missing or too long' }; return { v }; }
    case 'short': { if (typeof v !== 'string' || v.length > 100) return { err: 'value too long' }; return { v }; }
    case 'name': { if (typeof v !== 'string' || v.length > 200) return { err: 'name too long' }; return { v }; }
    case 'mid': { if (typeof v !== 'string' || v.length > 1000) return { err: 'value too long' }; return { v }; }
    case 'link': { if (typeof v !== 'string' || v.length > 2000 || !SHARE_RE.test(v)) return { err: 'sharing_link must be an https SharePoint/OneDrive link' }; return { v }; }
    case 'doctype': { if (!DOC_TYPES.includes(v)) return { err: 'unknown document_type' }; return { v }; }
    case 'status': { if (!CONTENT_STATUSES.includes(v)) return { err: 'unknown content_status' }; return { v }; }
    case 'number': { const n = Number(v); if (!Number.isFinite(n)) return { err: 'amount must be a number' }; return { v: n }; }
    default: return { err: 'bad field' };
  }
}

// partial = true for PATCH (only the fields sent). Otherwise every field is written explicitly, so a batch of rows
// with different fields never overwrites a column default with NULL.
function cleanLetter(o, partial) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { error: 'row must be an object' };
  for (const k of Object.keys(o)) if (!(k in LETTER_FIELDS)) return { error: `field not allowed: ${k}` };
  const row = {};
  for (const [k, kind] of Object.entries(LETTER_FIELDS)) {
    if (partial && !(k in o)) continue;
    const r = cleanValue(kind, o[k]);
    if (r.err) return { error: `${k}: ${r.err}` };
    row[k] = r.v;
  }
  if (!partial) {
    if (!row.title) return { error: 'title is required' };
    if (!row.document_type) row.document_type = 'Correspondence';
    if (!row.content_status) row.content_status = 'available';
  } else {
    if ('title' in row && !row.title) return { error: 'title cannot be emptied' };
    if ('document_type' in row && !row.document_type) return { error: 'document_type cannot be emptied' };
    if ('content_status' in row && !row.content_status) return { error: 'content_status cannot be emptied' };
  }
  return { row };
}

async function forward(res, table, params, method, body, prefer) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (Array.isArray(v)) v.forEach(x => sp.append(k, x)); else sp.append(k, v);
  }
  const qs = sp.toString();
  const key = process.env.SUPABASE_KEY;
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  if (prefer) headers.Prefer = prefer;
  const up = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${table}${qs ? '?' + qs : ''}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await up.text();
  const cr = up.headers.get('content-range');
  if (cr) res.setHeader('Content-Range', cr);
  res.setHeader('Content-Type', up.headers.get('content-type') || 'application/json');
  return res.status(up.status).send(text);
}

// every letter id must exist and still be AI-only
async function allAiOnly(ids) {
  const uniq = [...new Set(ids)];
  if (!uniq.length || !uniq.every(n => Number.isInteger(n) && n > 0)) return false;
  const rows = await sb(`letters?id=in.(${uniq.join(',')})&select=id,ai_only&limit=${uniq.length + 1}`);
  return Array.isArray(rows) && rows.length === uniq.length && rows.every(r => r.ai_only === true);
}

export async function puttyHandle(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  const segs = req.query[PATH_KEY] || [];
  const table = Array.isArray(segs) ? segs.join('/') : String(segs);
  const method = req.method;
  const params = { ...req.query };
  delete params[PATH_KEY];

  try {
    if (method === 'GET') {
      if (!READ_TABLES.has(table)) return bad(res, 'Table not allowed for Putty', 403);
      return await forward(res, table, params, 'GET');
    }

    const run = String(req.headers['x-putty-run'] || '');
    if (!RUN_RE.test(run)) return bad(res, 'x-putty-run header (the run number) is missing or invalid');
    const log = (extra) => console.log(JSON.stringify({ putty: true, method, table, run, ...extra }));
    let body;
    try { body = req.body === undefined || req.body === null ? undefined : (typeof req.body === 'string' ? JSON.parse(req.body) : req.body); }
    catch { return bad(res, 'Body is not valid JSON'); }

    // ---- add letters (always AI-only) ----
    if (method === 'POST' && table === 'letters') {
      const rows = Array.isArray(body) ? body : [body];
      if (rows.length < 1 || rows.length > 25) return bad(res, '1 to 25 letters per request');
      const now = new Date().toISOString();
      const out = [];
      for (let i = 0; i < rows.length; i++) {
        const c = cleanLetter(rows[i], false);
        if (c.error) return bad(res, `letter ${i}: ${c.error}`);
        out.push({ ...c.row, ai_only: true, ai_agent: 'Putty', ai_run_id: run, ai_entered_at: now });
      }
      log({ n: out.length });
      return await forward(res, 'letters', { select: 'id,title,date_of_letter,sharing_link,ai_run_id' }, 'POST', out, 'return=representation');
    }

    // ---- add people (stamped so a reviewer can tell) ----
    if (method === 'POST' && table === 'people') {
      const rows = Array.isArray(body) ? body : [body];
      if (rows.length < 1 || rows.length > 10) return bad(res, '1 to 10 people per request');
      const out = [];
      for (let i = 0; i < rows.length; i++) {
        const o = rows[i];
        if (!o || typeof o !== 'object' || Array.isArray(o)) return bad(res, `person ${i}: must be an object`);
        for (const k of Object.keys(o)) if (!['first_name', 'last_name', 'description'].includes(k)) return bad(res, `person ${i}: field not allowed: ${k}`);
        const last = typeof o.last_name === 'string' ? o.last_name.trim() : '';
        const first = typeof o.first_name === 'string' ? o.first_name.trim() : '';
        if (!last || last.length > 100 || first.length > 100) return bad(res, `person ${i}: last_name required (max 100 characters)`);
        const desc = typeof o.description === 'string' ? o.description.trim().slice(0, 2000) : '';
        out.push({ first_name: first || null, last_name: last, description: `[Added by Putty, run ${run}; not yet checked by a person.]${desc ? ' ' + desc : ''}` });
      }
      log({ n: out.length });
      return await forward(res, 'people', { select: 'id,first_name,last_name' }, 'POST', out, 'return=representation');
    }

    // ---- link people / manuscripts to a letter that is still AI-only ----
    if (method === 'POST' && (table === 'letter_people' || table === 'letter_manuscripts')) {
      const rows = Array.isArray(body) ? body : [body];
      if (rows.length < 1 || rows.length > 200) return bad(res, '1 to 200 links per request');
      const out = [];
      for (let i = 0; i < rows.length; i++) {
        const o = rows[i];
        if (!o || typeof o !== 'object' || Array.isArray(o)) return bad(res, `link ${i}: must be an object`);
        const lid = Number(o.letter_id);
        if (table === 'letter_people') {
          for (const k of Object.keys(o)) if (!['letter_id', 'person_id', 'role'].includes(k)) return bad(res, `link ${i}: field not allowed: ${k}`);
          const pid = Number(o.person_id);
          if (!Number.isInteger(lid) || !Number.isInteger(pid) || !ROLES.includes(o.role)) return bad(res, `link ${i}: letter_id, person_id and a valid role are required`);
          out.push({ letter_id: lid, person_id: pid, role: o.role });
        } else {
          for (const k of Object.keys(o)) if (!['letter_id', 'manuscript_id'].includes(k)) return bad(res, `link ${i}: field not allowed: ${k}`);
          const mid = Number(o.manuscript_id);
          if (!Number.isInteger(lid) || !Number.isInteger(mid)) return bad(res, `link ${i}: letter_id and manuscript_id are required`);
          out.push({ letter_id: lid, manuscript_id: mid });
        }
      }
      if (!(await allAiOnly(out.map(r => r.letter_id)))) return bad(res, 'Every letter must exist and still be AI-only (not yet checked by a person)', 403);
      log({ n: out.length });
      return await forward(res, table, {}, 'POST', out, 'return=minimal,resolution=ignore-duplicates');
    }

    // ---- fix one of its own letters while it is still AI-only ----
    if (method === 'PATCH' && table === 'letters') {
      const keys = Object.keys(params);
      if (keys.some(k => k !== 'id' && k !== 'select') || !/^eq\.\d+$/.test(String(params.id || ''))) return bad(res, 'PATCH must target exactly one letter: ?id=eq.<number>');
      const c = cleanLetter(body, true);
      if (c.error) return bad(res, c.error);
      if (!Object.keys(c.row).length) return bad(res, 'nothing to change');
      log({ id: params.id });
      const resp = await sb(`letters?id=${params.id}&ai_only=eq.true&select=id,title,ai_run_id`, { method: 'PATCH', body: c.row, prefer: 'return=representation' });
      if (!Array.isArray(resp) || resp.length === 0) return bad(res, 'Letter not found, or a person has already checked it (Putty may not change it)', 409);
      return res.status(200).json(resp);
    }

    // ---- remove its own links on a letter that is still AI-only ----
    if (method === 'DELETE' && (table === 'letter_people' || table === 'letter_manuscripts')) {
      const allowedKeys = table === 'letter_people' ? ['letter_id', 'role', 'person_id'] : ['letter_id', 'manuscript_id'];
      const keys = Object.keys(params);
      if (keys.some(k => !allowedKeys.includes(k)) || !/^eq\.\d+$/.test(String(params.letter_id || ''))) return bad(res, 'DELETE must target one letter: ?letter_id=eq.<number>');
      const lid = Number(String(params.letter_id).slice(3));
      if (!(await allAiOnly([lid]))) return bad(res, 'Letter must exist and still be AI-only', 403);
      log({ letter_id: lid });
      return await forward(res, table, params, 'DELETE', undefined, 'return=minimal');
    }

    return bad(res, 'Not allowed for Putty', 403);
  } catch (e) {
    console.error('putty gate error:', e && e.message);
    return res.status(502).json({ error: 'Putty gate error' });
  }
}
