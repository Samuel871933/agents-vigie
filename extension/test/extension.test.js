// Extension chargée avec une fausse API vscode : installation du routeur, éditeur de skill (validation, écriture, test).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-e-'));
// Faux home : l'installation écrit dans ~/.claude, jamais dans celui de la machine.
const home = (process.env.USERPROFILE = process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-h-')));
const us = path.join(home, '.claude', 'skills', 'perso');
fs.mkdirSync(us, { recursive: true });
fs.writeFileSync(path.join(us, 'SKILL.md'), '---\nname: perso\ndescription: d\n---\nCorps perso\n');
// Ancien hook par projet, à retirer à l'installation ; l'autre hook de l'utilisateur est gardé.
fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
fs.writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['x'] }, hooks: {
  UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node "/h/.vscode/extensions/local.vigie-0.1.0/src/router.js"' }] }, { hooks: [{ type: 'command', command: 'autre' }] }],
  PreToolUse: [{ matcher: 'Task|Agent', hooks: [{ type: 'command', command: 'node "/h/.vscode/extensions/local.vigie-0.1.0/src/router.js"' }] }] } }));
const providers = {}, commands = {}, panels = [], opened = [];
const noop = () => {};
const vscode = {
  StatusBarAlignment: { Left: 1 }, ViewColumn: { Active: -1 },
  Uri: { file: (f) => ({ fsPath: f }), parse: (u) => u }, RelativePattern: class {},
  env: { openExternal: (u) => opened.push(u) },
  workspace: { workspaceFolders: [{ uri: { fsPath: cwd } }], createFileSystemWatcher: () => ({ onDidChange: noop, onDidCreate: noop, onDidDelete: noop, dispose: noop }) },
  extensions: { getExtension: () => null },
  commands: { registerCommand: (id, fn) => ((commands[id] = fn), { dispose: noop }), executeCommand: () => Promise.resolve() },
  window: {
    createStatusBarItem: () => ({ show: noop, dispose: noop }),
    registerWebviewViewProvider: (id, p) => ((providers[id] = p), { dispose: noop }),
    createWebviewPanel: () => {
      const p = { sent: [], webview: { postMessage: (m) => p.sent.push(m), onDidReceiveMessage: (fn) => (p.recv = fn) }, onDidDispose: noop, reveal: noop };
      panels.push(p);
      return p;
    },
    showTextDocument: noop, showInformationMessage: noop, showWarningMessage: noop, showErrorMessage: noop, onDidCloseTerminal: () => ({ dispose: noop }), onDidChangeWindowState: () => ({ dispose: noop }),
  },
};
const load = Module._load;
Module._load = function (req, ...rest) { return req === 'vscode' ? vscode : load.call(this, req, ...rest); };
const { activate, turnNotifier, humanNotifier } = require('../src/extension');
const ctx = { subscriptions: [], globalState: { get: () => undefined, update() {} }, extensionPath: path.join(__dirname, '..') };
activate(ctx);

test('installRouter: hook global vers ~/.claude/vigie, idempotent, config globale, ancien hook retiré', () => {
  commands['vigie.installRouter']();
  commands['vigie.installRouter']();
  const st = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(st.hooks.UserPromptSubmit.length, 1);
  const expCmd = (p) => (process.platform === 'win32' ? `node "${p}"` : `node '${p}'`);
  assert.equal(st.hooks.UserPromptSubmit[0].hooks[0].command, expCmd(path.join(home, '.claude', 'vigie', 'router.js')));
  assert.equal(st.hooks.SubagentStart.length, 1);
  assert.equal(st.hooks.PreToolUse.length, 1);
  assert.equal(st.hooks.PreToolUse[0].matcher, 'Task|Agent');
  for (const n of ['router.js', 'transcript.js', 'skillfile.js', 'pricing.js']) assert.ok(fs.existsSync(path.join(home, '.claude', 'vigie', n)), n);
  const g = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'vigie-routing.json'), 'utf8'));
  assert.equal(g.skills.perso.mode, 'auto');
  assert.ok(!fs.existsSync(path.join(cwd, '.claude', 'vigie-routing.json')));
  const loc = JSON.parse(fs.readFileSync(path.join(cwd, '.claude', 'settings.local.json'), 'utf8'));
  assert.deepEqual(loc, { permissions: { allow: ['x'] }, hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'autre' }] }] } });
});

test('éditeur: skill utilisateur routée → config globale, et la copie du routeur l\'injecte depuis un autre projet', () => {
  commands['vigie.newSkill']();
  const p = panels.at(-1);
  p.recv('ready');
  p.recv({ save: { name: 'perso', description: 'd', cat: 'docs', prio: '1', mode: 'routee', keywords: 'bonbon', body: 'Corps perso\n' } });
  assert.ok(!p.sent.at(-1).error, JSON.stringify(p.sent.at(-1)));
  const g = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'vigie-routing.json'), 'utf8'));
  assert.deepEqual(g.skills.perso, { cat: 'docs', prio: 1, mode: 'routee', keywords: ['bonbon'] });
  assert.match(fs.readFileSync(path.join(us, 'SKILL.md'), 'utf8'), /disable-model-invocation: true/);
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-o-'));
  const out = require('child_process').execFileSync('node', [path.join(home, '.claude', 'vigie', 'router.js')],
    { input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'un bonbon ?', cwd: other }), env: { ...process.env, HOME: home } }).toString();
  assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /Corps perso/);
});

