const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const mb = require('../src/mailbox');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-mb-'));
const call = (home, name, args) => mb.rpc(home, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

test('port : une version plus récente le récupère, égale ou plus ancienne non', async () => {
  const h = tmp(), P = 47398;
  const a = mb.serve(h, P);
  await new Promise((r) => a.listen(P, '127.0.0.1', r));
  let ceded = false; a.on('ceded', () => { ceded = true; });
  assert.deepEqual(await mb.claim(h, P, mb.VERSION), { version: mb.VERSION, cede: false });
  assert.equal((await mb.claim(h, P, '0.0.1')).cede, false);
  assert.equal(ceded, false);
  assert.equal((await mb.claim(h, P, '99.0.0')).cede, true);
  assert.equal(ceded, true);
  const b = mb.serve(h, P);
  await new Promise((r, j) => { b.on('error', j); b.listen(P, '127.0.0.1', r); });
  b.close();
  assert.deepEqual(await mb.claim(h, 47397), { cede: false, version: null }); // personne sur le port
});

test('remote : une autre fenêtre écrit par le serveur en place (tâche, message qui réveille), erreurs remontées', async () => {
  const h = tmp(), P = 47396, pr = path.join(h, 'proj');
  const a = mb.serve(h, P);
  await new Promise((r) => a.listen(P, '127.0.0.1', r));
  const woke = mb.wait(h, 'codex-x', pr, 5);
  assert.match(await mb.remote(h, 'envoyer', { de: 'humain', a: 'codex-x', message: 'go', projet: pr }, P), /codex-x attendait/);
  assert.equal((await woke)[0].text, 'go');
  assert.match(await mb.remote(h, 'tache_creer', { de: 'humain', projet: pr, titre: 'Relire' }, P), /#1/);
  await assert.rejects(mb.remote(h, 'tache_creer', { de: 'humain', projet: pr, titre: '' }, P), /titre/);
  a.close();
  await assert.rejects(mb.remote(h, 'qui', {}, 47395), /ne répond pas/); // personne sur le port
});

test('attendre : un deuxième agent au même nom dans le même projet est refusé, ailleurs non', async () => {
  const h = tmp(), pr = path.join(h, 'p');
  const first = mb.wait(h, 'claude-a', pr, 1);
  assert.throws(() => mb.wait(h, 'claude-a', pr, 1), /même nom|nom « claude-a »/);
  const other = mb.wait(h, 'claude-a', path.join(h, 'q'), 1); // autre projet : permis
  await Promise.all([first, other]);
  await mb.wait(h, 'claude-a', pr, 1); // l'attente précédente finie : de nouveau permis
});

test('consignes : bloc dans AGENTS.md / GEMINI.md, contenu gardé, une seule fois, retiré à la désinstallation', () => {
  const h = tmp();
  fs.mkdirSync(path.join(h, '.codex')); fs.mkdirSync(path.join(h, '.gemini'));
  const agents = path.join(h, '.codex', 'AGENTS.md'), gemini = path.join(h, '.gemini', 'GEMINI.md');
  fs.writeFileSync(agents, '# Mes règles\n- tout en français\n');
  mb.install(h); mb.install(h);
  const a = fs.readFileSync(agents, 'utf8'), g = fs.readFileSync(gemini, 'utf8');
  assert.ok(a.startsWith('# Mes règles\n- tout en français\n'));
  for (const s of [a, g]) { assert.equal(s.split('<!-- >>> vigie -->').length, 2); assert.match(s, /codex exec/); }
  mb.remove(h);
  assert.equal(fs.readFileSync(agents, 'utf8'), '# Mes règles\n- tout en français\n');
  assert.equal(fs.readFileSync(gemini, 'utf8'), '');
});

test('envoyer / lire : curseur par lecteur, diffusion, pas ses propres messages', () => {
  const h = tmp();
  mb.send(h, 'claude-a', 'codex-b', 'salut');
  mb.send(h, 'claude-a', 'tous', 'à tous');
  mb.send(h, 'codex-b', 'claude-a', 'réponse');
  assert.deepEqual(mb.read(h, 'codex-b').map((m) => m.text), ['salut', 'à tous']);
  assert.deepEqual(mb.read(h, 'codex-b'), []);
  assert.deepEqual(mb.read(h, 'claude-a').map((m) => m.text), ['réponse']);
  mb.send(h, 'claude-a', 'codex-b', 'suite');
  assert.deepEqual(mb.read(h, 'codex-b').map((m) => m.text), ['suite']);
  assert.deepEqual(mb.who(h).map((x) => x.nom).sort(), ['claude-a', 'codex-b']);
  assert.equal(mb.recent(h, 2).length, 2);
});

test('validation : noms et texte rejetés', () => {
  const h = tmp();
  for (const a of [[1, 'b', 't'], ['', 'b', 't'], ['a', ' ', 't'], ['x'.repeat(65), 'b', 't'], ['a', 'b', ''], ['a', 'b', 'x'.repeat(20001)], ['a', 'b', {}], ['tous', 'b', 't']])
    assert.throws(() => mb.send(h, ...a), a.join());
  assert.throws(() => mb.read(h, null));
  assert.ok(!fs.existsSync(mb.box(h)));
  assert.equal(call(h, 'envoyer', { de: 'a' }).result.isError, true);
});

test('JSON-RPC : initialize, tools/list, tools/call, notification, inconnu', () => {
  const h = tmp();
  const i = mb.rpc(h, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(i.result.protocolVersion, '2024-11-05');
  assert.equal(i.result.serverInfo.name, 'vigie');
  assert.match(i.result.instructions, /codex exec/);
  assert.deepEqual(mb.rpc(h, { jsonrpc: '2.0', id: 2, method: 'tools/list' }).result.tools.map((t) => t.name), ['envoyer', 'lire', 'attendre', 'taches', 'tache_creer', 'tache_prendre', 'tache_relayer', 'tache_finir', 'qui']);
  assert.match(call(h, 'envoyer', { de: 'a', a: 'b', message: 'x' }).result.content[0].text, /^Message envoyé. b n'est pas en écoute.*appelle « attendre »/);
  assert.equal(JSON.parse(call(h, 'lire', { moi: 'b' }).result.content[0].text)[0].text, 'x');
  assert.equal(mb.rpc(h, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(mb.rpc(h, { jsonrpc: '2.0', id: 3, method: 'nope' }).error.code, -32601);
});

test('install / remove : ~/.claude.json et ~/.codex/config.toml, idempotent, contenu gardé', () => {
  const h = tmp();
  fs.mkdirSync(path.join(h, '.codex'));
  fs.writeFileSync(path.join(h, '.claude.json'), JSON.stringify({ numStartups: 3, mcpServers: { autre: { type: 'stdio', command: 'x' } } }));
  fs.writeFileSync(path.join(h, '.codex', 'config.toml'), 'model = "gpt"\n[mcp_servers.x]\ncommand = "y"\n');
  assert.equal(mb.install(h).length, 3); // + consignes ~/.codex/AGENTS.md
  assert.deepEqual(mb.install(h), []);
  const cj = JSON.parse(fs.readFileSync(path.join(h, '.claude.json'), 'utf8')), tk = mb.token(h);
  assert.equal(cj.mcpServers.vigie.headers.Authorization, `Bearer ${tk}`);
  assert.equal(cj.mcpServers.autre.command, 'x');
  const toml = fs.readFileSync(path.join(h, '.codex', 'config.toml'), 'utf8');
  assert.ok(toml.includes('[mcp_servers.vigie]\nurl = "http://127.0.0.1:47321/mcp"\nhttp_headers = { "Authorization" = "Bearer ' + tk + '" }'));
  assert.ok(toml.includes('default_tools_approval_mode = "approve"')); // sinon codex exec annule les appels
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(h, '.claude', 'vigie', 'mcp-token')).mode & 0o777, 0o600);
  assert.equal(mb.remove(h).length, 3);
  assert.deepEqual(mb.remove(h), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h, '.claude.json'), 'utf8')), { numStartups: 3, mcpServers: { autre: { type: 'stdio', command: 'x' } } });
  assert.equal(fs.readFileSync(path.join(h, '.codex', 'config.toml'), 'utf8'), 'model = "gpt"\n[mcp_servers.x]\ncommand = "y"\n');
});

test('install : fichier illisible jamais réécrit, pas de ~/.codex sans Codex', () => {
  const h = tmp();
  fs.writeFileSync(path.join(h, '.claude.json'), '{ pas du json');
  assert.deepEqual(mb.install(h), []);
  assert.equal(fs.readFileSync(path.join(h, '.claude.json'), 'utf8'), '{ pas du json');
  assert.ok(!fs.existsSync(path.join(h, '.codex')));
});

test('serveur HTTP : jeton et Host exigés, POST /mcp, GET 405', async (t) => {
  const h = tmp(), tk = mb.token(h), s = mb.serve(h, 47399), PORT = 47399;
  await new Promise((r, j) => { s.on('error', j); s.listen(PORT, '127.0.0.1', r); });
  t.after(() => s.close());
  const req = (method, headers, body) => new Promise((r) => {
    const q = http.request({ host: '127.0.0.1', port: PORT, path: '/mcp', method, headers }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => r({ s: res.statusCode, d })); });
    q.end(body);
  });
  const ok = { authorization: `Bearer ${tk}`, 'content-type': 'application/json' };
  assert.equal((await req('POST', {}, '{}')).s, 403);
  assert.equal((await req('POST', { authorization: 'Bearer faux' }, '{}')).s, 403);
  assert.equal((await req('POST', { ...ok, host: 'evil.example:47399' }, '{}')).s, 403);
  assert.equal((await req('GET', ok)).s, 405);
  assert.equal((await req('POST', ok, '{"jsonrpc":"2.0","method":"notifications/initialized"}')).s, 202);
  assert.equal((await req('POST', ok, 'pas json')).s, 400);
  const r = await req('POST', ok, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
  assert.equal(r.s, 200);
  assert.equal(JSON.parse(r.d).result.tools.length, 9);
});

