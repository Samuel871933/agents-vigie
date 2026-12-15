const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const AGENTS = require('./agents');
const { mergeSessions, dropCleared, projectDir, listSkills, latestCwd } = require('./transcript');
const { loadRouting, readRouting, route, configFile } = require('./router');
const skillfile = require('./skillfile');
const mailbox = require('./mailbox');
const taches = require('./taches');
const { fetchUsage } = require('./usage');

const projectsDir = path.join(os.homedir(), '.claude', 'projects');
const fmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));
// Tokens « neufs » : entrée + écriture en cache + sortie. Le cache relu (≈ 10 % du prix) est affiché à part.
const sum = (t) => t.input + t.output + t.cacheWrite;
// shortcut: fenêtre de contexte supposée à 200k, à lire depuis le modèle si une variante 1M est utilisée.
// shortcut: fenêtre devinée (au-delà de 200 k, seule la fenêtre de 1 M est possible) ; à lire dans le journal s'il l'écrit un jour.
const CTX = 200000, win = (c) => (c > CTX ? 1e6 : CTX);
const LIVE = 600000; // actif = tour non terminé et fichier modifié il y a moins de 10 min (un outil long n'écrit rien)
const busy = (x) => !!x && !x.done && Date.now() - x.mtime < LIVE;

// Détecte les leads qui passent de « pas fini » à done, une seule fois par session et par tour (pas au 1er chargement).
function turnNotifier() {
  let prev = null;
  const seen = new Set();
  return (agents, focused) => {
    const leads = (agents || []).filter((a) => a.lead && a.sid);
    const out = [];
    if (prev) {
      for (const a of leads) {
        const key = `${a.sid}|${a.requests ?? `${a.totals?.input || 0}:${a.totals?.output || 0}:${a.totals?.cacheWrite || 0}:${a.lastPrompt || ''}`}`;
        if (prev.get(a.sid) === false && a.done && !seen.has(key)) {
          seen.add(key);
          if (!focused) out.push(a.description || a.id || a.sid);
        }
      }
    }
    prev = new Map(leads.map((a) => [a.sid, !!a.done]));
    return out;
  };
}

// Détecte les nouveaux messages adressés à « humain » (pas ceux déjà présents au 1er chargement).
function humanNotifier() {
  let seen = null;
  const key = (m) => `${m.t}|${m.from}|${m.to}|${m.text}`;
  return (messages) => {
    const ms = messages || [];
    if (!seen) { seen = new Set(ms.map(key)); return []; }
    const out = [];
    for (const m of ms) {
      const k = key(m);
      if (seen.has(k)) continue;
      seen.add(k);
      if (m.to === 'humain' && m.from !== 'humain') out.push(m);
    }
    return out;
  };
}

// Trois vues webview : Skills (barre latérale), En direct (barre secondaire), Chronologie (panneau).
const VIEWS = { 'vigie.skills': 'skills', 'vigie.liveSide': 'live', 'vigie.timeline': 'timeline' };