test('éditeur: nouvelle skill, validation, écriture SKILL.md + routage, test de routage', () => {
  commands['vigie.newSkill']();
  const p = panels[0];
  p.recv('ready');
  assert.equal(p.sent.at(-1).editor.isNew, true);
  const form = { name: 'demo', description: 'Démo', cat: 'tests', prio: '1', mode: 'routee', keywords: '', body: '# Démo\n' };
  p.recv({ save: form });
  assert.ok(p.sent.at(-1).error, 'routée sans mot-clé refusée');
  p.recv({ save: { ...form, name: '../evil', keywords: 'x' } });
  assert.ok(p.sent.at(-1).error, 'nom avec chemin refusé');
  assert.ok(!fs.existsSync(path.join(cwd, '.claude', 'evil')));
  p.recv({ save: { ...form, keywords: 'démo, essai' } });
  const md = fs.readFileSync(path.join(cwd, '.claude', 'skills', 'demo', 'SKILL.md'), 'utf8');
  assert.match(md, /^---\nname: demo\ndescription: "Démo"\ndisable-model-invocation: true\n---\n# Démo\n$/);
  const cfg = JSON.parse(fs.readFileSync(path.join(cwd, '.claude', 'vigie-routing.json'), 'utf8'));
  assert.deepEqual(cfg.skills.demo, { cat: 'tests', prio: 1, mode: 'routee', keywords: ['démo', 'essai'] });
  // Repassée en auto : redevient visible par Claude.
  p.recv({ save: { ...form, mode: 'auto' } });
  assert.doesNotMatch(fs.readFileSync(path.join(cwd, '.claude', 'skills', 'demo', 'SKILL.md'), 'utf8'), /disable-model-invocation/);
  p.recv({ test: { ...form, keywords: 'essai', prompt: 'un essai' } });
  assert.deepEqual(p.sent.at(-1).tested.ids, ['demo']);
  p.recv({ edit: 'inexistante' }); // ignoré, pas d'exception
});

test('installLimits: enveloppe la status line existante, idempotent ; le script garde rate_limits et relance l\'ancienne', () => {
  const f = path.join(home, '.claude', 'settings.json');
  const st = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(f, JSON.stringify({ ...st, statusLine: { type: 'command', command: 'echo ancienne' } }));
  commands['vigie.installLimits']();
  commands['vigie.installLimits']();
  const dir = path.join(home, '.claude', 'vigie'), sl = path.join(dir, 'statusline.js');
  const after = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(after.statusLine.command, process.platform === 'win32' ? `node "${sl}"` : `node '${sl}'`);
  assert.ok(after.hooks.UserPromptSubmit, 'hooks gardés');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'statusline-prev.json'), 'utf8')).command, 'echo ancienne');
  const rl = { five_hour: { used_percentage: 42, resets_at: 1 }, seven_day: { used_percentage: 7, resets_at: 2 } };
  const out = require('child_process').execFileSync('node', [sl], { input: JSON.stringify({ rate_limits: rl }), encoding: 'utf8' });
  assert.equal(out.trim(), 'ancienne');
  const u = JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'));
  assert.equal(u.five_hour.used_percentage, 42);
  assert.ok(u.at > 0);
});