test('rotate : garde les 1000 derniers, un curseur ne fait pas relire ni sauter de message', () => {
  const home = tmp();
  for (let i = 0; i < 1003; i++) mb.send(home, 'a', 'b', `m${i}`);
  assert.equal(mb.read(home, 'b').length, 1003);
  mb.rotate(home);
  assert.equal(mb.recent(home, 5000).length, 1000);
  mb.send(home, 'a', 'b', 'nouveau');
  assert.deepEqual(mb.read(home, 'b').map((m) => m.text), ['nouveau']);
});

test('install / remove : ~/.gemini/settings.json créé si Gemini est là, réglages gardés', () => {
  const h = tmp();
  assert.deepEqual(mb.install(h), []); // ni ~/.gemini ni ~/.codex : rien créé
  assert.ok(!fs.existsSync(path.join(h, '.gemini')));
  fs.mkdirSync(path.join(h, '.gemini'));
  assert.deepEqual(mb.install(h), ['~/.gemini/GEMINI.md', '~/.gemini/settings.json']);
  const f = path.join(h, '.gemini', 'settings.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')).mcpServers.vigie, { httpUrl: 'http://127.0.0.1:47321/mcp', headers: { Authorization: `Bearer ${mb.token(h)}` } });
  fs.writeFileSync(f, JSON.stringify({ theme: 'x', mcpServers: { vigie: { command: 'autre' } } }));
  mb.install(h);
  assert.deepEqual(mb.remove(h), ['consignes retirées de ~/.gemini/GEMINI.md', 'serveur MCP retiré de ~/.gemini/settings.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { theme: 'x' });
  fs.writeFileSync(f, JSON.stringify({ mcpServers: { vigie: { command: 'autre' } } }));
  assert.deepEqual(mb.remove(h), []); // homonyme de l'utilisateur : gardé
});

