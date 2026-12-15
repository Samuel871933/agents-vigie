// Seul module qui connaît le format des transcripts Claude Code (non public : à adapter si il change).
const fs = require('fs');
const path = require('path');
const { cost } = require('./pricing');
const skillfile = require('./skillfile');

const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const add = (a, b) => {
  a.input += b.input; a.output += b.output; a.cacheRead += b.cacheRead; a.cacheWrite += b.cacheWrite;
};

function readLines(file) {
  const out = [];
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
    try { const e = l.trim() && JSON.parse(l); if (e && typeof e === 'object') out.push(e); } catch { /* ligne malformée : ignorée */ }
  }
  return out;
}

// Pièces jointes du transcript → origine des tokens dans le contexte (estimation par la taille du texte).
const ORIGIN = { skill_listing: 'idx', instructions: 'mem', session_context: 'mem', nested_memory: 'mem',
  mcp_instructions_delta: 'mcp', deferred_tools_delta: 'mcp', agent_listing_delta: 'mcp', hook_success: 'skill', hook_additional_context: 'skill' };

// Skill injectée par le routeur Vigie (src/router.js context) ; \\? : contenu resté en JSON échappé.
const ROUTED = /<skill name=\\?"(\w[\w:.-]*)\\?" source=\\?"vigie-routing\\?">[\s\S]*?<\/skill>/g;