test('navigateur : 127.0.0.1 seulement, jeton et Host exigés, page live + flux SSE', async () => {
  commands['vigie.openBrowser']();
  for (let i = 0; !opened.length && i < 50; i++) await new Promise((r) => setTimeout(r, 20));
  const u = new URL(opened[0]);
  assert.equal(u.hostname, '127.0.0.1');
  const page = await (await fetch(u)).text();
  assert.match(page, /class="v-live web"/); assert.match(page, /connect-src 'self'/); assert.match(page, new RegExp(`/events\\?t=${u.searchParams.get('t')}`));
  assert.doesNotMatch(page, /acquireVsCodeApi\(\)/);
  assert.equal((await fetch(`${u.origin}/?t=faux`)).status, 403);
  const http = require('http'); // Host d'une autre origine (DNS rebinding) refusé
  const st = await new Promise((ok) => http.get({ host: '127.0.0.1', port: u.port, path: u.pathname + u.search, headers: { host: 'evil.test:' + u.port } }, (res) => { res.resume(); ok(res.statusCode); }));
  assert.equal(st, 403);
  const ac = new AbortController(), res = await fetch(`${u.origin}/events?t=${u.searchParams.get('t')}`, { signal: ac.signal });
  const { value } = await res.body.getReader().read();
  assert.match(Buffer.from(value).toString(), /^data: \{"project":/);
  ac.abort();
  // Éditeur de skills depuis le navigateur : JSON + jeton exigés, réponses dans la réponse HTTP, actions VS Code refusées.
  const act = (m, t = u.searchParams.get('t'), type = 'application/json') => fetch(`${u.origin}/act?t=${t}`, { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(m) });
  assert.equal((await act({ edit: 'perso' }, 'faux')).status, 403);
  assert.equal((await act({ edit: 'perso' }, undefined, 'text/plain')).status, 415);
  const [ed] = await (await act({ edit: 'perso' })).json();
  assert.equal(ed.editor.name, 'perso'); assert.match(ed.editor.body, /Corps perso/);
  const n = panels.length;
  const r = await (await act({ save: { name: 'web-skill', description: 'depuis le navigateur', cat: 'dev', prio: 2, mode: 'auto', keywords: '', body: 'Corps web' } })).json();
  assert.equal(r[0].editor.name, 'web-skill'); assert.match(r[1].toast, /Écrit/);
  assert.match(fs.readFileSync(path.join(cwd, '.claude', 'skills', 'web-skill', 'SKILL.md'), 'utf8'), /Corps web/);
  assert.equal(panels.length, n, 'aucun panneau VS Code ouvert');
  assert.deepEqual(await (await act('terminal')).json(), []);
  assert.deepEqual(await (await act({ raw: 'perso' })).json(), []);
  assert.deepEqual((await (await act({ test: { prompt: 'x' }, raw: 'perso', chat: 'codex' })).json()).map((x) => Object.keys(x)), [['tested']]); // clé passagère ignorée
  // Réponse à un agent depuis le navigateur (liste blanche 'reply')
  assert.equal((await act({ reply: { to: 'claude-a', text: 'oui' } })).status, 200);
  // Écriture asynchrone (par le serveur en place, ou directe s'il est injoignable) : on attend qu'elle arrive.
  let got = [];
  for (let i = 0; i < 50 && !got.length; i++) { got = require('../src/mailbox').read(home, 'claude-a', cwd); if (!got.length) await new Promise((r) => setTimeout(r, 100)); }
  assert.deepEqual(got.map((m) => [m.from, m.text]), [['humain', 'oui']]);
  ctx.subscriptions.forEach((x) => x.dispose?.());
});

test('turnNotifier : leads seulement, pas au 1er chargement, dédupliqué par tour, silencieux si focus', () => {
  const check = turnNotifier();
  const lead = (done, out = 10, req) => ({ sid: 's1', lead: true, description: 'lead', done, totals: { input: 100, output: out, cacheWrite: 0 }, ...(req !== undefined && { requests: req }) });
  const sub = (done) => ({ id: 'a1', sid: 'sub1', lead: false, description: 'sous-agent', done, totals: { input: 10, output: 5, cacheWrite: 0 } });
  // 1er chargement : aucune notification même si déjà fini et hors focus
  assert.deepEqual(check([lead(true), sub(false)], false), []);
  // Lead repart puis finit hors focus → 1 notification ; sous-agent ignoré
  assert.deepEqual(check([lead(false, 10), sub(false)], false), []);
  assert.deepEqual(check([lead(true, 20), sub(true)], false), ['lead']);
  // Même tour (y compris vacillement done false → true sans nouvelle activité) : dédupliqué
  assert.deepEqual(check([lead(true, 20)], false), []);
  assert.deepEqual(check([lead(false, 20)], false), []);
  assert.deepEqual(check([lead(true, 20)], false), []);
  // Nouveau tour (nouveaux tokens) : notifié de nouveau hors focus
  assert.deepEqual(check([lead(false, 20)], false), []);
  assert.deepEqual(check([lead(true, 45)], false), ['lead']);
  // Fenêtre avec focus : aucune notification
  assert.deepEqual(check([lead(false, 45)], true), []);
  assert.deepEqual(check([lead(true, 80)], true), []);
});

test('humanNotifier : pas au 1er chargement, nouveaux messages à humain dédupliqués', () => {
  const check = humanNotifier();
  const m1 = { t: '2026-01-01T10:00:00Z', from: 'claude-a', to: 'humain', text: 'ancien' };
  const m2 = { t: '2026-01-01T10:01:00Z', from: 'codex-b', to: 'humain', text: 'question ?' };
  const m3 = { t: '2026-01-01T10:02:00Z', from: 'humain', to: 'codex-b', text: 'réponse' };
  const m4 = { t: '2026-01-01T10:03:00Z', from: 'claude-a', to: 'codex-b', text: 'entre agents' };
  assert.deepEqual(check([m1]), []); // 1er chargement ignoré
  assert.deepEqual(check([m1, m2, m3, m4]).map((m) => m.text), ['question ?']);
  assert.deepEqual(check([m1, m2, m3, m4]), []); // dédupliqué
});
