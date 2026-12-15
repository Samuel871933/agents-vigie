// Seul module qui connaît le format des sessions Google Antigravity (~/.gemini/antigravity/, non public : à adapter s'il change).
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');
const { cost } = require('./pricing');

const norm = (p) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };

// URI file:///... → chemin local normalisé (null si invalide).
function uriPath(u) {
  try { return norm(fileURLToPath(u)); } catch { return null; }
}

// Métadonnées des conversations depuis conversation_summaries.db : { workspace_uris, status, parent_conversation_id, agent_name }.
// Utilise node:sqlite si présent (Node ≥ 22.5), sinon lecture texte de secours pour les environnements Electron plus anciens.
const dbMemo = new Map(); // par base : l'appli et la CLI ont chacune la leur
function readSummaries(agyDir, opts = {}) {
  const f = path.join(agyDir, 'conversation_summaries.db');
  const wal = `${f}-wal`;
  let st;
  try { st = fs.statSync(f); } catch { return new Map(); }
  let wst = null;
  try { wst = fs.statSync(wal); } catch { /* pas de journal WAL */ }
  const k = `${f}:${st.size}:${st.mtimeMs}|${wst ? `${wst.size}:${wst.mtimeMs}` : ''}|${opts.noSqlite ? 'raw' : ''}`;
  if (dbMemo.get(f)?.k === k) return dbMemo.get(f).map;
  const map = new Map();
  let ok = false;
  if (!opts.noSqlite) {
    try {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(f, { readOnly: true });
      try {
        const rows = db.prepare('SELECT conversation_id, workspace_uris, status, parent_conversation_id, agent_name FROM conversation_summaries').all();
        for (const r of rows) {
          let uris = [];
          try { uris = JSON.parse(r.workspace_uris || '[]'); } catch { /* invalide */ }
          map.set(r.conversation_id, {
            paths: Array.isArray(uris) ? uris.map(uriPath).filter(Boolean) : [],
            status: r.status || '',
            parent: r.parent_conversation_id || null,
            nickname: r.agent_name || '',
          });
        }
        ok = true;
      } finally { db.close(); }
    } catch { /* repli sans node:sqlite */ }
  }
  if (!ok) {
    // Repli sans node:sqlite : repère les couples UUID + tableau JSON ["file:///..."] dans la base et son journal WAL.
    const re = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[\s\S]{0,600}?(\["file:\/\/\/[^"\]]+"(?:,"file:\/\/\/[^"\]]+")*\])/g;
    for (const src of [f, wal]) {
      let raw;
      try { raw = fs.readFileSync(src).toString('latin1'); } catch { continue; }
      for (const m of raw.matchAll(re)) {
        let uris = [];
        try { uris = JSON.parse(m[2]); } catch { continue; }
        map.set(m[1], { paths: uris.map(uriPath).filter(Boolean), status: '', parent: null, nickname: '' });
      }
    }
  }
  dbMemo.set(f, { k, map });
  return map;
}

// Dernière écriture d'un transcript : sous Windows le mtime d'un fichier ouvert peut rester figé.
const tails = new Map();
function lastWrite(file) {
  const st = fs.statSync(file), memo = tails.get(file);
  if (memo && memo.size === st.size) return Math.max(st.mtimeMs, memo.t);
  let t = 0, fd;
  try {
    fd = fs.openSync(file, 'r');
    const n = Math.min(st.size, 64 * 1024), b = Buffer.alloc(n);
    fs.readSync(fd, b, 0, n, st.size - n);
    const m = [...b.toString('utf8').matchAll(/"created_at":"([^"]+)"/g)].pop();
    t = (m && Date.parse(m[1])) || 0;
  } catch { /* illisible : mtime seul */ } finally { if (fd !== undefined) fs.closeSync(fd); }
  tails.set(file, { size: st.size, t });
  return Math.max(st.mtimeMs, t);
}

// Dossiers de données : l'appli Antigravity (~/.gemini/antigravity) et la CLI agy (~/.gemini/antigravity-cli), même structure.
const ROOTS = ['antigravity', 'antigravity-cli'];

// Sessions Antigravity du projet actives depuis moins de `within` ms, la plus récente d'abord.
function findAntigravitySessions(home, cwd, within = 0) {
  const target = norm(cwd), all = [];
  for (const root of ROOTS) {
    const agy = path.join(home, '.gemini', root), brain = path.join(agy, 'brain');
    let entries;
    try { entries = fs.readdirSync(brain, { withFileTypes: true }); } catch { continue; }
    const summaries = readSummaries(agy);
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const meta = summaries.get(e.name);
      if (!meta || !meta.paths.includes(target)) continue;
      const f = path.join(brain, e.name, '.system_generated', 'logs', 'transcript.jsonl');
      try { all.push({ f, t: lastWrite(f) }); } catch { /* pas encore de transcript */ }
    }
  }
  return all.filter((x) => Date.now() - x.t < within).sort((a, b) => b.t - a.t).map((x) => x.f);
}

// Extrait le texte utile d'un USER_INPUT (<USER_REQUEST>...</USER_REQUEST> si présent).
function userText(s) {
  if (typeof s !== 'string') return '';
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (m ? m[1] : s).trim();
}

