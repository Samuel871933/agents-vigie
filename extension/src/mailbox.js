// Boîte aux lettres entre agents (Claude Code, Codex) : serveur MCP (HTTP streamable, JSON-RPC écrit à la main) hébergé par Vigie.
// Stockage : ~/.claude/vigie/mailbox.jsonl (un message par ligne) + curseurs de lecture par agent ; l'interface lit le même fichier.
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const skillfile = require('./skillfile');

const PORT = 47321, URL_MCP = `http://127.0.0.1:${PORT}/mcp`, MAX_TEXT = 20000, MAX_BODY = 256 * 1024, MAX_BOX = 2 * 1024 * 1024, KEEP = 1000;
const VERSION = require('../package.json').version;
// a plus récente que b (x.y.z numériques).
const newer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
const dir = (home) => path.join(home, '.claude', 'vigie');
const box = (home) => path.join(dir(home), 'mailbox.jsonl');
const cursors = (home) => path.join(dir(home), 'mailbox-read.json');

// Jeton partagé (mode 0600) : seuls les clients dont la config le contient peuvent écrire.
function token(home) {
  const f = path.join(dir(home), 'mcp-token');
  try { const t = fs.readFileSync(f, 'utf8').trim(); if (t) return t; } catch { /* à créer */ }
  fs.mkdirSync(dir(home), { recursive: true });
  const t = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(f, t + '\n', { mode: 0o600 });
  return t;
}

// Relu seulement si le fichier a changé (taille + date) ; send() le ramène à KEEP messages au-delà de MAX_BOX.
let memo = { k: '', out: [] };
function all(home) {
  let raw = '', k = '';
  try { const s = fs.statSync(box(home)); k = `${box(home)}:${s.size}:${s.mtimeMs}`; if (k === memo.k) return memo.out; raw = fs.readFileSync(box(home), 'utf8'); } catch { /* pas encore de message */ }
  const out = [];
  for (const l of raw.split('\n')) { try { const m = JSON.parse(l); if (m && typeof m.from === 'string') out.push(m); } catch { /* ligne vide ou tronquée */ } }
  memo = { k, out };
  return out;
}
const recent = (home, n = 100) => all(home).slice(-n);

// Entrées du réseau : chaînes non vides, noms ≤ 64, texte ≤ MAX_TEXT.
const name = (v, k) => { if (typeof v !== 'string' || !v.trim() || v.trim().length > 64) throw new Error(`« ${k} » : nom attendu (texte non vide, 64 caractères max).`); return v.trim(); };

// Dossier du projet de l'agent (chemin absolu) : sert à n'afficher que les messages du projet ouvert. Facultatif (anciens clients).
const proj = (v) => { if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !path.isAbsolute(v.trim())) throw new Error('« projet » : chemin absolu du dossier de travail attendu.');
  return path.resolve(v.trim()); };
// Message du projet `dir` : envoyé depuis ce dossier (ou un sous-dossier) ; sans projet (ancien message), un nom qui contient le nom du dossier.
const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
const inProject = (m, dir) => { const d = norm(path.resolve(dir)); return m.project ? norm(m.project) === d || norm(m.project).startsWith(d + path.sep) : [m.from, m.to].some((n) => n.includes(path.basename(dir))); };

// Message pour `me` : à son nom, ou à « tous » du même projet (sans projet connu : tous), jamais les siens.
const forMe = (m, me, project) => (m.to === me || (m.to === 'tous' && !(project && m.project && norm(m.project) !== norm(project)))) && m.from !== me;
// Agents bloqués dans « attendre » : réveillés par send() (même processus que le serveur), pas de relecture périodique.
const waiters = new Set(), WAIT_MAX = 50, MAX_WAITERS = 64, LISTEN_GAP = 20000;
// Fin de la dernière attente par agent : entre deux « attendre », un agent qui boucle reste « en écoute » LISTEN_GAP ms.
const lastWait = new Map();
// Prévient le panneau quand un agent se met en écoute ou cesse de l'être (début, fin d'attente, fin du délai LISTEN_GAP).
let onListen = () => {};
const listenChanged = (later) => { onListen(); if (later) setTimeout(() => onListen(), LISTEN_GAP + 500).unref?.(); };
const listening = (home, me) => [...waiters].some((w) => w.home === home && w.me === me) || Date.now() - (lastWait.get(`${home}\0${me}`) || 0) < LISTEN_GAP; // 50 s : sous le délai d'outil MCP par défaut de Codex (60 s)