// Un fichier jsonl → usage dédoublonné par message.id (la dernière ligne gagne), skills, todos.
function parseFile(file) {
  const msgs = new Map(); // message.id -> { model, usage }
  const skills = new Set();
  const files = [], events = [];
  let todos = [], sessionId = null, start = '', anon = 0, context = 0, lastPrompt = '', done = false, handedBack = false, cleared = ''; // done : tour terminé (réponse finale ou interruption)
  const origin = { idx: 0, mem: 0, mcp: 0, skill: 0, tool: 0, conv: 0 }; // caractères, convertis en tokens plus bas
  const len = (x) => (typeof x === 'string' ? x.length : JSON.stringify(x ?? '').length);
  // Images : leur base64 ne reflète pas leur coût (≈ 1 500 tokens pour une capture), on compte un forfait en caractères.
  const IMG = 1500 * 3.5;
  const size = (c) => (Array.isArray(c) ? c.reduce((a, b) => a + (b?.type === 'image' ? IMG : b?.type === 'text' ? b.text.length : len(b)), 0) : len(c));
  const boot = new Map(); // contexte injecté à chaque démarrage par un hook SessionStart (ex. ponytail, swarmod), par commande : la dernière gagne
  const byId = new Map(); // tool_use_id -> événement : on lui ajoute la taille de son résultat (tok en caractères jusqu'à la fin)
  const spawns = []; // tool_use_id des sous-agents lancés : leur meta.json (toolUseId) dit qui les a lancés
  const routed = (txt, t) => { for (const m of txt.matchAll(ROUTED)) { skills.add(m[1]); events.push({ t, tool: 'Skill', detail: m[1], via: 'routeur', tok: m[0].length }); } };
  let effort = ''; // niveau d'effort de la dernière requête (output_config de la requête API journalisée)
  for (const e of readLines(file)) {
    sessionId = sessionId || e.sessionId || null;
    if (e.type === 'api-request-blob' && typeof e.message?.output_config?.effort === 'string') effort = e.message.output_config.effort;
    start = start || e.timestamp || '';
    if (e.type === 'attachment' && e.attachment) {
      const k = ORIGIN[e.attachment.type];
      if (k) origin[k] += len(e.attachment.content ?? e.attachment);
      const a = e.attachment;
      if (a.hookEvent === 'SessionStart' && a.type === 'hook_success' && typeof a.content === 'string' && a.content.trim()) boot.set(a.command || a.hookName, { command: a.command || a.hookName || '', text: a.content.slice(0, 300), tok: Math.round(a.content.length / 3.5) });
      // hook_success répète la même sortie : on ne lit que hook_additional_context
      if (e.attachment.type === 'hook_additional_context') { const c = e.attachment.content; routed(typeof c === 'string' ? c : JSON.stringify(c ?? ''), e.timestamp || ''); }
    }
    if (e.type === 'user' && e.message) {
      const c = e.message.content;
      for (const b of Array.isArray(c) ? c : []) if (b?.type === 'tool_result') { const n = size(b.content); origin.tool += n; const ev = byId.get(b.tool_use_id); if (ev) ev.tok += n; }
      if (e.isMeta && byId.has(e.sourceToolUseID)) byId.get(e.sourceToolUseID).tok += len(c);
      // Ouverte par /clear (avant toute réponse) : la session remplacée a cessé d'écrire à cet instant.
      if (!cleared && !msgs.size && typeof c === 'string' && c.includes('<command-name>/clear</command-name>')) cleared = e.timestamp || '';
      if (e.isMeta) origin.skill += len(c); // contenu d'une skill chargée, sortie de commande
      else if (typeof c === 'string') origin.conv += c.length;
      else for (const b of Array.isArray(c) ? c : []) if (b?.type === 'text') origin.conv += b.text.length;
    }
    if (e.type === 'user' && !e.isMeta && e.message) {
      const c = e.message.content;
      const t = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '';
      if (t) handedBack = false; // un sous-agent relancé (SendMessage) repart
      done = handedBack || /^\[Request interrupted/.test(t);
      if (t) routed(t, e.timestamp || ''); // 1re entrée d'un sous-agent : son prompt, complété par le hook PreToolUse
      if (t && !/^<(command-|local-command|system-reminder|task-notification|bash-|agent-message|user-memory)/.test(t)) { // balises de Claude Code (commandes, rappels) ; un collage XML/HTML reste un prompt
        lastPrompt = t;
        // Prompt reçu : celui de l'utilisateur pour le lead, celui réellement reçu (injections comprises) pour un sous-agent.
        events.push({ t: e.timestamp || '', tool: 'prompt', detail: t.slice(0, 20000), tok: t.length }); // shortcut: tronqué à 20 000 caractères pour garder le message léger
      }
    }
    const m = e.type === 'assistant' && e.message;
    if (!m) continue;
    // Un sous-agent finit par l'outil SubagentHandback, pas par end_turn.
    if (Array.isArray(m.content) && m.content.some((b) => b?.type === 'tool_use' && b.name === 'SubagentHandback')) handedBack = true;
    done = handedBack || (!!m.stop_reason && m.stop_reason !== 'tool_use'); // end_turn, max_tokens… ; null pendant l'écriture
    if (m.usage) {
      msgs.set(m.id || `anon${anon++}`, { model: m.model || 'unknown', usage: m.usage });
      context = (m.usage.input_tokens || 0) + (m.usage.cache_read_input_tokens || 0) + (m.usage.cache_creation_input_tokens || 0);
    }
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (!b) continue;
      if (b.type === 'text' && b.text.trim()) { origin.conv += b.text.length; events.push({ t: e.timestamp || '', tool: 'texte', detail: b.text.trim().slice(0, 400), tok: b.text.length }); }
      if (b.type !== 'tool_use') continue;
      origin.conv += len(b.input);
      const i = b.input || {};
      if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name)) {
        const f = i.file_path || i.notebook_path;
        if (typeof f === 'string' && f) files.push(f);
      }
      const ev = { t: e.timestamp || '', tool: b.name, detail: String(i.skill || i.description || i.file_path || i.command || i.pattern || i.url || '').slice(0, 140), tok: len(b.input) };
      events.push(ev);
      if (b.id) byId.set(b.id, ev);
      if (b.id && /^(Agent|Task)$/.test(b.name)) spawns.push(b.id);
      if (b.name === 'Skill' && b.input && b.input.skill) skills.add(b.input.skill);
      if (b.name === 'TodoWrite' && b.input && Array.isArray(b.input.todos)) todos = b.input.todos;
    }
  }
  events.forEach((ev) => (ev.tok = Math.round(ev.tok / 3.5)));
  const totals = zero(), byModel = {};
  let usd = 0, priced = true;
  for (const { model, usage: u } of msgs.values()) {
    const c = cost(model, u);
    if (c === null) priced = false; else usd += c;
    const t = {
      input: u.input_tokens || 0, output: u.output_tokens || 0,
      cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0,
    };
    add(totals, t);
    add(byModel[model] = byModel[model] || zero(), t);
  }
  return { sessionId, start, spawns, files: [...new Set(files.reverse())].slice(0, 50), totals, byModel, skills: [...skills], boot: [...boot.values()], todos, requests: msgs.size, events, context, lastPrompt, done, cleared, effort,
    cost: usd, priced, origin: Object.fromEntries(Object.entries(origin).map(([k, v]) => [k, Math.round(v / 3.5)])) };
}

