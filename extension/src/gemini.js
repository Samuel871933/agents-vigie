// Seul module qui connaît le format des sessions Gemini CLI / Gemini Code Assist (~/.gemini/tmp/<projet>/chats/, non public : à adapter s'il change).
// Source : google-gemini/gemini-cli, packages/core/src/services/chatRecordingService.ts.
const fs = require('fs');
const path = require('path');
const { cost } = require('./pricing');

// Dossier du projet : slug de ~/.gemini/projects.json, sinon le dossier tmp/* dont .project_root est le cwd.
const norm = (p) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
function geminiDir(home, cwd) {
  const tmp = path.join(home, '.gemini', 'tmp'), abs = norm(cwd);
  try {
    const ps = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'projects.json'), 'utf8')).projects || {};
    const slug = ps[path.resolve(cwd)] || Object.entries(ps).find(([k]) => norm(k) === abs)?.[1];
    if (slug) return path.join(tmp, slug);
  } catch { /* pas de registre */ }
  try { for (const d of fs.readdirSync(tmp)) { try { if (norm(fs.readFileSync(path.join(tmp, d, '.project_root'), 'utf8').trim()) === abs) return path.join(tmp, d); } catch { /* autre */ } } } catch { /* pas de Gemini */ }
  return null;
}

// Sessions du projet (et sous-agents : chats/<id du parent>/*.jsonl) bougées depuis moins de `within` ms, la plus récente d'abord.
function findGeminiSessions(home, cwd, within = 0) {
  const dir = geminiDir(home, cwd);
  if (!dir) return [];
  const chats = path.join(dir, 'chats'), all = [];
  const add = (f) => { try { all.push({ f, t: fs.statSync(f).mtimeMs }); } catch { /* disparu */ } };
  try { for (const e of fs.readdirSync(chats, { withFileTypes: true })) {
    const f = path.join(chats, e.name);
    if (e.isDirectory()) { try { fs.readdirSync(f).filter((n) => n.endsWith('.jsonl')).forEach((n) => add(path.join(f, n))); } catch { /* disparu */ } }
    else if (/\.jsonl?$/.test(e.name)) add(f);
  } } catch { return []; }
  return all.filter((x) => Date.now() - x.t < within).sort((a, b) => b.t - a.t).map((x) => x.f);
}

const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('') : '');

// Messages après rejeu du journal : une ligne par écriture, même id → la dernière gagne ; $rewindTo, $patch, $set.messages.
function replay(raw, legacy) {
  const lines = legacy ? [raw] : raw.split('\n'); // ancien .json : un seul objet
  let head = null, msgs = new Map();
  for (const l of lines) {
    let e;
    try { e = l.trim() && JSON.parse(l); } catch { continue; } // ligne malformée : ignorée
    if (!e || typeof e !== 'object') continue;
    if (!head && e.sessionId && !e.id) { head = e; if (Array.isArray(e.messages)) e.messages.forEach((m) => m?.id && msgs.set(m.id, m)); }
    else if (e.$set) { if (Array.isArray(e.$set.messages)) msgs = new Map(e.$set.messages.filter((m) => m?.id).map((m) => [m.id, m])); }
    else if (typeof e.$rewindTo === 'string') { const ks = [...msgs.keys()], i = ks.indexOf(e.$rewindTo); if (i >= 0) ks.slice(i).forEach((k) => msgs.delete(k)); }
    else if (e.$patch) {
      const p = e.$patch, ups = p.id ? [p] : Array.isArray(p.updates) ? p.updates : Object.entries(p.updates || {}).map(([id, u]) => ({ id, ...u }));
      ups.forEach((u) => msgs.has(u.id) && msgs.set(u.id, { ...msgs.get(u.id), ...u }));
      (p.removeIds || []).forEach((id) => msgs.delete(id));
    } else if (typeof e.id === 'string') msgs.set(e.id, e);
  }
  return { head: head || {}, messages: [...msgs.values()] };
}