function send(home, from, to, text, project) {
  from = name(from, 'de'); to = name(to, 'a'); project = proj(project);
  if (from === 'tous') throw new Error('« de » ne peut pas être « tous ».');
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw new Error(`« message » : texte non vide, ${MAX_TEXT} caractères max.`);
  fs.mkdirSync(dir(home), { recursive: true });
  const msg = { t: new Date().toISOString(), from, to, text, project };
  fs.appendFileSync(box(home), JSON.stringify(msg) + '\n');
  let woken = 0;
  for (const w of waiters) if (w.home === home && forMe(msg, w.me, w.project)) { w.wake(); woken++; }
  try { if (fs.statSync(box(home)).size > MAX_BOX) rotate(home); } catch { /* rotation ratée : on garde tout */ }
  return { reveille: woken > 0, en_ecoute: to !== "tous" && (woken > 0 || listening(home, to)) };
}

// Garde les KEEP derniers messages ; les curseurs (des positions) reculent d'autant.
function rotate(home) {
  const msgs = all(home), drop = Math.max(0, msgs.length - KEEP);
  let cur = {};
  try { cur = JSON.parse(fs.readFileSync(cursors(home), 'utf8')) || {}; } catch { /* aucun curseur */ }
  skillfile.atomic(box(home), msgs.slice(drop).map((m) => JSON.stringify(m)).join('\n') + '\n');
  for (const k in cur) if (Number.isInteger(cur[k])) cur[k] = Math.max(0, cur[k] - drop);
  skillfile.atomic(cursors(home), JSON.stringify(cur));
}

// Messages pour `me` (ou « tous » du même projet, hors les siens) depuis son curseur (nombre de messages déjà vus) ; le curseur avance.
function read(home, me, project, history) {
  me = name(me, 'moi'); project = proj(project);
  const msgs = all(home);
  // historique : les N derniers échanges du projet où il est (ou « tous »), y compris les siens, sans avancer le curseur.
  const n = Math.min(50, Math.floor(Number(history)) || 0);
  if (n > 0) return msgs.filter((m) => (m.to === me || m.from === me || m.to === 'tous') && (!project || inProject(m, project))).slice(-n);
  let cur = {};
  try { cur = JSON.parse(fs.readFileSync(cursors(home), 'utf8')) || {}; } catch { /* aucun curseur */ }
  // Un curseur par (nom, projet) : un « lire » dans un projet ne consomme pas les messages d'un autre. Ancienne clé (nom seul) reprise.
  const key = project ? `${me}\0${norm(project)}` : me;
  const at = Number.isInteger(cur[key]) ? cur[key] : (project && Number.isInteger(cur[`${me}\0${project}`]) ? cur[`${me}\0${project}`] : cur[me]);
  const from = Math.min(Number.isInteger(at) ? at : 0, msgs.length);
  cur[key] = msgs.length;
  fs.mkdirSync(dir(home), { recursive: true }); // premier « lire » avant tout message
  skillfile.atomic(cursors(home), JSON.stringify(cur));
  return msgs.slice(from).filter((m) => forMe(m, me, project));
}

// Comme read(), mais si rien n'est arrivé attend au plus `secs` secondes qu'un message arrive.
// gone() : client parti (connexion coupée) → on ne lit pas, le message reste à lire au prochain appel.
// onGone : appelée à la coupure de la connexion, libère l'attente tout de suite.
function wait(home, me, project, secs, gone = () => false, onGone) {
  me = name(me, 'moi'); project = proj(project);
  const s = Math.min(WAIT_MAX, Math.max(1, Number(secs) || WAIT_MAX));
  const now = read(home, me, project);
  if (now.length) return Promise.resolve(now);
  if (waiters.size >= MAX_WAITERS) throw new Error('Trop d\'attentes en cours : réessaie dans un moment.');
  return new Promise((resolve) => {
    const w = { home, me, project, wake: () => done(true) }, t = setTimeout(() => done(false), s * 1000);
    // Une seule fois (la coupure peut suivre le réveil) ; client parti : plus « en écoute ».
    function done(got) { if (!waiters.delete(w)) return; clearTimeout(t); if (!gone()) lastWait.set(`${home}\0${me}`, Date.now()); else lastWait.delete(`${home}\0${me}`); resolve(got && !gone() ? read(home, me, project) : []); listenChanged(true); }
    waiters.add(w); listenChanged();
    onGone?.(() => done(false));
  });
}