// Les valeurs d'arguments dans transcript.jsonl sont souvent encodées en chaîne JSON (« "\"ls\"" »).
function argVal(v) {
  if (typeof v !== 'string') return v == null ? '' : String(v);
  if (v.startsWith('"') && v.endsWith('"')) { try { return String(JSON.parse(v)); } catch { /* brut */ } }
  return v;
}

// Transcript Antigravity → forme de session de transcript.js.
// input_tokens et cache_read_tokens sont déjà séparés ; le contexte vaut input_tokens + cache_read_tokens.
function parseAntigravity(file) {
  const files = [], events = [], totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, byModel = {};
  let model = 'unknown', start = '', context = 0, lastPrompt = '', requests = 0, conv = 0, tool = 0, usd = 0, priced = true, last = null;
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { /* disparu */ }
  const len = (x) => (typeof x === 'string' ? x.length : JSON.stringify(x ?? '').length);
  let lastToolEv = null;
  for (const l of raw.split('\n')) {
    let e;
    try { e = l.trim() && JSON.parse(l); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    const t = e.created_at || '';
    if (!start && t) start = t;
    last = e;
    if (e.type === 'USER_INPUT') {
      const s = userText(e.content);
      if (s) { lastPrompt = s; conv += s.length; events.push({ t, tool: 'prompt', detail: s.slice(0, 20000), tok: s.length }); }
      lastToolEv = null;
    } else if (e.type === 'PLANNER_RESPONSE') {
      if (e.model) model = e.model;
      const inp = e.input_tokens || 0, out = e.output_tokens || 0, cr = e.cache_read_tokens || 0;
      const hasUsage = !!(inp || out || cr);
      if (hasUsage) {
        requests++;
        context = inp + cr || context;
        const u = { input: inp, output: out, cacheRead: cr, cacheWrite: 0 };
        Object.keys(totals).forEach((x) => { totals[x] += u[x]; const b = (byModel[model] = byModel[model] || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }); b[x] += u[x]; });
        const c = cost(model, { input_tokens: inp, output_tokens: out, cache_read_input_tokens: cr });
        if (c === null) priced = false; else usd += c;
      }
      if (typeof e.content === 'string' && e.content.trim()) {
        const s = e.content.trim(); conv += s.length; events.push({ t, tool: 'texte', detail: s.slice(0, 400), tok: s.length });
      }
      lastToolEv = null;
      for (const tc of e.tool_calls || []) {
        const a = tc.args || {};
        if (/^(write_to_file|write_file|(?:multi_)?replace_file_content|replace|edit|edit_file)$/i.test(tc.name)) {
          const f = a.TargetFile || a.Path || a.FilePath || a.file_path || a.absolute_path || a.path;
          if (typeof f === 'string' && argVal(f)) files.push(argVal(f));
        }
        const detail = argVal(a.CommandLine || a.Path || a.query || a.Prompt || a.focus || a.Recipient || a.ScriptPath || a.Description || '').slice(0, 140);
        const ev = { t, tool: tc.name || 'outil', detail, tok: len(a) };
        events.push(ev);
        lastToolEv = ev;
      }
    } else if (e.type === 'GENERIC' && typeof e.content === 'string') {
      const n = e.content.length;
      tool += n;
      if (lastToolEv) lastToolEv.tok += n;
    }
  }
  events.forEach((ev) => (ev.tok = Math.round(ev.tok / 3.5)));
  // .../.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl → sessionId = <id>
  const parts = path.resolve(file).split(path.sep);
  const bi = parts.lastIndexOf('brain');
  const sessionId = (bi >= 0 && parts[bi + 1]) || path.basename(file, '.jsonl');
  const agyDir = bi > 0 ? parts.slice(0, bi).join(path.sep) : null;
  const meta = agyDir ? readSummaries(agyDir).get(sessionId) : null;
  const parent = meta?.parent || null;
  const nickname = meta?.nickname || (parent ? 'sous-agent antigravity' : '');
  const done = meta?.status === 'CASCADE_RUN_STATUS_IDLE'
    || (!!last && last.type === 'PLANNER_RESPONSE' && last.status === 'DONE' && !(last.tool_calls && last.tool_calls.length));
  return {
    sessionId, start, kind: 'antigravity', parent, nickname,
    empty: !requests && !lastPrompt,
    // effort : suffixe du modèle (gemini-…-high) ; Gemini CLI n'en journalise pas (niveau de réflexion fixé par modèle).
    totals, byModel, agents: [], files: [...new Set(files.reverse())].slice(0, 50), skills: [], leadSkills: [], leadModels: Object.keys(byModel), leadEffort: (/-(minimal|low|medium|high|xhigh|max)$/.exec(model) || [])[1] || '', leadCost: usd, boot: [], todos: [],
    requests, context, lastPrompt, done, cost: usd, priced,
    origin: { idx: 0, mem: 0, mcp: 0, skill: 0, tool: Math.round(tool / 3.5), conv: Math.round(conv / 3.5) },
    events: events.reverse().slice(0, 300),
  };
}

module.exports = { findAntigravitySessions, parseAntigravity, lastWrite, readSummaries };
