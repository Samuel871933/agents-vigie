// Export de la config Claude Code dans une archive réinstallable ailleurs : manifeste des plugins/marketplaces (sources git),
// copies de CLAUDE.md, agents, skills et routage Vigie ; install.sh et INSTALL.md. Le setup seulement : pas de mémoires (notes par projet).
// Ni settings.json ni la config MCP : ce sont eux qui portent les secrets (en-têtes, URL, arguments), et rien n'en dépend
// (plugins réinstallés depuis le manifeste, hooks et MCP de Vigie remis par Vigie). Chemins du home -> __HOME__.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

function marketplaceSource(s) {
  if (!s) return null;
  if (s.source === 'github') return s.repo;
  if (s.source === 'git' || s.source === 'url') return s.url;
  return null; // directory : chemin local, rien à réinstaller ailleurs
}

function installScript(m) {
  const L = ['#!/usr/bin/env bash', '# Réinstalle la config Claude Code exportée par Vigie. Sauvegarde ce qu\'il remplace dans ~/.claude/backup-import-<date>.', 'set -euo pipefail',
    'SRC="$(cd "$(dirname "$0")" && pwd)"; C="$HOME/.claude"; BAK="$C/backup-import-$(date +%Y%m%d-%H%M%S)"',
    'mkdir -p "$C" "$BAK"',
    '# Chemins de la machine d\'origine -> ceux de cette machine (fichiers texte de l\'export).',
    'grep -rlI __HOME__ "$SRC" --exclude=install.sh --exclude=INSTALL.md | while IFS= read -r f; do H="$HOME" perl -pi -e \'s/__HOME__/$ENV{H}/g\' "$f"; done',
    'put() { [ -e "$SRC/$1" ] || return 0; if [ -e "$C/$1" ]; then cp -a "$C/$1" "$BAK/"; fi; if [ -d "$SRC/$1" ]; then mkdir -p "$C/$1"; cp -a "$SRC/$1/." "$C/$1/"; else cp -a "$SRC/$1" "$C/$1"; fi; echo "ok  $1"; }',
    'for x in CLAUDE.md vigie-routing.json agents skills; do put "$x"; done',
    'command -v claude >/dev/null || { echo "Claude Code introuvable : installe-le puis relance ce script pour les plugins."; exit 1; }'];
  for (const [name, src] of Object.entries(m.marketplaces)) if (src) L.push(`claude plugin marketplace add ${q(src)} || echo ${q(`marketplace ${name} : déjà là ou échec`)}`);
  for (const id of m.plugins) L.push(`claude plugin install ${q(id)} || echo ${q(`plugin ${id} : échec`)}`);
  L.push('echo "Terminé. Ancienne config sauvegardée dans $BAK"', '');
  return L.join('\n');
}

function readme(m) {
  return `# Config Claude Code exportée le ${m.exportedAt.slice(0, 10)}

Pour réinstaller sur une autre machine (Claude peut le faire : « installe la config de ce dossier ») :

1. Installer Claude Code et s'y connecter.
2. Installer l'extension VS Code Vigie (${m.vigie.repository}, version ${m.vigie.version}) et l'ouvrir une fois.
3. Lancer \`bash install.sh\` (sous Windows : Git Bash ou WSL). Ce qui est remplacé est sauvegardé dans \`~/.claude/backup-import-<date>/\`.
4. Si le routage de skills est utilisé : commande « Vigie: Installer le routeur de skills ».
5. Réglages non exportés (contiennent des secrets) : thème, modèle, permissions et serveurs MCP autres que Vigie sont à refaire à la main. Les mémoires des projets ne sont pas exportées.

Contenu :
- \`manifest.json\` : plugins et marketplaces (réinstallés depuis leurs dépôts, pas copiés).
- \`skills/\`, \`agents/\` : copies complètes.
- \`CLAUDE.md\`, \`vigie-routing.json\`.

Les chemins de la machine d'origine sont écrits \`__HOME__\` ; install.sh les remplace par ceux de cette machine.
`;
}

// Écrit l'export dans dir (créé), renvoie le manifeste.
function buildExport(home, dir, vigie = {}) {
  const c = path.join(home, '.claude');
  fs.mkdirSync(dir, { recursive: true });
  // skills/synced : skills du compte claude.ai, retéléchargées à la connexion.
  const synced = path.join(c, 'skills', 'synced');
  // Liens suivis seulement s'ils restent dans ~/.claude : un lien vers ~/.ssh ou le home ne doit pas partir dans l'archive.
  const inside = (s) => { try { const r = fs.realpathSync(s); return r === realC || r.startsWith(realC + path.sep); } catch { return false; } };
  const realC = fs.realpathSync(c);
  const keep = (s) => !/[\\/](\.git|\.trash|node_modules)$/.test(s) && s !== synced && (!fs.lstatSync(s).isSymbolicLink() || inside(s));
  const copy = (from, to) => { if (fs.existsSync(from) && keep(from)) fs.cpSync(from, path.join(dir, to), { recursive: true, dereference: true, filter: keep }); };
  copy(path.join(c, 'CLAUDE.md'), 'CLAUDE.md');
  copy(path.join(c, 'vigie-routing.json'), 'vigie-routing.json');
  copy(path.join(c, 'agents'), 'agents');
  copy(path.join(c, 'skills'), 'skills');
  const ip = readJson(path.join(c, 'plugins', 'installed_plugins.json'));
  const km = readJson(path.join(c, 'plugins', 'known_marketplaces.json')) || {};
  const m = {
    exportedAt: new Date().toISOString(),
    vigie: { repository: vigie.repository || 'https://github.com/Samuel871933/claude-vigie', version: vigie.version || '' },
    marketplaces: Object.fromEntries(Object.entries(km).map(([k, v]) => [k, marketplaceSource(v.source)])),
    plugins: Object.keys(ip?.plugins || {}),
    pluginVersions: Object.fromEntries(Object.entries(ip?.plugins || {}).map(([k, v]) => [k, { version: v[0]?.version, commit: v[0]?.gitCommitSha }])),
  };
  // shortcut: chemins Windows (antislashs doublés en JSON) non remplacés ; install.sh suppose bash de toute façon.
  // Chemins du home -> jetons, dans tous les fichiers texte (pas de NUL = texte).
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name);
    if (e.isDirectory()) { walk(f); continue; }
    const b = fs.readFileSync(f);
    if (b.includes(0)) continue;
    const t = b.toString('utf8'), u = t.split(home).join('__HOME__');
    if (u !== t) fs.writeFileSync(f, u);
  } };
  walk(dir);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'install.sh'), installScript(m), { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'INSTALL.md'), readme(m));
  return m;
}

// Archive .tar.gz (tar est livré avec Linux, macOS et Windows 10+). Sous Windows, celui du système : le tar GNU de Git,
// souvent avant dans le PATH, lit « C:\\… » comme un hôte distant et échoue.
const TAR = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
function exportConfig(home, outFile, vigie) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-export-'));
  const name = path.basename(outFile).replace(/\.tar\.gz$|\.tgz$/, '');
  try {
    const m = buildExport(home, path.join(tmp, name), vigie);
    execFileSync(TAR, ['-czf', outFile, '-C', tmp, name]);
    return m;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

module.exports = { buildExport, exportConfig, TAR };