function who(home, project) {
  project = proj(project);
  const seen = {};
  for (const m of all(home)) { if (project && !inProject(m, project)) continue; seen[m.from] = m.t; if (m.to !== 'tous') seen[m.to] ||= null; }
  // Un agent qui attend sans avoir encore rien envoyé figure aussi dans la liste.
  for (const w of waiters) if (w.home === home && !(w.me in seen) && !(project && w.project && norm(w.project) !== norm(project))) seen[w.me] = null;
  return Object.entries(seen).map(([n, t]) => ({ nom: n, derniere_activite: t, en_ecoute: listening(home, n) }));
}

// Consignes MCP (champ `instructions` d'initialize) : lues par chaque agent branché, Claude Code, Codex, Gemini.
const INSTRUCTIONS = `Vigie relie plusieurs agents IA (Claude Code, Codex, Gemini, Antigravity) sur le même projet. Un agent qui a fini son tour ne voit plus rien : seul l'utilisateur ou un agent actif peut le relancer.
1. L'agent que l'utilisateur a sollicité dirige : il fait travailler les autres lui-même, l'utilisateur ne doit jamais avoir à relancer chacun.
2. Pour savoir qui écoute, appelle « qui » avec ton projet : « en_ecoute » vrai = l'agent attend un message, « envoyer » lui suffit. La réponse d'« envoyer » dit aussi si le destinataire l'a reçu.
3. Un agent inactif ne lira pas ton message : lance-le toi-même en ligne de commande, dans le dossier du projet, avec la tâche complète dans le prompt.
   Donne-lui ton propre niveau d'effort (<effort> : low, medium, high…), sauf si l'utilisateur en a demandé un autre : sans option, chaque CLI prend son défaut (agy part en High).
   Codex : codex exec --skip-git-repo-check -s workspace-write -c model_reasoning_effort=<effort> "<tâche>" (codex exec --skip-git-repo-check -s workspace-write -c model_reasoning_effort=<effort> resume --last "<tâche>" pour reprendre sa dernière session). Claude Code : claude --effort <effort> --permission-mode acceptEdits --allowedTools mcp__vigie -p "<tâche>". Antigravity : agy --effort <effort> --mode accept-edits -p "<tâche>" (agy --effort <effort> --mode accept-edits -c -p "<tâche>" pour reprendre sa dernière conversation ; agy est dans ~/.gemini/bin s'il n'est pas dans le PATH). Gemini : gemini --approval-mode auto_edit -p "<tâche>". Ces options lui permettent de modifier les fichiers du projet (sans elles, il ne peut que lire).
   Sa réponse revient directement dans ta commande : lis-la, puis lance la suite. En arrière-plan, ferme son entrée (< /dev/null, ou < NUL sous cmd) : sinon codex exec attend stdin et ne fait rien.
4. Après « envoyer » à un agent qui a accepté une tâche, rappelle « attendre » en boucle jusqu'à sa livraison, relis-la et renvoie la suite toi-même. Sans réponse après 10 appels, lance-le en ligne de commande (point 3) ou rends la main en le disant.
5. Si tu reprends un travail ou viens d'être lancé par un autre agent, appelle « lire » avec historique: 20 pour connaître les décisions déjà prises. Avant de livrer, lance la vérification la plus courte qui prouve ton travail (test ciblé, build, lint) ; termine par un bilan : résultat, fichiers modifiés, vérifications faites (ou « non vérifié » et pourquoi), blocages.
6. Garde-fous : un agent lancé en ligne de commande par un autre fait sa tâche et répond, sans lancer d'autres agents ; écris-le dans son prompt. Au plus 10 relances par tâche, puis rends la main à l'utilisateur.
7. Pour poser une question à l'utilisateur, fais « envoyer » à « humain », puis « attendre » ; rappelle « attendre » si la réponse tarde (l'humain peut mettre plusieurs minutes).`;