function activate(ctx) {
  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  bar.command = 'vigie.open';
  const cwd = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  // Lecture seule (session affichée, skills, routage) : sans dossier ouvert, la dernière conversation active. Les écritures gardent cwd().
  // Calculé une fois par rafraîchissement (parcourt tous les transcripts), relu ensuite.
  let lastLive;
  const liveCwd = () => cwd() || lastLive;
  const views = new Set();
  const DEFAULT_CATS = { dev: 'développement', tests: 'tests', docs: 'documentation', qualite: 'qualité', front: 'front' };
  let session = null, skills = [], routing = null, hooked = false, mailUp = false, mailServer = null, mailWatcher = null, limits = null, terminal = null, watcher, waitDir, timer;
  // Écriture de l'humain (tâche, message) : par le serveur s'il est dans une autre fenêtre, seul processus qui écrit
  // taches.json et qui réveille les agents en « attendre ».
  // Port tenu par une Vigie trop ancienne ou un autre programme : écriture directe, comme avant la 0.1.28.
  const direct = (name, args) => Promise.resolve().then(() => mailbox.call(home, name, args));
  const tool = (name, args) => (mailServer?.listening ? direct(name, args)
    : mailbox.remote(home, name, args).catch((e) => { if (e.unreachable) return direct(name, args); throw e; }));
  const cliTerms = {}, dirWatchers = {}; // terminaux codex/agy, dossiers de sessions Codex/Antigravity surveillés

  // CLI (codex, agy) : PATH de VS Code + dossiers d'installation courants (VS Code lancé depuis le menu n'a pas le PATH du shell).
  const hasCli = (cmd) => { const h = os.homedir(); let nvm = [];
    try { nvm = fs.readdirSync(path.join(h, '.nvm', 'versions', 'node')).map((v) => path.join(h, '.nvm', 'versions', 'node', v, 'bin')); } catch { /* pas de nvm */ }
    return [...(process.env.PATH || '').split(path.delimiter), ...['.local/bin', '.npm-global/bin', '.bun/bin', '.volta/bin'].map((d) => path.join(h, d)), '/usr/local/bin', '/opt/homebrew/bin', ...nvm]
      .some((d) => d && [cmd, `${cmd}.cmd`, `${cmd}.exe`].some((n) => fs.existsSync(path.join(d, n)))); };
  // Boutons Chat <agent> (extension VS Code installée) et Terminal <agent> (CLI trouvé), d'après src/agents.js.
  const findAgents = () => AGENTS.filter((a) => a.cli || a.chat).map((a) => ({ kind: a.kind, label: a.label,
    chat: !!(a.chat && vscode.extensions.getExtension(a.chat.ext)), term: !!(a.cli && hasCli(a.cli)) }));
  let agents = findAgents();
  const data = (lc = liveCwd()) => ({ project: lc, session, skills, routing, hooked, limits, agents, taches: lc ? taches.forProject(os.homedir(), lc) : [], route: route(routing, session?.lastPrompt),
    routes: Object.fromEntries((session?.agents || []).map((a) => [a.id, route(routing, a.lastPrompt)])), now: Date.now(),
    mail: { port: mailbox.PORT, up: mailUp,
      // En écoute : connu seulement de la fenêtre qui tient la boîte aux lettres (attentes en mémoire).
      listening: mailUp && lc ? mailbox.who(os.homedir(), lc).filter((a) => a.en_ecoute).map((a) => a.nom) : [], messages: lc ? mailbox.recent(os.homedir(), 1000).filter((m) => mailbox.inProject(m, path.resolve(lc))).slice(-100) : [] } });
  const checkTurns = turnNotifier(), checkHuman = humanNotifier();
  function notifyHuman(m) {
    const txt = m.text.length > 120 ? m.text.slice(0, 119) + '…' : m.text;
    Promise.resolve(vscode.window.showInformationMessage(`Vigie · ${m.from} : ${txt}`, 'Répondre')).then(async (b) => {
      if (b !== 'Répondre') return;
      const r = await vscode.window.showInputBox({ prompt: `Répondre à ${m.from}`, placeHolder: m.text.slice(0, 100) });
      if (!r?.trim()) return;
      tool('envoyer', { de: 'humain', a: m.from, message: r.trim(), projet: m.project || liveCwd() })
        .then(() => post(), (e) => vscode.window.showErrorMessage('Vigie : ' + e.message));
    });
  }
  const post = () => {
    const d = data();
    for (const m of checkHuman(d.mail.messages)) notifyHuman(m);
    views.forEach((v) => v.webview.postMessage(d));
    if (clients.size) { const m = `data: ${JSON.stringify(d)}\n\n`; clients.forEach((c) => c.write(m)); }
  };
  // Écriture atomique (tmp + rename) : un plantage en cours d'écriture ne doit jamais tronquer settings.json.
  // realpath : un settings.json symlinké (dotfiles) reste un lien, on écrit sa cible.
  const writeJson = (f, o) => { guard(f); try { f = fs.realpathSync(f); } catch { /* pas encore créé */ } skillfile.atomic(f, JSON.stringify(o, null, 2) + '\n'); };
  // Fichier d'un projet (dépôt cloné, non fiable) : il doit rester dans le projet une fois les liens symboliques résolus.
  // ~/.claude est à l'utilisateur : ses liens (dotfiles) sont suivis.
  const guard = (f) => {
    if (f.startsWith(path.join(os.homedir(), '.claude') + path.sep)) return;
    let d = f; while (!fs.existsSync(d)) d = path.dirname(d);
    const r = fs.realpathSync(d), root = fs.realpathSync(cwd());
    if (r !== root && !r.startsWith(root + path.sep)) throw new Error(`Vigie : ${f} pointe hors du projet (lien symbolique), rien écrit.`);
  };
  // Empreinte du transcript principal + sous-agents : on ne réanalyse que si l'un d'eux a changé.
  const stamp = (f) => {
    const st = fs.statSync(f); let k = `${f}:${st.mtimeMs}:${st.size}`; // taille : un fichier gardé ouvert grossit sans que son mtime bouge (Windows)
    const d = path.join(f.replace(/\.jsonl$/, ''), 'subagents');
    try { for (const n of fs.readdirSync(d)) k += `|${n}:${fs.statSync(path.join(d, n)).mtimeMs}`; } catch { /* pas de sous-agents */ }
    return k;
  };
  let parsed = new Map(); // empreinte d'un fichier → session analysée : seul le transcript modifié est relu
  let lastStamp = '', disposed = false, apiLimits = null, turns = null, asking = false, lastAsk = 0;
  // sessionId → heure du masquage ; la conversation revient dès qu'elle écrit de nouveau. Gardé par projet pour survivre au rechargement.
  const hidden = new Map(Object.entries(ctx.workspaceState?.get('hidden') || {}));

  // fs.watch récursif (Linux : Node >= 20) pour couvrir les sous-agents. Le dossier n'existe qu'après
  // la première session Claude du projet : on réessaie à chaque rafraîchissement.
  function ensureWatch() {
    if (disposed || watcher) return;
    try {
      // Sans dossier ouvert : tout ~/.claude/projects, la conversation suivie peut changer de projet.
      watcher = fs.watch(cwd() ? projectDir(projectsDir, cwd()) : projectsDir, { recursive: true }, later); watcher.on('error', () => { watcher.close(); watcher = null; });
      waitDir?.close(); waitDir = null;
    } catch {
      // Pas encore de session : on guette la création du dossier du projet dans ~/.claude/projects (première session Claude).
      if (!waitDir) try { fs.mkdirSync(projectsDir, { recursive: true }); waitDir = fs.watch(projectsDir, later); waitDir.on('error', () => { waitDir.close(); waitDir = null; }); } catch { /* ~/.claude inaccessible */ }
    }
  }

  // Codex, Antigravity : dossiers globaux (pas par projet), surveillés s'ils existent ; réessayé à chaque refresh sinon.
  function ensureDirWatch(dir) {
    if (disposed || dirWatchers[dir]) return;
    try { const w = dirWatchers[dir] = fs.watch(dir, { recursive: true }, later); w.on('error', () => { w.close(); delete dirWatchers[dir]; }); } catch { /* pas installé */ }
  }

  // light : rafraîchissement déclenché par l'activité (watcher, minuterie) ; skills et routage relus au plus toutes les 30 s.
  // Les actions de l'utilisateur (enregistrer, installer, bouton ↻) appellent refresh() et relisent tout.
  let stale, needFull = false, expiries = []; // heure où chaque conversation listée dépasse 10 min sans écrire
  function refresh(light) {
    ensureWatch(); AGENTS.forEach((a) => [].concat(a.watch || []).forEach((w) => ensureDirWatch(path.join(os.homedir(), w))));
    try {
      // Conversations du projet actives depuis moins de 10 min (plusieurs Claude en parallèle) : réunies dans une seule vue.
      lastLive = cwd() ? undefined : latestCwd(projectsDir, LIVE) || undefined;
      const live = liveCwd();
      const files = live ? AGENTS.filter((a) => a.find).flatMap((a) => a.find(os.homedir(), live, LIVE).map((f) => [f, a.parse, a.mtime || ((x) => fs.statSync(x).mtimeMs)])) : [];
      const ks = files.map(([f]) => stamp(f)), k = ks.join('||');
      expiries = files.map(([f, , mt]) => mt(f) + LIVE);
      // Empreinte posée avant le parse : un transcript qui fait planter n'est réessayé qu'à sa prochaine écriture, l'ancienne session reste affichée.
      if (k !== lastStamp) { lastStamp = k; const next = new Map();
        const all = files.map(([f, parse, mt], i) => { const v = parsed.get(ks[i]) || { ...parse(f), mtime: mt(f) }; next.set(ks[i], v); return v; })
          // Ni prompt ni requête : onglet ouvert jamais utilisé, que Claude Code réécrit à sa fermeture (mtime récent) : pas un agent.
          .filter((x) => !x.empty && (x.requests || x.lastPrompt));
        parsed = next;
        session = mergeSessions(dropCleared(all).filter((x) => !(x.mtime <= (hidden.get(x.sessionId) ?? hidden.get(x.parent) ?? -1)))); }
    } catch (e) { console.error('Vigie', e); }
    if (!light) {
      try { skills = listSkills(os.homedir(), liveCwd()); routing = loadRouting(liveCwd()); } catch (e) { console.error('Vigie', e); }
    }
    try { const st = fs.readFileSync(userSettings, 'utf8'); const j = JSON.parse(st); hooked = Object.values(j.hooks || {}).some((l) => hasCmd(l, ROUTER)); } catch { hooked = false; }
    // Limites : relevé de l'API ou de la status line, le plus récent des deux.
    // API interrogée à chaque fin de tour (lead ou sous-agent), au lancement et sur rafraîchissement manuel : la conso ne bouge qu'à ces moments-là.
    let file = null;
    try { file = JSON.parse(fs.readFileSync(USAGE, 'utf8')); } catch { /* pas de status line */ }
    const pick = () => (apiLimits && !(file?.at > apiLimits.at) ? apiLimits : file);
    limits = pick();
    const sig = session ? `${session.done}|${session.agents.length}|${session.agents.filter((a) => a.done).length}` : '';
    // Long tour sans fin (agents qui travaillent 20 min) : on relève aussi au fil de l'activité, au plus toutes les 5 min.
    // Au plus un appel / 30 s : sans ça, un relevé périmé relançait l'appel à chaque écriture de transcript → refus 429 en boucle, panneau figé.
    if (!asking && Date.now() - lastAsk > 30000 && (!light || sig !== turns || Date.now() - (limits?.at || 0) > 300000)) {
      turns = sig; asking = true; lastAsk = Date.now();
      fetchUsage(os.homedir()).then((l) => { if (l && !disposed) { apiLimits = l; limits = pick(); post(); } }, () => { /* hors ligne : relevé précédent */ })
        .finally(() => { asking = false; });
    }
    const t = session ? sum(session.totals) : 0;
    const active = session ? session.agents.filter(busy).length : 0; // leads compris
    const usd = session ? ` · ≈ ${session.cost.toFixed(2)} $` : '';
    // Dernière skill chargée par un agent encore actif (événements triés du plus récent au plus ancien).
    const live = new Set((session?.agents || []).filter(busy).map((a) => a.description || a.id));
    const cur = session?.events.find((e) => e.tool === 'Skill' && live.has(e.agent));
    bar.text = session ? `◈ ${fmt(t)} tok${usd} · ctx ${Math.round((session.context / win(session.context)) * 100)}% · ${active} actif(s)${cur ? ` · ${cur.agent} ↔ ${cur.detail}` : ''}` : '◈ Vigie : aucune session';
    bar.show();
    // Pas de minuterie : un seul réveil, au moment précis où un agent cesse d'être « actif » ou une conversation sort de la liste.
    clearTimeout(stale);
    const ds = (session ? session.agents.filter(busy).map((x) => x.mtime + LIVE) : []).concat(expiries).map((t) => t - Date.now()).filter((d) => d > 0);
    if (ds.length && !disposed) { stale = setTimeout(refresh, Math.min(...ds) + 1000, true); stale.unref?.(); }
    for (const name of checkTurns(session?.agents, vscode.window.state?.focused !== false)) {
      Promise.resolve(vscode.window.showInformationMessage(`Vigie : ${name} a fini son tour`, 'Voir')).then((b) => b === 'Voir' && openLive());
    }
    post();
  }
  // Hook global (~/.claude/settings.json, toutes les sessions Claude Code) vers une copie du routeur dans ~/.claude/vigie/ :
  // ce chemin ne change pas d'une version de l'extension à l'autre.
  const home = os.homedir();
  const HOOK_DIR = path.join(home, '.claude', 'vigie');
  const ROUTER = path.join(HOOK_DIR, 'router.js');
  // Commande lancée par un shell : quotes simples sous POSIX ($ et ` non interprétés), doubles sous Windows (pas de " dans un chemin).
  const cmd = (p) => process.platform === 'win32' ? `node "${p}"` : `node '${p.replace(/'/g, "'\\''")}'`;
  // Compare les commandes elles-mêmes : le JSON double les antislashs Windows.
  const hasCmd = (list, p) => (list || []).some((g) => (g.hooks || []).some((h) => String(h.command || '').includes(p)));
  const userSettings = path.join(home, '.claude', 'settings.json');
  // Limites de l'abonnement : Claude Code ne les donne qu'à la status line (rate_limits), on l'enveloppe pour les garder.
  const STATUSLINE = path.join(HOOK_DIR, 'statusline.js');
  const USAGE = path.join(HOOK_DIR, 'usage.json');
  const localSettings = () => path.join(cwd(), '.claude', 'settings.local.json');
  // Recopie le routeur et ses dépendances quand leur contenu diffère (nouvelle version de l'extension).
  function syncRouter() {
    fs.mkdirSync(HOOK_DIR, { recursive: true });
    for (const n of ['router.js', 'transcript.js', 'skillfile.js', 'pricing.js', 'statusline.js']) {
      const src = path.join(__dirname, n), dst = path.join(HOOK_DIR, n);
      try { if (fs.readFileSync(dst, 'utf8') === fs.readFileSync(src, 'utf8')) continue; } catch { /* absent */ }
      fs.copyFileSync(src, dst);
    }
  }
  // Ancien hook par projet (pointait vers le dossier de l'extension) : retiré, sinon la skill serait injectée deux fois.
  const OLD_HOOK = /vigie[^"]*[\\/]src[\\/]router\.js/;
  function removeOldHook() {
    if (!cwd()) return;
    let st;
    try { st = JSON.parse(fs.readFileSync(localSettings(), 'utf8')); } catch { return; }
    if (!OLD_HOOK.test(JSON.stringify(st.hooks || {}))) return;
    for (const [ev, list] of Object.entries(st.hooks)) {
      st.hooks[ev] = list.filter((h) => !OLD_HOOK.test(JSON.stringify(h)));
      if (!st.hooks[ev].length) delete st.hooks[ev];
    }
    if (!Object.keys(st.hooks).length) delete st.hooks;
    writeJson(localSettings(), st);
  }
  function installRouter() {
    let st = {};
    try { st = JSON.parse(fs.readFileSync(userSettings, 'utf8')); } catch (e) {
      if (fs.existsSync(userSettings)) return vscode.window.showErrorMessage('Vigie : ~/.claude/settings.json illisible, rien modifié. ' + e.message);
    }
    syncRouter();
    // Prompt principal ; sous-agent : PreToolUse note son prompt (sans réécrire l'appel : ne bloque rien), SubagentStart injecte.
    for (const [ev, matcher] of [['UserPromptSubmit', undefined], ['PreToolUse', 'Task|Agent'], ['SubagentStart', undefined]]) {
      const list = ((st.hooks ||= {})[ev] ||= []);
      if (!hasCmd(list, ROUTER)) list.push({ ...(matcher && { matcher }), hooks: [{ type: 'command', command: cmd(ROUTER) }] });
    }
    writeJson(userSettings, st);
    removeOldHook();
    // Squelette global : les skills utilisateur en mode auto, à passer en « routee » avec des mots-clés.
    const g = configFile(home);
    if (!fs.existsSync(g)) {
      const sk = Object.fromEntries(skills.filter((k) => k.source === 'utilisateur').map((k) => [k.name, { cat: 'dev', prio: 2, mode: 'auto', keywords: [] }]));
      writeJson(g, { categories: DEFAULT_CATS, skills: sk });
    }
    vscode.window.showTextDocument(vscode.Uri.file(g));
    vscode.window.showInformationMessage('Vigie : routeur installé pour tous les projets (~/.claude/settings.json). Prend effet au prochain prompt Claude Code.');
    refresh();
  }

  // Remplace la status line par celle de Vigie, qui relance l'ancienne (gardée dans statusline-prev.json).
  function installLimits(quiet) {
    let st = {};
    try { st = JSON.parse(fs.readFileSync(userSettings, 'utf8')); } catch (e) {
      if (fs.existsSync(userSettings)) return vscode.window.showErrorMessage('Vigie : ~/.claude/settings.json illisible, rien modifié. ' + e.message);
    }
    syncRouter();
    if (!String(st.statusLine?.command || '').includes(STATUSLINE)) {
      writeJson(path.join(HOOK_DIR, 'statusline-prev.json'), st.statusLine || {});
      st.statusLine = { type: 'command', command: cmd(STATUSLINE) };
      writeJson(userSettings, st);
    }
    if (!quiet) vscode.window.showInformationMessage('Vigie : limites du plan suivies via la status line (l\'ancienne est conservée). Visibles après la prochaine réponse de Claude.');
    refresh();
  }

  // full : un fichier de config (skills, routage, settings) a changé → relecture complète ; sinon transcript seul.
  const later = (full) => { if (disposed) return; needFull = needFull || full === true; clearTimeout(timer); timer = setTimeout(() => { const f = needFull; needFull = false; refresh(!f); }, 500); };

  // Terminal Claude dans le panneau du bas, la chronologie à côté.
  function openTerminal() {
    if (!terminal || terminal.exitStatus) {
      terminal = vscode.window.createTerminal({ name: 'Claude', cwd: cwd() });
      terminal.sendText('claude');
    }
    terminal.show();
  }
  function openCli(cmd) {
    if (!cliTerms[cmd] || cliTerms[cmd].exitStatus) {
      cliTerms[cmd] = vscode.window.createTerminal({ name: cmd[0].toUpperCase() + cmd.slice(1), cwd: cwd() });
      cliTerms[cmd].sendText(cmd);
    }
    cliTerms[cmd].show();
  }

  const run = (c, ...a) => vscode.commands.executeCommand(c, ...a).then(undefined, () => {});
  const hasChat = () => !!vscode.extensions.getExtension('anthropic.claude-code');
  // Chat Claude Code officiel s'il est installé, sinon `claude` dans un terminal.
  const openChat = () => (hasChat() ? run('claude-vscode.focus') : openTerminal());

  // Pas d'API pour écrire dans le chat Claude Code : prompt dans le presse-papier, ou tapé (sans Entrée) dans le terminal claude.
  async function classify(names) {
    const prompt = `Range ces skills dans l'arbre de ~/.claude/vigie-routing.json : ${names.join(', ')}. ` +
      `Lis leur SKILL.md, puis donne à chacune un "cat" pris dans "categories" (ids à profondeur libre séparés par "/", ex. "web/seo/local"). ` +
      `Crée une sous-catégorie si aucune ne convient. Nouvelle entrée : { "cat": …, "prio": 2, "mode": "auto", "keywords": [] }. ` +
      `Ne modifie pas les autres skills, et garde une seule skill "routee" par catégorie (le routeur n'en injecte qu'une par catégorie).`;
    await vscode.env.clipboard.writeText(prompt);
    if (hasChat()) { await openChat(); vscode.window.showInformationMessage(`Vigie : prompt de classement copié (${names.length} skills). Colle-le dans le chat Claude.`); }
    else { openTerminal(); terminal.sendText(prompt, false); }
  }

  async function open() {
    await run('workbench.view.extension.vigie');
    // Chat Claude à l'emplacement choisi par l'utilisateur (onglet, panneau ou barre latérale), puis En direct.
    if (hasChat()) await openChat();
    else {
      openTerminal();
      // Commande interne de VS Code : met la chronologie à côté du terminal. Sans effet si elle disparaît.
      await run('vscode.moveViews', { viewIds: ['vigie.timeline'], destinationId: 'workbench.panel.terminal' });
    }
    // Chat ouvert en onglet : En direct va dans le groupe d'à côté, sinon il le recouvrirait (ou l'inverse).
    const t = vscode.window.tabGroups.activeTabGroup.activeTab;
    openLive(/claude/i.test(t?.input?.viewType || '') ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active);
  }

  // Dashboard dans le navigateur : serveur local (127.0.0.1 seulement), jeton dans l'URL, données poussées en direct (SSE).
  const clients = new Set();
  let server = null, webUrl = '';
  const token = crypto.randomBytes(16).toString('hex');
  const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  function openBrowser() {
    if (server) return webUrl && vscode.env.openExternal(vscode.Uri.parse(webUrl));
    server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      // Host vérifié : une page web ne peut pas viser ce port par un autre nom (DNS rebinding).
      if (req.headers.host !== `127.0.0.1:${server.address().port}` || !same(u.searchParams.get('t') || '', token)) return res.writeHead(403).end();
      const h = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
      if (u.pathname === '/') return res.writeHead(200, { ...h, 'content-type': 'text/html; charset=utf-8' }).end(html('live', crypto.randomBytes(16).toString('hex'), token));
      if (u.pathname === '/act' && req.method === 'POST') return act(req, res, h);
      if (u.pathname === '/export') return exportWeb(res, h);
      if (u.pathname !== '/events') return res.writeHead(404).end();
      res.writeHead(200, { ...h, 'content-type': 'text/event-stream' }).write(`data: ${JSON.stringify(data())}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
    });
    server.on('error', (e) => { vscode.window.showErrorMessage('Vigie : serveur local impossible. ' + e.message); server = null; });
    server.listen(0, '127.0.0.1', () => {
      webUrl = `http://127.0.0.1:${server.address().port}/?t=${token}`;
      vscode.env.openExternal(vscode.Uri.parse(webUrl));
    });
  }

  // Export depuis le navigateur : l'archive est téléchargée par le navigateur, pas de dialogue dans VS Code.
  function exportWeb(res, h) {
    const name = `claude-config-${new Date().toISOString().slice(0, 10)}.tar.gz`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-dl-')), f = path.join(dir, name);
    const done = () => fs.rmSync(dir, { recursive: true, force: true });
    try { require('./exportconfig').exportConfig(home, f, { version: ctx.extension.packageJSON.version, repository: ctx.extension.packageJSON.repository?.url }); }
    catch (e) { done(); return res.writeHead(500, { ...h, 'content-type': 'text/plain; charset=utf-8' }).end('Export impossible : ' + e.message); }
    res.writeHead(200, { ...h, 'content-type': 'application/gzip', 'content-disposition': `attachment; filename="${name}"` });
    fs.createReadStream(f).on('close', done).pipe(res);
  }

  // Actions du navigateur : éditeur de skills (lecture, création, modification, essai) et réponses à un agent. Les réponses reviennent dans la réponse HTTP.
  // JSON exigé : un autre site ne peut l'envoyer sans pré-vol CORS, que ce serveur ne valide jamais.
  // Seule la clé retenue est relayée : { test, chat } ne doit pas atteindre une autre branche d'onMessage.
  const webMsg = (m) => { if (m === 'new' || m === 'refresh') return m; const k = m && typeof m === 'object' && ['edit', 'save', 'copy', 'test', 'reply'].find((x) => x in m); return k ? { [k]: m[k] } : null; };
  function act(req, res, h) {
    if (!/^application\/json\b/.test(req.headers['content-type'] || '')) return res.writeHead(415).end();
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 2e6) req.destroy(); });
    req.on('end', () => {
      const out = [];
      try { const m = webMsg(JSON.parse(body)); if (m) onMessage({ web: true, webview: { postMessage: (x) => out.push(x) } }, m); } catch { return res.writeHead(400).end(); }
      res.writeHead(200, { ...h, 'content-type': 'application/json' }).end(JSON.stringify(out));
    });
  }

  // Éditeur de skill : un seul panneau réutilisé, formulaire SKILL.md + entrée de vigie-routing.json.
  const NAME = /^[a-z0-9-]{1,64}$/;
  let panel = null;
  // web : vue du navigateur, qui reçoit le formulaire à la place du panneau VS Code.
  function editSkill(name, web) {
    const k = name && skills.find((x) => x.name === name);
    if (name && !k) return;
    const r = (k && routing?.skills?.[k.name]) || { cat: 'dev', prio: 2, mode: 'routee', keywords: [] };
    const f = k ? skillfile.read(k.file) : { description: '', body: "# Nouvelle skill\n\nQuand l'utiliser, puis les instructions.\n" };
    // Fichiers joints (references/, scripts/…) : Claude les lit à la demande depuis SKILL.md, l'éditeur ne montre que ce dernier.
    let extra = [];
    try { if (k) extra = fs.readdirSync(path.dirname(k.file), { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
      .map((e) => path.relative(path.dirname(k.file), path.join(e.parentPath || e.path, e.name))).filter((x) => x !== 'SKILL.md').sort(); } catch { /* dossier illisible */ }
    const msg = { editor: { name: k?.name || '', isNew: !k, source: k?.source || 'projet', file: k?.file || '', readonly: !!k?.source.startsWith('plugin'), extra,
      description: f.description, body: f.body, routing: r, categories: Object.keys(routing?.categories || {}).length ? routing.categories : DEFAULT_CATS } };
    if (web) return web.webview.postMessage(msg);
    if (!panel) {
      panel = vscode.window.createWebviewPanel('vigie.editor', 'Skill', { viewColumn: vscode.ViewColumn.Active, preserveFocus: true }, { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true });
      panel.webview.html = html('editor', crypto.randomBytes(16).toString('hex'));
      panel.onDidDispose(() => (panel = null));
      panel.webview.onDidReceiveMessage((m) => onMessage(panel, m));
    } else panel.webview.postMessage(msg);
    panel.pending = msg; // renvoyé si la webview se recharge : toujours la dernière skill ouverte
    panel.title = `${k?.name.replace(/^[^:]+:/, '') || 'nouvelle'}/SKILL.md`;
    panel.reveal();
  }

  // Le formulaire vient de la webview : tout est revalidé ici avant d'écrire sur le disque.
  function saveSkill(f, web) {
    const to = web || panel, fail = (t) => to?.webview.postMessage({ toast: t, error: true });
    f.name = String(f.name || '');
    const isNew = !skills.some((x) => x.name === f.name);
    const k = skills.find((x) => x.name === f.name);
    if (isNew && !NAME.test(f.name)) return fail('Nom invalide : minuscules, chiffres, tirets (64 max).');
    if (k?.source.startsWith('plugin')) return fail('Skill de plugin en lecture seule : copiez-la dans le projet.');
    const mode = f.mode === 'routee' ? 'routee' : 'auto';
    const keywords = String(f.keywords || '').split(',').map((w) => w.trim()).filter(Boolean);
    if (mode === 'routee' && !keywords.length) return fail("Une skill routée a besoin d'au moins un mot-clé, sinon elle ne sera jamais chargée.");
    if (!cwd()) return fail('Ouvrez un dossier de projet.');
    const file = k?.file || path.join(cwd(), '.claude', 'skills', f.name, 'SKILL.md');
    if (isNew && fs.existsSync(file)) return fail('Un dossier de skill porte déjà ce nom.');
    // Skill utilisateur → config globale ; skill du projet → config du projet.
    // Un vigie-routing.json illisible (édité à la main) n'est jamais réécrit : on perdrait les mots-clés des autres skills.
    const cf = configFile(k?.source === 'utilisateur' ? home : cwd()), short = cf.replace(home, '~');
    const cfg = readRouting(cf) || (fs.existsSync(cf) ? null : { categories: DEFAULT_CATS, skills: {} });
    if (!cfg) return fail(`${short} est illisible (JSON invalide) : corrigez-le avant d'enregistrer.`);
    const was = routing?.skills?.[f.name]?.mode === 'routee';
    // routée ⇒ masquée à Claude ; repassée en auto ⇒ visible ; sinon on garde le choix déjà présent dans SKILL.md.
    const hidden = mode === 'routee' ? true : was ? false : !!k?.hidden;
    try { guard(file); } catch (e) { return fail(e.message); }
    skillfile.write(file, { name: f.name, description: String(f.description || ''), hidden, body: String(f.body || '') });
    cfg.skills[f.name] = { cat: String(f.cat || 'dev'), prio: Math.min(3, Math.max(1, +f.prio || 2)), mode, keywords };
    writeJson(cf, cfg);
    refresh();
    editSkill(f.name, web);
    to?.webview.postMessage({ toast: `Écrit : ${file.replace(os.homedir(), '~')}\n+ ${short}${hidden ? '\n(masquée à Claude : disable-model-invocation)' : ''}` });
  }

  // Copie le dossier d'une skill de plugin dans le projet (les plugins sont écrasés à chaque mise à jour).
  function copySkill(name, web) {
    const k = skills.find((x) => x.name === name);
    const base = name.replace(/^[^:]+:/, '');
    if (!k || !cwd() || !/^[\w.-]+$/.test(base) || /^\.+$/.test(base)) return; // nom venu d'un plugin : jamais de / ni de ..
    const dest = path.join(cwd(), '.claude', 'skills', base);
    if (fs.existsSync(dest)) return (web || panel)?.webview.postMessage({ toast: `Existe déjà : ${dest}`, error: true });
    fs.cpSync(path.dirname(k.file), dest, { recursive: true });
    refresh();
    editSkill(path.basename(dest), web);
  }

  // Messages des webviews (vues latérales et éditeur).
  function onMessage(v, m) {
    const web = v.web && v;
    if (m === 'ready') v.webview.postMessage(v === panel && panel.pending ? panel.pending : data());
    else if (m === 'terminal') openChat();
    else if (m === 'claudeTerm') openTerminal();
    else if (m && typeof m === 'object' && AGENTS.some((a) => a.kind === m.chat && a.chat)) run(AGENTS.find((a) => a.kind === m.chat).chat.command);
    else if (m && typeof m === 'object' && AGENTS.some((a) => a.kind === m.term && a.cli)) openCli(AGENTS.find((a) => a.kind === m.term).cli);
    else if (m === 'browser') openBrowser();
    else if (m === 'export') run('vigie.exportConfig');
    else if (m === 'refresh') refresh();
    else if (m && typeof m === 'object' && typeof m.hide === 'string') { hidden.set(m.hide, Date.now()); ctx.workspaceState?.update('hidden', Object.fromEntries(hidden)); lastStamp = ''; refresh(true); post(); }
    else if (m === 'install') installRouter();
    else if (m === 'limits') installLimits();
    else if (m === 'new') editSkill(null, web);
    else if (m?.classify) classify(m.classify);
    else if (m?.edit) editSkill(m.edit, web);
    else if (m?.save) saveSkill(m.save, web);
    else if (m?.copy) copySkill(m.copy, web);
    else if (m?.reply && typeof m.reply === 'object') {
      const to = String(m.reply.to || '').trim(), text = String(m.reply.text || '').trim(), lc = liveCwd();
      const pr = typeof m.reply.project === 'string' && lc && mailbox.inProject({ project: m.reply.project }, lc) ? m.reply.project : lc;
      if (to && text) {
        tool('envoyer', { de: 'humain', a: to, message: text, projet: pr })
          .then(() => post(), (e) => v.webview.postMessage({ toast: e.message, error: true }));
      }
    }
    else if (m?.tache && typeof m.tache === 'object') { // tâche posée par l'humain depuis le panneau, même chemin que les agents (validation, messages)
      const lc = liveCwd();
      if (!lc) return v.webview.postMessage({ tkMsg: 'Ouvre un dossier de projet pour créer une tâche.', error: true });
      const args = { de: 'humain', projet: lc, titre: String(m.tache.titre || ''), pour: m.tache.pour ? String(m.tache.pour) : undefined };
      tool('tache_creer', args).then((r) => { v.webview.postMessage({ tkMsg: r }); post(); }, (e) => v.webview.postMessage({ tkMsg: e.message, error: true }));
    }
    else if (typeof m?.open === 'string') { // seulement un fichier qu'un agent de la session a écrit
      if (!(session?.agents || []).some((a) => (a.files || []).includes(m.open))) return;
      const u = vscode.Uri.file(path.resolve(liveCwd() || '', m.open));
      // Hors dépôt git, git.openChange réussit sans rien ouvrir : on ouvre alors le fichier lui-même.
      const shown = () => { const i = vscode.window.tabGroups?.activeTabGroup?.activeTab?.input; return (i?.modified || i?.uri)?.fsPath === u.fsPath; };
      Promise.resolve(vscode.commands.executeCommand('git.openChange', u)).catch(() => {}).then(() => { if (shown()) return; if (fs.existsSync(u.fsPath)) vscode.window.showTextDocument(u); else vscode.window.showInformationMessage(`Vigie : ${path.basename(u.fsPath)} n'existe plus (supprimé depuis).`); });
    }
    else if (m?.extra) { const k = skills.find((x) => x.name === m.extra[0]), d = k && path.dirname(k.file), f = d && path.resolve(d, m.extra[1]);
      if (f && f.startsWith(d + path.sep)) vscode.window.showTextDocument(vscode.Uri.file(f)); } // reste dans le dossier de la skill
    else if (m?.raw) { const k = skills.find((x) => x.name === m.raw); if (k) vscode.window.showTextDocument(vscode.Uri.file(k.file)); }
    else if (m?.test) {
      // Routage d'essai avec le formulaire en cours, sans rien écrire.
      const f = m.test, cfg = { categories: {}, skills: { ...routing?.skills } };
      if (f.name) cfg.skills[f.name] = { cat: f.cat, prio: +f.prio, mode: f.mode, keywords: String(f.keywords).split(',').map((w) => w.trim()).filter(Boolean) };
      v.webview.postMessage({ tested: { prompt: f.prompt, ...route(cfg, f.prompt), cfg: cfg.skills } });
    } else if (m && typeof m === 'object' && ('hov' in m || 'focus' in m)) {
      // Survol croisé agent ↔ skill et onglet d'agent : relayés aux autres vues.
      views.forEach((x) => x !== v && x.webview.postMessage({ ui: m }));
      if (m.focus) run('vigie.timeline.focus');
    }
  }

  // web : version navigateur, données reçues par EventSource au lieu de l'API webview, boutons propres à VS Code masqués.
  const html = (view, nonce, web) => {
    let h = fs.readFileSync(path.join(ctx.extensionPath, 'media', 'vigie.html'), 'utf8').replaceAll('{{nonce}}', nonce).replaceAll('{{view}}', view);
    if (web) h = h.replace("default-src 'none';", "default-src 'none'; connect-src 'self';").replace('class="v-live"', 'class="v-live web"')
      .replace('const vscode = acquireVsCodeApi();', `const vscode = { web: true, postMessage(m) { // survol, onglets, 'ready' : propres à VS Code
  if (m === 'ready' || (m && typeof m === 'object' && ('hov' in m || 'focus' in m))) return;
  fetch('/act?t=${web}', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(m) }).then((r) => r.json())
    .then((a) => a.forEach((d) => dispatchEvent(new MessageEvent('message', { data: d })))).catch(() => toast('Vigie injoignable : VS Code est-il ouvert ?', true));
} };
new EventSource('/events?t=${web}').onmessage = (e) => dispatchEvent(new MessageEvent('message', { data: JSON.parse(e.data) }));`);
    return h;
  };

  for (const [id, view] of Object.entries(VIEWS)) {
    ctx.subscriptions.push(vscode.window.registerWebviewViewProvider(id, {
      resolveWebviewView(v) {
        v.webview.options = { enableScripts: true, localResourceRoots: [] };
        v.webview.html = html(view, crypto.randomBytes(16).toString('hex'));
        views.add(v);
        v.onDidDispose(() => views.delete(v));
        v.webview.onDidReceiveMessage((m) => onMessage(v, m));
        // Clic sur l'icône Vigie : En direct s'ouvre au centre ; une fois fermé, il ne revient qu'au prochain affichage de Vigie.
        if (id === 'vigie.skills') { openLive(); v.onDidChangeVisibility(() => v.visible && openLive()); }
      },
    }, { webviewOptions: { retainContextWhenHidden: true } }));
  }

  // En direct dans la zone d'éditeur : même vue que la barre latérale, dans un onglet (une seule instance).
  let livePanel = null;
  function openLive(col) {
    col = typeof col === 'number' ? col : undefined; // appelée aussi comme commande, sans colonne
    if (livePanel) return livePanel.reveal(col, true);
    livePanel = vscode.window.createWebviewPanel('vigie.livePanel', 'Vigie — En direct', { viewColumn: col ?? vscode.ViewColumn.Active, preserveFocus: true }, { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true });
    livePanel.iconPath = vscode.Uri.file(path.join(ctx.extensionPath, 'media', 'icon.png'));
    livePanel.webview.html = html('live', crypto.randomBytes(16).toString('hex'));
    views.add(livePanel);
    livePanel.onDidDispose(() => { views.delete(livePanel); livePanel = null; });
    livePanel.webview.onDidReceiveMessage((m) => onMessage(livePanel, m));
  }

  ctx.subscriptions.push(
    vscode.commands.registerCommand('vigie.openLive', openLive),
    vscode.commands.registerCommand('vigie.openBrowser', openBrowser),
    bar,
    vscode.commands.registerCommand('vigie.refresh', refresh),
    vscode.commands.registerCommand('vigie.open', open),
    vscode.commands.registerCommand('vigie.installRouter', installRouter),
    vscode.commands.registerCommand('vigie.installLimits', installLimits),
    vscode.commands.registerCommand('vigie.uninstall', async () => {
      if (await vscode.window.showWarningMessage('Vigie : retirer le routeur et la status line de Claude Code ? Les skills routées redeviennent visibles par Claude ; vigie-routing.json est gardé.', { modal: true }, 'Retirer') !== 'Retirer') return;
      try { const done = require('./uninstall').uninstall(home, cwd()); ctx.globalState.update('limitsInstalled', true); vscode.window.showInformationMessage('Vigie : ' + (done.join(', ') || 'rien à retirer.')); }
      catch (e) { vscode.window.showErrorMessage('Vigie : ' + e.message); }
      refresh();
    }),
    vscode.commands.registerCommand('vigie.newSkill', () => editSkill(null)),
    vscode.commands.registerCommand('vigie.exportConfig', async () => {
      const dl = ['Téléchargements', 'Downloads'].map((d) => path.join(home, d)).find((d) => fs.existsSync(d)) || home;
      const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(dl, `claude-config-${new Date().toISOString().slice(0, 10)}.tar.gz`)), filters: { 'Archive': ['tar.gz', 'tgz'] }, title: 'Exporter la config Claude Code' });
      if (!uri) return;
      try {
        const m = require('./exportconfig').exportConfig(home, uri.fsPath, { version: ctx.extension.packageJSON.version, repository: ctx.extension.packageJSON.repository?.url });
        const b = await vscode.window.showInformationMessage(`Vigie : config exportée (${m.plugins.length} plugins).`, 'Afficher');
        if (b) vscode.commands.executeCommand('revealFileInOS', uri);
      } catch (e) { vscode.window.showErrorMessage('Vigie : export impossible : ' + e.message); }
    }),
    // Config de routage et skills du projet : hors du dossier des transcripts surveillé par fs.watch.
    ...['**/.claude/{vigie-routing.json,skills/**}', new vscode.RelativePattern(vscode.Uri.file(path.join(home, '.claude')), '{vigie-routing.json,settings.json,skills/**,vigie/usage.json}')]
      .map((g) => { const w = vscode.workspace.createFileSystemWatcher(g); const lf = () => later(true); w.onDidChange(lf); w.onDidCreate(lf); w.onDidDelete(lf); return w; }),
    // CLI installé pendant que VS Code tourne : revérifié quand la fenêtre reprend le focus.
    vscode.window.onDidChangeWindowState((w) => { if (!w.focused) return; const c = findAgents(); if (JSON.stringify(c) !== JSON.stringify(agents)) { agents = c; post(); } }),
    vscode.window.onDidCloseTerminal((t) => { if (t === terminal) terminal = null; for (const k in cliTerms) if (cliTerms[k] === t) delete cliTerms[k]; }),
  );
  // Copie du routeur à jour après une mise à jour de l'extension.
  if (fs.existsSync(ROUTER)) try { syncRouter(); } catch (e) { console.error('Vigie', e); }
  // Limites du plan suivies d'office : enveloppe la status line (l'ancienne reste affichée, gardée dans statusline-prev.json).
  if (!ctx.globalState.get('limitsInstalled')) try { installLimits(true); ctx.globalState.update('limitsInstalled', true); } catch (e) { console.error('Vigie', e); }
  // Boîte aux lettres MCP : config des clients à jour, serveur sur le port fixe (une autre fenêtre peut déjà l'héberger), interface relue sur événement.
  try { mailbox.install(home); } catch (e) { console.error('Vigie', e); }
  // Port pris par une autre fenêtre : une version plus ancienne de Vigie nous le cède ; trop ancienne pour céder, on prévient.
  const listen = (claim) => {
    mailServer = mailbox.serve(home);
    mailServer.on('ceded', () => { mailServer = null; });
    mailServer.on('error', (e) => {
      mailUp = e.code === 'EADDRINUSE'; mailServer = null; post();
      if (claim && mailUp) mailbox.claim(home).then((r) => {
        if (disposed) return;
        if (r.cede) setTimeout(() => { if (!disposed) listen(false); }, 300);
        else if (r.version === null) vscode.window.showWarningMessage(`Vigie : une version plus ancienne tient encore la boîte aux lettres des agents (port ${mailbox.PORT}) dans une autre fenêtre. Recharge les autres fenêtres VS Code pour passer à la ${mailbox.VERSION}.`);
      });
    });
    mailbox.onListen(() => { if (!disposed) post(); });
    mailServer.listen(mailbox.PORT, '127.0.0.1', () => { mailUp = true; post(); });
  };
  try {
    listen(true);
    fs.mkdirSync(HOOK_DIR, { recursive: true });
    mailWatcher = fs.watch(HOOK_DIR, (_, f) => { if (f === 'mailbox.jsonl' || f === 'taches.json') post(); });
    mailWatcher.on('error', () => { mailWatcher?.close(); mailWatcher = null; });
  } catch (e) { console.error('Vigie', e); }
  refresh();
  ctx.subscriptions.push({ dispose: () => { disposed = true; mailWatcher?.close(); mailServer?.close(); clearTimeout(stale); clearTimeout(timer); watcher?.close(); watcher = null; waitDir?.close(); waitDir = null; Object.values(dirWatchers).forEach((w) => w.close()); clients.forEach((c) => c.end()); server?.close(); } });
  // Ancien hook par projet encore là : on propose le passage au routeur global (une fois par ouverture).
  let old = false;
  try { old = !hooked && OLD_HOOK.test(fs.readFileSync(localSettings(), 'utf8')); } catch { /* pas de projet ou pas de settings.local.json */ }
  if (old) Promise.resolve(vscode.window.showInformationMessage('Vigie : passer le routeur de skills en global (tous vos projets) ?', 'Installer')).then((b) => b === 'Installer' && installRouter());
}

module.exports = { activate, deactivate() {}, turnNotifier, humanNotifier };