function parseSession(file) {
  const main = parseFile(file);
  const sessionId = main.sessionId || path.basename(file, '.jsonl');
  const subDir = path.join(file.replace(/\.jsonl$/, ''), 'subagents');
  const totals = { ...main.totals }, byModel = {}, skills = new Set(main.skills);
  for (const [k, v] of Object.entries(main.byModel)) byModel[k] = { ...v };
  let requests = main.requests, usd = main.cost, priced = main.priced;
  const agents = [];
  const events = main.events.map((e) => ({ ...e, agent: 'lead' }));
  let names = [];
  try { names = fs.readdirSync(subDir).filter((n) => /^agent-.*\.jsonl$/.test(n)); } catch { /* pas de sous-agents */ }
  for (const n of names) {
    let a;
    try { a = parseFile(path.join(subDir, n)); } catch { continue; } // lien cassé / fichier disparu : on ignore ce sous-agent
    let description = '', spawnedBy = '';
    try { ({ description = '', toolUseId: spawnedBy = '' } = JSON.parse(fs.readFileSync(path.join(subDir, n.replace(/\.jsonl$/, '.meta.json')), 'utf8'))); } catch { /* meta absent */ }
    const id = n.slice(6, -6);
    let mtime = 0; // fichier supprimé entre readdir et stat : on ne plante pas tout le panneau
    try { mtime = fs.statSync(path.join(subDir, n)).mtimeMs; } catch { /* disparu */ }
    usd += a.cost; priced = priced && a.priced;
    agents.push({ id, description, spawnedBy, spawns: a.spawns, done: a.done, cost: a.cost, totals: a.totals, skills: a.skills, files: a.files, models: Object.keys(a.byModel), effort: a.effort, mtime, origin: a.origin, context: a.context, lastPrompt: a.lastPrompt });
    events.push(...a.events.map((e) => ({ ...e, agent: description || id, aid: id })));
    add(totals, a.totals);
    for (const [k, v] of Object.entries(a.byModel)) add(byModel[k] = byModel[k] || zero(), v);
    a.skills.forEach((s) => skills.add(s));
    requests += a.requests;
  }
  // Parent : l'agent dont le transcript contient l'appel Agent qui l'a lancé ; inconnu → le lead.
  for (const a of agents) a.parent = (a.spawnedBy && agents.find((x) => x !== a && x.spawns.includes(a.spawnedBy))?.id) || 'lead';
  for (const a of agents) { delete a.spawns; delete a.spawnedBy; }
  events.sort((a, b) => (a.t < b.t ? 1 : -1));
  return { sessionId, start: main.start, files: main.files, models: Object.keys(byModel), totals, byModel, agents, skills: [...skills], leadSkills: main.skills, leadModels: Object.keys(main.byModel), leadEffort: main.effort, boot: main.boot, todos: main.todos, requests,
    context: main.context, lastPrompt: main.lastPrompt, done: main.done, cleared: main.cleared, cost: usd, priced, leadCost: main.cost, origin: main.origin, events: capPerAgent(events) };
}

// Plafond par agent (pas global) : un agent ancien garde son historique même quand d'autres sont bavards. events triés récent → ancien.
function capPerAgent(events, n = 100) {
  const seen = {};
  return events.filter((e) => { const k = e.aid || 'lead'; return (seen[k] = (seen[k] || 0) + 1) <= n; });
}

// Conversations parallèles du même projet réunies : chacune devient un agent « lead » suivi de ses sous-agents (arbre, depth),
// leurs compteurs s'additionnent ; prompt, plan et contexte viennent de la plus récemment active. list : sessions avec mtime.
// Après /clear, l'ancienne conversation reste « active » 10 min : on la retire si sa dernière écriture coïncide (±2 s) avec un /clear.
const dropCleared = (list) => list.filter((x) => !list.some((y) => y !== x && y.cleared && Math.abs(Date.parse(y.cleared) - x.mtime) < 2000));