test('projet : messages rangés par dossier, « tous » limité au projet', () => {
  const h = tmp();
  mb.send(h, 'claude-a', 'tous', 'x', '/p/alpha/');
  mb.send(h, 'claude-b', 'tous', 'y', '/p/beta');
  mb.send(h, 'codex-a', 'claude-a', 'z', '/p/alpha/sous');
  fs.appendFileSync(mb.box(h), JSON.stringify({ t: 't', from: 'claude-gamma', to: 'codex', text: 'ancien' }) + '\n');
  const all = mb.recent(h);
  assert.deepEqual(all.filter((m) => mb.inProject(m, '/p/alpha')).map((m) => m.text), ['x', 'z']);
  assert.deepEqual(all.filter((m) => mb.inProject(m, '/p/gamma')).map((m) => m.text), ['ancien']); // sans projet : d'après le nom
  assert.deepEqual(mb.read(h, 'codex-a', '/p/alpha').map((m) => m.text), ['x']);
  assert.deepEqual(mb.read(h, 'claude-a').map((m) => m.text), ['y', 'z']); // sans projet : tout « tous » reçu
  if (process.platform === 'win32') {
    mb.send(h, 'codex-w', 'tous', 'casse', 'C:\\Proj\\Demo');
    assert.deepEqual(mb.read(h, 'claude-w', 'c:\\proj\\demo').map((m) => m.text), ['casse']);
    assert.ok(mb.inProject({ from: 'codex-w', to: 'tous', project: 'C:\\Proj\\Demo' }, 'c:\\proj\\demo'));
  }
});

