// Seul module qui connaît le format des rollouts Codex CLI (~/.codex/sessions/AAAA/MM/JJ/rollout-*.jsonl, non public : à adapter si il change).
const fs = require('fs');
const path = require('path');
const { cost } = require('./pricing');

// cwd du projet : session_meta, 1re ligne du fichier (grosse : instructions de base), seule lue.
function headCwd(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(256 * 1024), n = fs.readSync(fd, b, 0, b.length, 0);
    return JSON.parse(b.toString('utf8', 0, n).split('\n')[0]).payload?.cwd || null;
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// Dernière écriture d'un rollout. Codex garde le fichier ouvert : sous Windows son mtime reste figé à l'ouverture
// alors que la taille grandit. On prend donc aussi l'heure de la dernière ligne, relue seulement quand la taille change.
// shortcut: seule la fin du fichier (64 Ko) est lue ; si la dernière ligne est plus longue, l'heure vient d'une ligne antérieure (ou du mtime).
const tails = new Map();
function lastWrite(file) {
  const st = fs.statSync(file), memo = tails.get(file);
  if (memo && memo.size === st.size) return Math.max(st.mtimeMs, memo.t);
  let t = 0, fd;
  try {
    fd = fs.openSync(file, 'r');
    const n = Math.min(st.size, 64 * 1024), b = Buffer.alloc(n);
    fs.readSync(fd, b, 0, n, st.size - n);
    const m = [...b.toString('utf8').matchAll(/\{"timestamp":"([^"]+)"/g)].pop();
    t = (m && Date.parse(m[1])) || 0;
  } catch { /* illisible : mtime seul */ } finally { if (fd !== undefined) fs.closeSync(fd); }
  tails.set(file, { size: st.size, t });
  return Math.max(st.mtimeMs, t);
}

// Rollouts du projet (cwd exact) écrits depuis moins de `within` ms, le plus récent d'abord.
const norm = (p) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
function findCodexSessions(home, cwd, within = 0) {
  const root = path.join(home, '.codex', 'sessions'), all = [], target = norm(cwd);
  const walk = (d) => { try { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name);
    if (e.isDirectory()) walk(f); else if (e.name.endsWith('.jsonl')) { try { all.push({ f, t: lastWrite(f) }); } catch { /* disparu */ } }
  } } catch { /* pas de dossier Codex */ } };
  walk(root);
  return all.filter((x) => Date.now() - x.t < within).sort((a, b) => b.t - a.t).filter((x) => { const c = headCwd(x.f); return c && norm(c) === target; }).map((x) => x.f);
}

// rate_limits Codex { primary|secondary: { used_percent, window_minutes, resets_at (s) } } → format de la status line Claude.
const WIN = { 300: 'five_hour', 10080: 'seven_day' };
function codexLimits(rl, at) {
  const out = { at };
  for (const w of [rl.primary, rl.secondary]) if (w && typeof w.used_percent === 'number') out[WIN[w.window_minutes] || `${w.window_minutes}_min`] = { used_percentage: w.used_percent, resets_at: w.resets_at };
  return Object.keys(out).length > 1 ? out : null;
}