function mergeSessions(list) {
  if (!list.length) return null;
  const cl = list.filter((s) => !s.kind), cur = (cl.length ? cl : list).reduce((a, b) => (b.mtime > a.mtime ? b : a)); // prompt, plan, contexte : de Claude d'abord
  const many = list.length > 1, totals = zero(), byModel = {}, skills = new Set(), agents = [], events = [];
  let requests = 0, usd = 0, priced = true;
  const seq = {}; // rang par type : « lead 1 » reste lead 1, Codex compté à part (« codex » ou « codex 1 »…)
  // Sous-agent Codex : rollout à part dont session_meta nomme le fil parent ; rangé sous lui, pas en conversation.
  const isChild = (s) => s.parent && list.some((x) => x.sessionId === s.parent);
  const roots = list.filter((s) => !isChild(s));
  const sum = (s) => { add(totals, s.totals); for (const [k, v] of Object.entries(s.byModel)) add(byModel[k] = byModel[k] || zero(), v);
    s.skills.forEach((k) => skills.add(k)); requests += s.requests; usd += s.cost; priced = priced && s.priced; };
  const children = (sid, pid, depth) => list.filter((c) => c.parent === sid && c !== list.find((x) => x.sessionId === sid)).forEach((c) => {
    const id = `cx:${c.sessionId}`, name = c.nickname || 'sous-agent codex';
    agents.push({ id, parent: pid, depth, description: name, done: c.done, cost: c.cost, totals: c.totals, skills: c.leadSkills, models: c.leadModels, effort: c.leadEffort, kind: c.kind, limits: c.limits,
      files: c.files || [], mtime: c.mtime, origin: c.origin, context: c.context, lastPrompt: c.lastPrompt });
    events.push(...c.events.map((e) => ({ ...e, aid: id, agent: name })));
    sum(c); if (depth < 8) children(c.sessionId, id, depth + 1); // borne : parent_thread_id cyclique
  });
  [...roots].sort((a, b) => (a.start < b.start ? -1 : 1)).forEach((s) => { // numérotées par ordre de démarrage
    const base = s.kind || 'lead', n = (seq[base] = (seq[base] || 0) + 1);
    const lid = many ? `lead:${s.sessionId}` : 'lead', name = roots.filter((x) => (x.kind || 'lead') === base).length > 1 ? `${base} ${n}` : base;
    const own = { ...s.totals };
    for (const a of s.agents) for (const k in own) own[k] -= a.totals[k];
    agents.push({ id: lid, sid: s.sessionId, lead: true, depth: 0, description: name, done: s.done, cost: s.leadCost, totals: own, skills: s.leadSkills, models: s.leadModels, effort: s.leadEffort, kind: s.kind, limits: s.limits,
      files: s.files || [], mtime: s.mtime, origin: s.origin, context: s.context, lastPrompt: s.lastPrompt });
    const seen = new Set();
    const walk = (p, depth) => s.agents.filter((a) => a.parent === p && !seen.has(a.id)).forEach((a) => {
      seen.add(a.id); agents.push({ ...a, parent: p === 'lead' ? lid : p, depth }); walk(a.id, depth + 1);
    });
    walk('lead', 1);
    s.agents.filter((a) => !seen.has(a.id)).forEach((a) => agents.push({ ...a, parent: lid, depth: 1 })); // cycle (transcript corrompu) : rattaché au lead
    events.push(...s.events.map((e) => (e.aid ? e : { ...e, aid: lid, agent: name })));
    sum(s);
    children(s.sessionId, lid, 1);
  });
  events.sort((a, b) => (a.t < b.t ? 1 : -1));
  return { sessionId: cur.sessionId, sessions: roots.length, models: Object.keys(byModel), totals, byModel, agents, skills: [...skills], leadSkills: cur.leadSkills, boot: cur.boot,
    todos: cur.todos, requests, context: cur.context, lastPrompt: cur.lastPrompt, done: cur.done, mtime: cur.mtime, cost: usd, priced, origin: cur.origin, events: capPerAgent(events) };
}

// ~/.claude/projects/<cwd avec tout caractère non alphanumérique remplacé par ->
const projectDir = (projectsDir, cwd) => path.join(projectsDir, cwd.replace(/[^a-zA-Z0-9]/g, '-'));