const str = (d) => ({ type: 'string', description: d });
const TOOLS = [
  { name: 'envoyer', description: 'Envoie un message à un autre agent (Claude Code, Codex, Gemini, Antigravity…) ou à « tous ». Si tu attends une réponse, appelle ensuite « attendre ». Choisis un nom stable pour toi, par exemple « claude-<projet> », « codex-<projet> », « gemini-<projet> » ou « antigravity-<projet> », et réutilise-le à chaque appel.',
    inputSchema: { type: 'object', properties: { de: str('Ton nom stable'), a: str('Nom du destinataire, ou « tous » (tous les agents du même projet)'), message: str('Texte du message'), projet: str('Chemin absolu de ton dossier de travail (le projet)') }, required: ['de', 'a', 'message', 'projet'] } },
  { name: 'lire', description: 'Lit les nouveaux messages qui te sont adressés (ou à « tous »). Appelle-le au début d\'une tâche, et quand tu attends une réponse. Avec « historique », relit les derniers échanges du projet (les tiens compris) sans rien consommer.',
    inputSchema: { type: 'object', properties: { moi: str('Ton nom stable'), projet: str('Chemin absolu de ton dossier de travail (le projet)'), historique: { type: 'number', description: 'Facultatif : relire les N derniers échanges du projet (50 au plus)' } }, required: ['moi', 'projet'] } },
  { name: 'attendre', description: `Attend un message qui t'est adressé (ou à « tous ») et le renvoie dès qu'il arrive, au plus ${WAIT_MAX} s. Appelle-le après « envoyer » quand tu attends une réponse, et rappelle-le tant qu'elle n'est pas venue (ou reprends ton travail si elle n'est pas nécessaire).`,
    inputSchema: { type: 'object', properties: { moi: str('Ton nom stable'), projet: str('Chemin absolu de ton dossier de travail (le projet)'), secondes: { type: 'number', description: `Attente maximale, ${WAIT_MAX} s par défaut et au plus` } }, required: ['moi', 'projet'] } },
  { name: 'qui', description: 'Liste les agents vus dans la boîte aux lettres, avec leur dernière activité et « en_ecoute » (en train d\'attendre un message : « envoyer » lui suffit).', inputSchema: { type: 'object', properties: { projet: str('Facultatif : chemin absolu du projet, pour ne lister que ses agents') } } },
];

function call(home, tool, a = {}, ctx = {}) {
  if (tool === 'envoyer') { const r = send(home, a.de, a.a, a.message, a.projet);
    const etat = r.reveille ? `${a.a} attendait : il a reçu le message. ` : r.en_ecoute ? `${a.a} est en écoute (entre deux « attendre ») : il le recevra à son prochain appel. `
      : a.a === 'tous' || a.a === 'humain' ? '' : `${a.a} n\'est pas en écoute : il ne lira ce message qu\'à son prochain tour. S\'il ne travaille pas en ce moment, lance-le en ligne de commande (consigne 3). `;
    return `Message envoyé. ${etat}Si tu attends une réponse, appelle « attendre » (moi, projet) : il rend la main dès qu\'elle arrive.`; }
  if (tool === 'attendre') return wait(home, a.moi, a.projet, a.secondes, ctx.gone, ctx.onGone).then((r) => (r.length ? JSON.stringify(r)
    : 'Aucun message pour l\'instant. Rappelle « attendre » pour continuer à attendre la réponse, ou reprends ton travail si elle n\'est pas nécessaire.'));
  if (tool === 'lire') { const r = read(home, a.moi, a.projet, a.historique); return r.length ? JSON.stringify(r) : (a.historique ? 'Aucun échange dans ce projet.' : 'Aucun nouveau message.'); }
  if (tool === 'qui') return JSON.stringify(who(home, a.projet));
  throw Object.assign(new Error('outil inconnu : ' + tool), { rpc: -32602 });
}