// Session → forme de session de transcript.js. tokens.input inclut tokens.cached (on les sépare) ; les pensées sont facturées en sortie.
function parseGemini(file) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { /* disparu */ }
  const { head, messages } = replay(raw, file.endsWith('.json'));
  const files = [], events = [], totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, byModel = {};
  let model = 'unknown', context = 0, lastPrompt = '', requests = 0, conv = 0, tool = 0, mem = 0, usd = 0, priced = true;
  const len = (x) => (typeof x === 'string' ? x.length : JSON.stringify(x ?? '').length);
  for (const m of messages) {
    const t = m.timestamp || '', s = text(m.content);
    if (m.type === 'user') {
      if (s.startsWith('<session_context>')) { mem += s.length; continue; } // contexte injecté au démarrage, pas une demande
      lastPrompt = s; conv += s.length; events.push({ t, tool: 'prompt', detail: s.slice(0, 20000), tok: s.length });
    } else if (m.type === 'gemini') {
      model = m.model || model; requests += m.tokens ? 1 : 0;
      const k = m.tokens || {}, cached = k.cached || 0;
      const u = { input: Math.max(0, (k.input || 0) - cached), output: (k.output || 0) + (k.thoughts || 0), cacheRead: cached, cacheWrite: 0 };
      if (k.input) context = k.input;
      Object.keys(totals).forEach((x) => { totals[x] += u[x]; const b = (byModel[model] = byModel[model] || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }); b[x] += u[x]; });
      const c = cost(model, { input_tokens: u.input, output_tokens: u.output, cache_read_input_tokens: u.cacheRead });
      if (c === null) priced = priced && !m.tokens; else usd += c;
      if (s.trim()) { conv += s.length; events.push({ t, tool: 'texte', detail: s.trim().slice(0, 400), tok: s.length }); }
      for (const c of m.toolCalls || []) {
        const a = c.args || {}, n = len(c.result);
        if (/^(write_file|replace|edit|edit_file|multi_edit)$/i.test(c.name)) {
          const f = a.file_path || a.absolute_path || a.path || a.filePath;
          if (typeof f === 'string' && f) files.push(f);
        }
        tool += n;
        events.push({ t: c.timestamp || t, tool: c.name || 'outil', detail: String(a.command || a.file_path || a.absolute_path || a.path || a.pattern || a.query || c.description || '').slice(0, 140), tok: len(a) + n });
      }
    }
  }
  events.forEach((ev) => (ev.tok = Math.round(ev.tok / 3.5)));
  // Sous-agent : chats/<id du parent>/x.jsonl ; parent = la session principale la plus récente qui finit par les 8 premiers caractères de cet id.
  const dir = path.dirname(file);
  let parent = null;
  if (path.basename(dir) !== 'chats') {
    const pid = path.basename(dir).slice(0, 8), up = path.dirname(dir);
    try { parent = fs.readdirSync(up).filter((n) => n.startsWith('session-') && n.replace(/\.jsonl?$/, '').endsWith(pid)).map((n) => ({ n, t: fs.statSync(path.join(up, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t)[0]?.n.replace(/\.jsonl?$/, '') || null; } catch { /* disparu */ }
  }
  const last = messages[messages.length - 1];
  return { sessionId: path.basename(file).replace(/\.jsonl?$/, ''), // Code Assist donne le même sessionId (« a2a-server ») à toutes ses sessions : le fichier distingue
    start: head.startTime || messages[0]?.timestamp || '', kind: 'gemini', parent, nickname: parent ? 'sous-agent gemini' : '',
    empty: !messages.some((m) => m.type === 'gemini') && !lastPrompt, // Code Assist crée des sessions de contexte seul, sans échange
    totals, byModel, agents: [], files: [...new Set(files.reverse())].slice(0, 50), skills: [], leadSkills: [], leadModels: Object.keys(byModel), leadCost: usd, boot: [], todos: [], requests, context, lastPrompt,
    done: !!last && last.type !== 'user' && !(last.toolCalls || []).some((c) => /^(scheduled|validating|executing|awaiting)/.test(c.status || '')),
    cost: usd, priced, origin: { idx: 0, mem: Math.round(mem / 3.5), mcp: 0, skill: 0, tool: Math.round(tool / 3.5), conv: Math.round(conv / 3.5) }, events: events.reverse().slice(0, 300) };
}

module.exports = { findGeminiSessions, parseGemini, geminiDir };