test('attendre : rend la main dès qu\'un message arrive, sinon après le délai, rien perdu si le client est parti', async () => {
  const h = tmp();
  const t0 = Date.now(), p = mb.wait(h, 'codex-a', '/p/alpha', 5);
  setTimeout(() => mb.send(h, 'claude-b', 'tous', 'autre projet', '/p/beta'), 10);
  setTimeout(() => mb.send(h, 'claude-a', 'codex-a', 'réponse', '/p/alpha'), 30);
  assert.deepEqual((await p).map((m) => m.text), ['réponse']);
  assert.ok(Date.now() - t0 < 2000);
  assert.deepEqual(await mb.wait(h, 'codex-a', '/p/alpha', 1), []); // rien : délai écoulé
  const gone = mb.wait(h, 'codex-a', '/p/alpha', 5, () => true);
  mb.send(h, 'claude-a', 'codex-a', 'gardé', '/p/alpha');
  assert.deepEqual(await gone, []);
  assert.deepEqual(mb.read(h, 'codex-a', '/p/alpha').map((m) => m.text), ['gardé']);
  const r = await mb.rpc(h, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'attendre', arguments: { moi: 'x', projet: '/p/alpha', secondes: 1 } } });
  assert.match(r.result.content[0].text, /Rappelle « attendre »/);
});