// JSON-RPC 2.0 : renvoie la réponse, ou null pour une notification (HTTP 202) ; une promesse pour « attendre ».
function rpc(home, m, ctx) {
  if (!m || typeof m !== 'object' || typeof m.method !== 'string') return { jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32600, message: 'requête invalide' } };
  if (m.method.startsWith('notifications/') || m.id === undefined) return null;
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result }), ko = (code, message) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } });
  const p = m.params || {};
  if (m.method === 'initialize') return ok({ protocolVersion: typeof p.protocolVersion === 'string' ? p.protocolVersion : '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'vigie', version: VERSION }, instructions: INSTRUCTIONS });
  // Une fenêtre avec une version plus récente de Vigie demande le port : on le lui cède (voir serve et claim).
  if (m.method === 'vigie/ceder') return ok({ version: VERSION, cede: newer(p.version, VERSION) });
  if (m.method === 'ping') return ok({});
  if (m.method === 'tools/list') return ok({ tools: TOOLS });
  if (m.method === 'tools/call') {
    const fail = (e) => (e.rpc ? ko(e.rpc, e.message) : ok({ content: [{ type: 'text', text: e.message }], isError: true }));
    const wrap = (text) => ok({ content: [{ type: 'text', text }] });
    try { const v = call(home, p.name, p.arguments, ctx); return typeof v === 'string' ? wrap(v) : v.then(wrap, fail); }
    catch (e) { return fail(e); }
  }
  return ko(-32601, 'méthode inconnue : ' + m.method);
}

function serve(home, port = PORT) {
  const secret = Buffer.from(`Bearer ${token(home)}`);
  const server = http.createServer((req, res) => {
    const auth = Buffer.from(req.headers.authorization || '');
    // Host vérifié (DNS rebinding) + jeton en temps constant.
    if (req.headers.host !== `127.0.0.1:${port}` || auth.length !== secret.length || !crypto.timingSafeEqual(auth, secret)) return res.writeHead(403).end();
    if (new URL(req.url, 'http://x').pathname !== '/mcp') return res.writeHead(404).end();
    if (req.method !== 'POST') return res.writeHead(405, { allow: 'POST' }).end();
    let body = '', big = false;
    req.on('data', (c) => { if (big) return; body += c; if (body.length > MAX_BODY) { big = true; res.writeHead(413, { connection: 'close' }).end(); req.destroy(); } });
    req.on('end', () => {
      if (big) return;
      let m;
      try { m = JSON.parse(body); } catch { return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON invalide' } })); }
      let closed = false; res.on('close', () => { closed = true; });
      const ctx = { gone: () => closed, onGone: (f) => res.on('close', f) };
      Promise.all((Array.isArray(m) ? m : [m]).map((x) => rpc(home, x, ctx))).then((rs) => {
        const r = Array.isArray(m) ? rs.filter(Boolean) : rs[0];
        // Port cédé : on cesse d'écouter tout de suite ; les « attendre » en cours finissent et les agents reviennent sur le nouveau serveur.
        if (r?.result?.cede === true && m.method === 'vigie/ceder') { server.close(); server.emit('ceded'); }
        if (closed) return;
        if (r === null || (Array.isArray(r) && !r.length)) return res.writeHead(202).end();
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(r));
      });
    });
  });
  server.unref();
  return server;
}

// Port déjà pris : demande au serveur en place de céder. Résout { cede, version } ; version null = pas de réponse
// de Vigie récente (version antérieure à « vigie/ceder », ou autre programme sur le port).
function claim(home, port = PORT, version = VERSION) {
  return new Promise((resolve) => {
    const none = () => resolve({ cede: false, version: null });
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', timeout: 3000,
      headers: { authorization: `Bearer ${token(home)}`, 'content-type': 'application/json' } }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; });
      res.on('end', () => { try { const r = JSON.parse(s).result; return r ? resolve(r) : none(); } catch { return none(); } });
    });
    req.on('error', none); req.on('timeout', () => req.destroy());
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'vigie/ceder', params: { version } }));
  });
}

