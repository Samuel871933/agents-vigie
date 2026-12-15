const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { buildExport, exportConfig, TAR } = require('../src/exportconfig');
// Chemin absolu : avec le PATH réduit du test, Windows ne trouverait plus bash (Git Bash).
const BASH = process.platform === 'win32' ? require('child_process').execFileSync('where', ['bash']).toString().split(/\r?\n/)[0] : 'bash';

function fakeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-exp-'));
  const c = path.join(home, '.claude'), w = (f, t) => { fs.mkdirSync(path.dirname(path.join(c, f)), { recursive: true }); fs.writeFileSync(path.join(c, f), t); };
  w('CLAUDE.md', `Règle : lire ${home}/notes.md`);
  w('settings.json', JSON.stringify({ model: 'opus', env: { API_KEY: 'sk-1', DEBUG: '1' }, pluginConfigs: { x: { authToken: 'abc', author: 'moi' } } }));
  w('skills/a/SKILL.md', '---\nname: a\n---\n');
  w('skills/a/.git/HEAD', 'ref');
  w('skills/.trash/x/SKILL.md', 'x');
  w('skills/synced/y/SKILL.md', 'y');
  fs.writeFileSync(path.join(home, 'secret.txt'), 'clé');
  // junction : lien de dossier permis sous Windows sans mode développeur (ignoré ailleurs).
  fs.symlinkSync(home, path.join(c, 'skills/home'), 'junction');
  fs.symlinkSync(path.join(c, 'skills/a'), path.join(c, 'skills/lien'), 'junction');
  w('plugins/installed_plugins.json', JSON.stringify({ plugins: { 'p@m': [{ version: '1.0', gitCommitSha: 'c1' }] } }));
  w('plugins/known_marketplaces.json', JSON.stringify({ m: { source: { source: 'git', url: 'https://g/m.git' } }, loc: { source: { source: 'directory', path: '/x' } } }));
  const H = home.replace(/[^a-zA-Z0-9]/g, '-');
  w(`projects/${H}-proj/memory/MEMORY.md`, `- voir ${home}/proj`);
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { email: 'x' }, mcpServers: { s: { type: 'http', url: 'http://l', headers: { 'X-Id': 'v' } }, t: { command: 'n' } } }));
  return { home, H };
}

test('export : setup seulement (ni settings, ni MCP, ni mémoires), chemins génériques, plugins en manifeste, .git exclu', () => {
  const { home } = fakeHome(), out = path.join(home, 'out');
  const m = buildExport(home, out, { version: '9' });
  const r = (f) => fs.readFileSync(path.join(out, f), 'utf8');
  const sh = r('install.sh'), files = fs.readdirSync(out);
  const leak = JSON.stringify(m) + sh + r('INSTALL.md');
  const skills = fs.readdirSync(path.join(out, 'skills'));
  const git = fs.existsSync(path.join(out, 'skills/a/.git')), claude = r('CLAUDE.md');
  fs.rmSync(home, { recursive: true });
  assert.deepEqual(files.sort(), ['CLAUDE.md', 'INSTALL.md', 'install.sh', 'manifest.json', 'skills']);
  assert.ok(!/sk-1|abc|X-Id|http:\/\/l/.test(leak));
  assert.equal(claude, 'Règle : lire __HOME__/notes.md');
  assert.ok(!git);
  assert.deepEqual(skills.sort(), ['a', 'lien']);
  assert.deepEqual(m.plugins, ['p@m']);
  assert.deepEqual(m.marketplaces, { m: 'https://g/m.git', loc: null });
  assert.ok(sh.includes("claude plugin marketplace add 'https://g/m.git'") && sh.includes("claude plugin install 'p@m'"));
  assert.ok(!sh.includes('mcp add-json'));
});

test('install.sh remet les chemins de la nouvelle machine et sauvegarde ce qu\'il remplace', () => {
  const { home } = fakeHome(), tgz = path.join(home, 'cfg.tar.gz');
  exportConfig(home, tgz, {});
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-dst-'));
  execFileSync(TAR, ['-xzf', tgz, '-C', dest]);
  const c2 = path.join(dest, '.claude');
  fs.mkdirSync(c2);
  fs.writeFileSync(path.join(c2, 'CLAUDE.md'), 'ancien');
  let code = 0;
  try { execFileSync(BASH, [path.join(dest, 'cfg', 'install.sh')], { env: { HOME: dest, PATH: '/usr/bin:/bin' }, stdio: 'pipe' }); } catch (e) { code = e.status; }
  const claude = fs.readFileSync(path.join(c2, 'CLAUDE.md'), 'utf8');
  const bak = fs.readdirSync(c2).find((f) => f.startsWith('backup-import-'));
  const skill = fs.existsSync(path.join(c2, 'skills/a/SKILL.md'));
  fs.rmSync(home, { recursive: true }); fs.rmSync(dest, { recursive: true });
  assert.equal(code, 1); // pas de CLI claude dans ce PATH : s'arrête avant les plugins
  // HOME tel que bash le voit (Git Bash le traduit en /tmp/… sous Windows).
  const bh = execFileSync(BASH, ['-c', 'printf %s "$HOME"'], { env: { HOME: dest, PATH: '/usr/bin:/bin' } }).toString();
  assert.equal(claude, `Règle : lire ${bh}/notes.md`);
  assert.ok(bak && skill);
});