test('cloisonnement : un curseur par projet, projet relatif refusé, attente libérée à la coupure, attentes plafonnées', async () => {
  const h = tmp();
  mb.send(h, 'x', 'tous', 'pour A', '/p/a');
  mb.send(h, 'y', 'tous', 'pour B', '/p/b');
  assert.deepEqual(mb.read(h, 'claude', '/p/b').map((m) => m.text), ['pour B']);
  assert.deepEqual(mb.read(h, 'claude', '/p/a').map((m) => m.text), ['pour A']); // pas consommé par le « lire » de B
  assert.throws(() => mb.read(h, 'claude', 'relatif'), /chemin absolu/);
  assert.throws(() => mb.send(h, 'x', 'tous', 'm', 'relatif'), /chemin absolu/);
  mb.read(h, 'z', '/p/a'); // boîte vidée : l'attente bloque vraiment
  let cut; const t0 = Date.now(), p = mb.wait(h, 'z', '/p/a', 5, () => false, (f) => (cut = f));
  cut(); assert.deepEqual(await p, []); assert.ok(Date.now() - t0 < 1000);
  const idle = (n) => (mb.read(h, n, '/p/a'), n); // boîte vidée pour ce nom : l'attente bloque
  const many = Array.from({ length: 64 }, (_, i) => mb.wait(h, idle('z' + i), '/p/a', 1));
  assert.throws(() => mb.wait(h, idle('z64'), '/p/a', 1), /Trop d'attentes/);
  await Promise.all(many);
});

test('humain : message adressé à humain lisible, réponse reçue par l\'agent, consignes à jour sans outil en plus', () => {
  const h = tmp();
  mb.send(h, 'claude-a', 'humain', 'On garde le format v1 ?', '/p/a');
  const qs = mb.read(h, 'humain', '/p/a');
  assert.equal(qs.length, 1);
  assert.equal(qs[0].from, 'claude-a');
  assert.equal(qs[0].text, 'On garde le format v1 ?');
  mb.send(h, 'humain', 'claude-a', 'Oui, v1.', '/p/a');
  assert.deepEqual(mb.read(h, 'claude-a', '/p/a').map((m) => [m.from, m.text]), [['humain', 'Oui, v1.']]);
  const init = mb.rpc(h, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.match(init.result.instructions, /humain.*attendre/);
  assert.equal(mb.rpc(h, { jsonrpc: '2.0', id: 2, method: 'tools/list' }).result.tools.length, 9);
});

test('présence : envoyer dit si le destinataire attendait, qui filtre par projet, historique sans consommer', async () => {
  const h = tmp(), P = path.resolve('/p/alpha');
  const txt = async (name, args) => (await call(h, name, args)).result.content[0].text;
  assert.match(await txt('envoyer', { de: 'claude-a', a: 'codex-a', message: 'tu es là ?', projet: P }), /n'est pas en écoute/);
  mb.read(h, 'codex-a', P);
  const p = mb.wait(h, 'codex-a', P, 5);
  const r = await txt('envoyer', { de: 'claude-a', a: 'codex-a', message: 'go', projet: P });
  assert.match(r, /codex-a attendait : il a reçu le message/);
  assert.deepEqual((await p).map((m) => m.text), ['go']);
  // Juste après son « attendre », il reste en écoute (il va rappeler « attendre »).
  assert.match(await txt('envoyer', { de: 'claude-a', a: 'codex-a', message: 'suite', projet: P }), /est en écoute/);
  assert.doesNotMatch(await txt('envoyer', { de: 'claude-a', a: 'humain', message: 'question', projet: P }), /écoute/);
  mb.send(h, 'agy-b', 'tous', 'ailleurs', path.resolve('/p/beta'));
  const g = mb.wait(h, 'gem-c', P, 1); // attend sans avoir jamais écrit
  const q = JSON.parse(await txt('qui', { projet: P }));
  assert.deepEqual(q.map((x) => x.nom).sort(), ['claude-a', 'codex-a', 'gem-c', 'humain']);
  assert.equal(q.find((x) => x.nom === 'gem-c').en_ecoute, true);
  await g;
  assert.equal(q.find((x) => x.nom === 'codex-a').en_ecoute, true);
  assert.equal(q.find((x) => x.nom === 'claude-a').en_ecoute, false);
  assert.equal(JSON.parse(await txt('qui', {})).length, 4);
  const hist = JSON.parse(await txt('lire', { moi: 'claude-a', projet: P, historique: 2 }));
  assert.deepEqual(hist.map((m) => m.text), ['suite', 'question']); // les siens compris, autre projet exclu
  assert.deepEqual(mb.read(h, 'codex-a', P).map((m) => m.text), ['suite']); // historique n'a rien consommé
});

test('présence : un agent coupé pendant « attendre » n\'est plus en écoute ; historique sans messages d\'autres projets', async () => {
  const h = tmp(), P = path.resolve('/p/alpha');
  let cut; const p = mb.wait(h, 'codex-z', P, 5, () => true, (f) => { cut = f; });
  assert.equal(mb.who(h, P).find((x) => x.nom === 'codex-z').en_ecoute, true);
  cut(); cut(); // coupure (deux fois : done() idempotent)
  assert.deepEqual(await p, []);
  assert.equal(mb.who(h).find((x) => x.nom === 'codex-z')?.en_ecoute ?? false, false);
  mb.send(h, 'vieux', 'codex-z', 'ancien sans projet'); // nom sans rapport avec « alpha »
  mb.send(h, 'claude-a', 'codex-z', 'ici', P);
  assert.deepEqual(mb.read(h, 'codex-z', P, 10).map((m) => m.text), ['ici']);
});

test('install / remove : règle mcp(vigie/*) d\'agy ajoutée sans toucher aux autres, puis retirée', () => {
  const h = tmp(), f = path.join(h, '.gemini', 'antigravity-cli', 'settings.json');
  mb.install(h);
  assert.ok(!fs.existsSync(f)); // pas d'agy installé : rien créé
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ theme: 'x', permissions: { allow: ['read(*)'] } }));
  assert.ok(mb.install(h).includes('~/.gemini/antigravity-cli/settings.json'));
  assert.ok(!mb.install(h).includes('~/.gemini/antigravity-cli/settings.json')); // idempotent
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')).permissions.allow, ['read(*)', 'mcp(vigie/*)']);
  mb.remove(h);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { theme: 'x', permissions: { allow: ['read(*)'] } });
});

test('onListen : le panneau est prévenu au début et à la fin d\'une attente', async () => {
  const h = tmp(); let n = 0;
  mb.onListen(() => { n++; });
  const w = mb.wait(h, 'codex-l', path.resolve('/p/l'), 1);
  assert.equal(n, 1);
  await w;
  assert.equal(n, 2); // le 3e appel (fin du délai d'écoute) est différé et ne retient pas le processus
  mb.onListen(() => {});
});
