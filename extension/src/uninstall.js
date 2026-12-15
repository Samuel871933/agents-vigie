// Retire ce que Vigie a posé dans Claude Code : hooks du routeur, status line (l'ancienne est remise), ~/.claude/vigie/,
// et rend visibles à Claude les skills routées (sinon, sans routeur, elles ne seraient plus jamais chargées).
// Garde ~/.claude/vigie-routing.json (la config de l'utilisateur). Lancé par la commande Vigie ou par VS Code à la désinstallation (vscode:uninstall).
const fs = require('fs');
const os = require('os');
const path = require('path');
const skillfile = require('./skillfile');
const { listSkills } = require('./transcript');
const { loadRouting } = require('./router');
const mailbox = require('./mailbox');

function uninstall(home = os.homedir(), cwd) {
  const dir = path.join(home, '.claude', 'vigie');
  const file = path.join(home, '.claude', 'settings.json');
  const done = [];
  let st = null;
  try { st = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* absent ou illisible : jamais réécrit */ }
  if (st) {
    // Compare les commandes (pas le JSON, où Windows double les antislashs) ; dir + / évite vigie-x/.
    const norm = (s) => String(s || '').replace(/\\/g, '/'), prefix = norm(dir) + '/';
    const ours = (x) => [x.command, ...(x.hooks || []).map((h) => h.command)].some((c) => norm(c).includes(prefix));
    let changed = false;
    for (const [ev, list] of Object.entries(st.hooks || {})) {
      if (!Array.isArray(list) || !list.some(ours)) continue;
      st.hooks[ev] = list.filter((h) => !ours(h)); changed = true;
      if (!st.hooks[ev].length) delete st.hooks[ev];
    }
    if (st.hooks && !Object.keys(st.hooks).length) delete st.hooks;
    if (changed) done.push('hooks du routeur retirés');
    if (st.statusLine && ours(st.statusLine)) {
      let prev = {};
      try { prev = JSON.parse(fs.readFileSync(path.join(dir, 'statusline-prev.json'), 'utf8')); } catch { /* pas d'ancienne */ }
      if (prev && prev.command) st.statusLine = prev; else delete st.statusLine;
      changed = true; done.push(prev?.command ? 'ancienne status line remise' : 'status line retirée');
    }
    if (changed) { let f = file; try { f = fs.realpathSync(file); } catch { /* lien cassé */ } skillfile.atomic(f, JSON.stringify(st, null, 2) + '\n'); }
  }
  done.push(...mailbox.remove(home));
  const cfg = loadRouting(cwd, home);
  let shown = 0;
  for (const k of listSkills(home, cwd)) {
    if (!k.hidden || k.source.startsWith('plugin') || cfg?.skills?.[k.name]?.mode !== 'routee') continue;
    const m = skillfile.read(k.file);
    skillfile.write(k.file, { name: k.name.split(':').pop(), description: m.description, hidden: false, body: m.body });
    shown++;
  }
  if (shown) done.push(`${shown} skill(s) routée(s) de nouveau visibles par Claude`);
  if (fs.existsSync(dir)) { fs.rmSync(dir, { recursive: true, force: true }); done.push('~/.claude/vigie supprimé'); }
  return done;
}

module.exports = { uninstall };

if (require.main === module) console.log(uninstall().join('\n') || 'Rien à retirer.');