// Transcripts du projet, le plus récent d'abord : lui toujours, les autres s'ils ont bougé depuis moins de `within` ms.
function findSessions(projectsDir, cwd, within = 0) {
  const dir = projectDir(projectsDir, cwd);
  let l;
  try {
    l = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))
      .map((n) => ({ f: path.join(dir, n), t: fs.statSync(path.join(dir, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
  } catch { return []; }
  return l.filter((x, i) => !i || Date.now() - x.t < within).map((x) => x.f);
}
const findLatestSession = (projectsDir, cwd) => findSessions(projectsDir, cwd)[0] || null;

// Fenêtre sans dossier : cwd de la conversation la plus récente (tous projets) si elle a bougé depuis moins de `within` ms.
// Le dossier du transcript dépend du cwd de départ : c'est le premier "cwd" du fichier qui compte.
function latestCwd(projectsDir, within) {
  let best = null;
  try {
    for (const d of fs.readdirSync(projectsDir)) {
      let names; try { names = fs.readdirSync(path.join(projectsDir, d)); } catch { continue; }
      for (const n of names) if (n.endsWith('.jsonl')) {
        const f = path.join(projectsDir, d, n);
        try { const t = fs.statSync(f).mtimeMs; if (!best || t > best.t) best = { f, t }; } catch { /* disparu */ }
      }
    }
  } catch { return null; }
  if (!best || Date.now() - best.t >= within) return null;
  const buf = Buffer.alloc(65536), fd = fs.openSync(best.f, 'r');
  try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
  const m = buf.toString('utf8').match(/"cwd":("(?:[^"\\]|\\.)*")/);
  return m ? JSON.parse(m[1]) : null;
}

// Skills installées : { name, source, file, description, hidden } (projet, utilisateur, plugin:<nom>). Plugins : dernière version en cache.
function listSkills(home, cwd) {
  const out = new Map();
  // inside : skills d'un dépôt (non fiable) : un SKILL.md en lien vers ~/.ssh/id_rsa serait injecté par le routeur.
  const ok = (d, n, inside) => { try {
    const f = fs.realpathSync(path.join(d, n, 'SKILL.md')), s = fs.statSync(f);
    return /^[^\x00-\x1f\x7f]{1,128}$/.test(n) && s.isFile() && s.size < 1e6 && (!inside || f.startsWith(fs.realpathSync(d) + path.sep));
  } catch { return false; } };
  const dirs = (d, inside) => { try { return fs.readdirSync(d).filter((n) => ok(d, n, inside)); } catch { return []; } };
  const ls = (d) => { try { return fs.readdirSync(d).sort(); } catch { return []; } };
  const cache = path.join(home, '.claude', 'plugins', 'cache');
  let on = {}; // enabledPlugins de ~/.claude/settings.json : un plugin désactivé ne fournit pas ses skills
  try { on = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).enabledPlugins || {}; } catch { /* pas de réglages */ }
  for (const mk of ls(cache)) for (const pl of ls(path.join(cache, mk))) {
    if (on[`${pl}@${mk}`] === false) continue;
    const v = ls(path.join(cache, mk, pl)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop(); // 1.10.0 > 1.9.0
    if (v) for (const n of dirs(path.join(cache, mk, pl, v, 'skills'))) out.set(`${pl}:${n}`, { name: `${pl}:${n}`, source: `plugin ${pl}`, file: path.join(cache, mk, pl, v, 'skills', n, 'SKILL.md') });
  }
  for (const n of dirs(path.join(home, '.claude', 'skills'))) out.set(n, { name: n, source: 'utilisateur', file: path.join(home, '.claude', 'skills', n, 'SKILL.md') });
  if (cwd) for (const n of dirs(path.join(cwd, '.claude', 'skills'), true)) out.set(n, { name: n, source: 'projet', file: path.join(cwd, '.claude', 'skills', n, 'SKILL.md') });
  return [...out.values()].map((k) => { const m = skillfile.read(k.file); return { ...k, description: m.description, hidden: m.hidden }; });
}

module.exports = { capPerAgent, dropCleared, parseSession, mergeSessions, findSessions, findLatestSession, latestCwd, projectDir, listSkills };

if (require.main === module) {
  const f = process.argv[2];
  const s = parseSession(f);
  console.log(JSON.stringify({ ...s, todos: s.todos.length + ' todos', agents: s.agents.length + ' agents' }, null, 1));
}