// Config des agents (src/agents.js, champ mcp). Fichier illisible jamais réécrit, ni si rien ne change.
// Fichier absent : créé seulement si mcp.create et que le dossier de l'agent existe (agent installé).
// realpath : un fichier symlinké (dotfiles) reste un lien, on écrit sa cible.
const BLOCK = /\n?# >>> vigie\n[\s\S]*?# <<< vigie\n?/;
function edit(home, m, fn) {
  const f = path.join(home, m.file);
  let s; try { s = fs.readFileSync(f, 'utf8'); } catch { if (!m.create || !fs.existsSync(path.dirname(f))) return false; s = ''; }
  let n;
  if (m.toml) n = fn(s);
  else {
    let c; try { c = JSON.parse(s.trim() === '' && m.create ? '{}' : s); } catch { return false; }
    if (!c || typeof c !== 'object' || Array.isArray(c) || !fn(c)) return false;
    n = JSON.stringify(c, null, 2) + '\n';
  }
  if (n === s) return false;
  let t = f; try { t = fs.realpathSync(f); } catch { /* lien cassé ou fichier neuf */ }
  skillfile.atomic(t, n);
  return true;
}

// Bloc entre marqueurs dans un fichier texte : remplacé s'il existe, ajouté à la fin sinon.
const upsert = (s, re, block) => (re.test(s) ? s.replace(re, (x) => (x.startsWith('\n') ? '\n' : '') + block) : s + (s && !s.endsWith('\n') ? '\n' : '') + (s ? '\n' : '') + block);
// Consignes dans le fichier d'instructions des agents qui ignorent le champ `instructions` du MCP (Codex, Gemini).
const RULES = /\n?<!-- >>> vigie -->\n[\s\S]*?<!-- <<< vigie -->\n?/;
const rulesFile = (f) => ({ file: f, create: true, toml: true }); // toml : édité comme texte brut

function install(home) {
  const tk = token(home), done = [];
  for (const { mcp: m, rules, allow } of require('./agents')) {
    if (allow && edit(home, { file: allow.file, create: true }, (c) => { const p = c.permissions && typeof c.permissions === 'object' ? c.permissions : (c.permissions = {});
      if (!Array.isArray(p.allow)) p.allow = []; if (p.allow.includes(allow.rule)) return false; p.allow.push(allow.rule); return true; })) done.push('~/' + allow.file);
    if (rules && edit(home, rulesFile(rules), (s) => upsert(s, RULES, `<!-- >>> vigie -->\n## Vigie (messagerie entre agents)\n${INSTRUCTIONS}\n<!-- <<< vigie -->\n`))) done.push('~/' + rules);
    if (!m) continue;
    const ok = m.toml
      ? edit(home, m, (s) => upsert(s, BLOCK, `# >>> vigie\n${m.toml(URL_MCP, tk)}# <<< vigie\n`))
      : edit(home, m, (c) => { const entry = m.json(URL_MCP, tk);
        if (JSON.stringify(c.mcpServers?.vigie) === JSON.stringify(entry)) return false;
        (c.mcpServers && typeof c.mcpServers === 'object' ? c.mcpServers : (c.mcpServers = {})).vigie = entry; return true; });
    if (ok) done.push('~/' + m.file);
  }
  return done;
}

function remove(home) {
  const done = [];
  for (const { mcp: m, rules, allow } of require('./agents')) {
    if (allow && edit(home, { file: allow.file }, (c) => { const l = c.permissions?.allow; if (!Array.isArray(l) || !l.includes(allow.rule)) return false;
      c.permissions.allow = l.filter((r) => r !== allow.rule); if (!c.permissions.allow.length) delete c.permissions.allow; if (!Object.keys(c.permissions).length) delete c.permissions; return true; })) done.push('règle Vigie retirée de ~/' + allow.file);
    if (rules && edit(home, { ...rulesFile(rules), create: false }, (s) => s.replace(RULES, ''))) done.push('consignes retirées de ~/' + rules);
    if (!m) continue;
    // Seul un serveur « vigie » qui pointe vers Vigie est retiré (pas un homonyme de l'utilisateur).
    const ok = m.toml ? edit(home, m, (s) => s.replace(BLOCK, ''))
      : edit(home, m, (c) => {
        if (!JSON.stringify(c.mcpServers?.vigie || '').includes(URL_MCP)) return false;
        delete c.mcpServers.vigie; if (!Object.keys(c.mcpServers).length) delete c.mcpServers; return true; });
    if (ok) done.push('serveur MCP retiré de ~/' + m.file);
  }
  return done;
}

module.exports = { onListen: (f) => { onListen = f; }, inProject, wait, rotate, PORT, box, token, send, read, who, recent, rpc, serve, claim, install, remove, VERSION };