// Rollout → forme de session de transcript.js. Les compteurs token_count sont cumulatifs : le dernier gagne.
// input_tokens inclut cached_input_tokens (on les sépare) ; output_tokens inclut le raisonnement.
function parseCodex(file) {
  const files = [], changed = [], events = [], byId = new Map();
  let sessionId = null, parent = null, nickname = '', start = '', model = 'unknown', effort = '', usage = null, limits = null, context = 0, lastPrompt = '', done = false, requests = 0, conv = 0, tool = 0;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { text = ''; }
  const len = (x) => (typeof x === 'string' ? x.length : JSON.stringify(x ?? '').length);
  for (const l of text.split('\n')) {
    let e;
    try { e = l.trim() && JSON.parse(l); } catch { continue; } // ligne malformée : ignorée
    const p = e?.payload;
    if (!p || typeof p !== 'object') continue;
    const t = e.timestamp || '';
    if (e.type === 'session_meta') { if (!sessionId) { sessionId = p.id || null; start = p.timestamp || t; parent = p.parent_thread_id || null; nickname = p.agent_nickname || ''; } } // un fork recopie la session_meta du parent : seule la 1re compte
    else if (e.type === 'turn_context' && p.model) { model = p.model; if (typeof p.effort === 'string') effort = p.effort; }
    else if (e.type === 'event_msg') {
      if (p.type === 'task_started') done = false;
      else if (p.type === 'task_complete' || p.type === 'turn_aborted') done = true;
      else if (p.type === 'user_message' && p.message) { lastPrompt = p.message; conv += p.message.length; events.push({ t, tool: 'prompt', detail: p.message.slice(0, 20000), tok: p.message.length }); }
      else if (p.type === 'agent_message' && p.message?.trim()) { conv += p.message.length; events.push({ t, tool: 'texte', detail: p.message.trim().slice(0, 400), tok: p.message.length }); }
      // Écriture réussie (apply_patch direct ou appelé depuis l'outil exec) : chemins complets, dans changes.
      else if (p.type === 'item_completed' && p.item?.type === 'FileChange' && p.item.status === 'completed') changed.push(...Object.keys(p.item.changes || {}));
      else if (p.type === 'token_count') {
        if (p.rate_limits) limits = codexLimits(p.rate_limits, Date.parse(t) || 0) || limits; // quotas de l'abonnement ChatGPT, joints à chaque relevé
        if (p.info?.total_token_usage) { usage = p.info.total_token_usage; context = p.info.last_token_usage?.input_tokens || context; requests++; }
      }
    } else if (e.type === 'response_item') {
      if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        const raw = p.arguments ?? p.input ?? '';
        let a = raw;
        if (typeof raw === 'string') { try { a = JSON.parse(raw) ?? {}; } catch { /* custom_tool_call : code brut */ } }
        if (p.name === 'apply_patch') {
          const patch = typeof a === 'string' ? a : a.patch || a.input;
          if (typeof patch === 'string') for (const m of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File:[ \t]*(.+)$/gm)) files.push(m[1].trim());
        } else if (/^(write_?file|edit_?file|write|edit|multi_?edit|replace)$/i.test(p.name)) {
          const f = a.file_path || a.path || a.absolute_path || a.filePath;
          if (typeof f === 'string' && f) files.push(f);
        }
        const ev = { t, tool: p.name || 'outil', detail: String(a.cmd || a.command || (typeof raw === 'string' ? raw : '')).slice(0, 140), tok: len(raw) };
        conv += ev.tok; events.push(ev); if (p.call_id) byId.set(p.call_id, ev);
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const n = len(p.output); tool += n; const ev = byId.get(p.call_id); if (ev) ev.tok += n;
      }
    }
  }
  events.forEach((ev) => (ev.tok = Math.round(ev.tok / 3.5)));
  const u = usage || {}, cached = u.cached_input_tokens || 0;
  const totals = { input: Math.max(0, (u.input_tokens || 0) - cached), output: u.output_tokens || 0, cacheRead: cached, cacheWrite: u.cache_write_input_tokens || 0 };
  const usd = usage ? cost(model, { input_tokens: totals.input, output_tokens: totals.output, cache_read_input_tokens: cached, cache_creation_input_tokens: totals.cacheWrite }) : 0;
  return { sessionId: sessionId || path.basename(file, '.jsonl'), start, kind: 'codex', parent, nickname, totals, byModel: usage ? { [model]: { ...totals } } : {}, agents: [], files: [...new Set((changed.length ? changed : files).reverse())].slice(0, 50), skills: [], leadSkills: [], leadModels: usage ? [model] : [], leadEffort: effort, limits,
    leadCost: usd ?? 0, boot: [], todos: [], requests, context, lastPrompt, done, cost: usd ?? 0, priced: usd !== null,
    origin: { idx: 0, mem: 0, mcp: 0, skill: 0, tool: Math.round(tool / 3.5), conv: Math.round(conv / 3.5) }, events: events.reverse().slice(0, 300) };
}

module.exports = { findCodexSessions, parseCodex, lastWrite };
