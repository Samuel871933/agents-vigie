const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { capPerAgent, dropCleared, parseSession, mergeSessions, findSessions, findLatestSession, latestCwd, listSkills } = require('../src/transcript');

const proj = path.join(__dirname, 'fixtures', 'proj');

// Lien de fichier : Windows sans mode développeur le refuse (EPERM) → test sauté, pas en échec.
function fileLink(t, target, p) {
  try { fs.symlinkSync(target, p); return true; } catch (e) { if (e.code !== 'EPERM') throw e; t.skip('liens de fichiers interdits sur ce Windows'); return false; }
}

test('files : chemins complets par agent, 50 dernières écritures distinctes', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-files-')), sub = path.join(d, 's', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const msg = (...content) => JSON.stringify({ type: 'assistant', message: { content } });
  const call = (name, file_path) => ({ type: 'tool_use', name, input: { file_path } });
  const long = '/p/' + 'a'.repeat(150) + '.js', file = path.join(d, 's.jsonl');
  fs.writeFileSync(file, msg(call('Write', long), call('MultiEdit', '/b'), call('Edit', long), call('Read', '/c'),
    { type: 'tool_use', name: 'NotebookEdit', input: { notebook_path: '/n.ipynb' } }));
  fs.writeFileSync(path.join(sub, 'agent-k.jsonl'), msg(...Array.from({ length: 51 }, (_, i) => call('Write', '/' + i))));
  const m = mergeSessions([parseSession(file)]);
  assert.deepEqual(m.agents[0].files, ['/n.ipynb', long, '/b']);
  assert.deepEqual(m.agents[1].files, Array.from({ length: 50 }, (_, i) => '/' + (50 - i)));
  assert.equal(m.events.find((e) => e.tool === 'Edit').detail, long.slice(0, 140));
});

test('fixture: dédoublonnage, ligne malformée, sous-agent', () => {
  const s = parseSession(path.join(proj, 's1.jsonl'));
  assert.equal(s.sessionId, 's1');
  assert.equal(s.requests, 3); // m1 compté une fois
  assert.deepEqual(s.totals, { input: 18, output: 8, cacheRead: 103, cacheWrite: 24 });
  assert.deepEqual(s.byModel['claude-a'], { input: 10, output: 5, cacheRead: 100, cacheWrite: 20 });
  assert.equal(s.agents.length, 1);
  assert.equal(s.agents[0].description, 'sub task');
  assert.equal(s.agents[0].totals.input, 7);
  assert.ok(s.agents[0].models.length && s.agents[0].mtime > 0);
  assert.deepEqual(s.skills.sort(), ['bar', 'foo']);
  assert.equal(s.todos.length, 1);
  assert.deepEqual(s.boot.map((b) => b.command), ['Loading ponytail mode...']); // hook SessionStart
  assert.ok(s.events.some((e) => e.tool === 'Skill' && e.agent === 'lead'));
  assert.ok(s.events.some((e) => e.agent === 'sub task'));
  assert.equal(typeof s.context, 'number');
});

test('listSkills: projet, utilisateur, plugin (dernière version)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-h-'));
  const mk = (d) => { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'SKILL.md'), '---\n---'); };
  mk(path.join(home, '.claude', 'skills', 'u1'));
  mk(path.join(home, '.claude', 'plugins', 'cache', 'm', 'pl', '1.0.0', 'skills', 'old'));
  mk(path.join(home, '.claude', 'plugins', 'cache', 'm', 'pl', '2.0.0', 'skills', 'p1'));
  mk(path.join(home, 'w', '.claude', 'skills', 'w1'));
  mk(path.join(home, '.claude', 'plugins', 'cache', 'm', 'off', '1.0.0', 'skills', 'x'));
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"enabledPlugins":{"off@m":false}}');
  const names = listSkills(home, path.join(home, 'w')).map((k) => k.name).sort();
  assert.deepEqual(names, ['pl:p1', 'u1', 'w1']);
});

test('findLatestSession', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-'));
  fs.mkdirSync(path.join(root, '-a-b'));
  fs.writeFileSync(path.join(root, '-a-b', 'x.jsonl'), '');
  assert.equal(findLatestSession(root, '/a/b'), path.join(root, '-a-b', 'x.jsonl'));
  assert.equal(findLatestSession(root, '/nope'), null);
});

const real = path.join(os.homedir(), '.claude', 'projects');
test('smoke: dernier transcript réel', (t) => {
  let files = [];
  try {
    for (const d of fs.readdirSync(real)) for (const n of fs.readdirSync(path.join(real, d)))
      if (n.endsWith('.jsonl')) files.push(path.join(real, d, n));
  } catch { return t.skip('pas de ~/.claude/projects'); }
  if (!files.length) return t.skip('aucun transcript');
  files = files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  const s = parseSession(files[0]);
  for (const v of Object.values(s.totals)) assert.equal(typeof v, 'number');
});

test('skills routées (hook + prompt de sous-agent) et tokens estimés par événement', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-r-'));
  const L = (f, rows) => fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n'));
  const tag = (n) => `<skill name="${n}" source="vigie-routing">\n${'x'.repeat(70)}\n</skill>`;
  L(path.join(dir, 's.jsonl'), [
    { type: 'attachment', attachment: { type: 'hook_additional_context', content: [`Skills chargées :\n${tag('api')}`] } },
    { type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'foo' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Launching skill: foo' }] } },
    { type: 'user', isMeta: true, sourceToolUseID: 't1', message: { content: [{ type: 'text', text: 'y'.repeat(350) }] } },
  ]);
  fs.mkdirSync(path.join(dir, 's', 'subagents'), { recursive: true });
  L(path.join(dir, 's', 'subagents', 'agent-z.jsonl'), [{ type: 'user', message: { content: `fais ça\n\n${tag('ui')}` } }]);
  const s = parseSession(path.join(dir, 's.jsonl'));
  assert.deepEqual(s.leadSkills.sort(), ['api', 'foo']);
  assert.deepEqual(s.agents[0].skills, ['ui']);
  const foo = s.events.find((e) => e.detail === 'foo'), api = s.events.find((e) => e.detail === 'api');
  assert.ok(foo.tok > 100, `tok foo ${foo.tok}`); // entrée + résultat + contenu chargé (≈ 390 car.)
  assert.equal(api.via, 'routeur');
  assert.ok(api.tok > 20);
});

test('done : tour terminé, en cours (outil), interrompu', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-d-'));
  const run = (rows) => { const f = path.join(dir, `${Math.random()}.jsonl`); fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n')); return parseSession(f).done; };
  const ask = { type: 'user', message: { content: 'go' } };
  const tool = { type: 'assistant', message: { id: 'a', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } };
  const res = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } };
  const end = { type: 'assistant', message: { id: 'b', stop_reason: 'end_turn', content: [{ type: 'text', text: 'fini' }] } };
  assert.equal(run([ask]), false);
  assert.equal(run([ask, tool, res]), false);
  assert.equal(run([ask, tool, res, end, { type: 'system' }]), true);
  assert.equal(run([ask, tool, { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }]), true);
  const hb = { type: 'assistant', message: { id: 'h', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'h1', name: 'SubagentHandback', input: {} }] } };
  assert.equal(run([ask, hb, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'h1', content: 'ok' }] } }]), true);
});

test('prompts (lead + sous-agent) et image comptée au forfait', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-p-'));
  const L = (f, rows) => fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n'));
  L(path.join(dir, 's.jsonl'), [
    { type: 'user', message: { content: 'regarde la capture' } },
    { type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.png' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { data: 'A'.repeat(400000) } }] }] } },
  ]);
  fs.mkdirSync(path.join(dir, 's', 'subagents'), { recursive: true });
  L(path.join(dir, 's', 'subagents', 'agent-z.jsonl'), [{ type: 'user', message: { content: 'consigne du sous-agent' } }]);
  const s = parseSession(path.join(dir, 's.jsonl'));
  const pr = s.events.filter((e) => e.tool === 'prompt').map((e) => e.detail).sort();
  assert.deepEqual(pr, ['consigne du sous-agent', 'regarde la capture']);
  const read = s.events.find((e) => e.tool === 'Read');
  assert.ok(read.tok > 1000 && read.tok < 3000, `image ${read.tok}`);
});

test('tarifs des anciens modèles', () => {
  const { cost } = require('../src/pricing');
  const u = { input_tokens: 1e6, output_tokens: 0 };
  assert.equal(cost('claude-opus-4-1-20250805', u), 15);
  assert.equal(cost('claude-opus-4-20250514', u), 15);
  assert.equal(cost('claude-opus-4-5-20251101', u), 5);
  assert.equal(cost('claude-3-5-haiku-20241022', u), 0.8);
  assert.equal(cost('claude-haiku-4-5', u), 1);
});

test('transcript abîmé : ligne null, blocs null, pas de plantage', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-'));
  const f = path.join(d, 'x.jsonl');
  fs.writeFileSync(f, ['null', '42', JSON.stringify({ type: 'user', message: { content: [null, { type: 'text', text: 'salut' }] } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm', model: 'claude-a', content: [null], usage: { input_tokens: 1, output_tokens: 1 } } })].join('\n'));
  const s = parseSession(f);
  assert.equal(s.requests, 1);
});

test('sous-agents : lien cassé ignoré, aid + skill portés par les événements', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-'));
  const f = path.join(d, 's.jsonl'), sub = path.join(d, 's', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'go' } }));
  if (!fileLink(t, path.join(d, 'absent.jsonl'), path.join(sub, 'agent-ko.jsonl'))) return;
  fs.writeFileSync(path.join(sub, 'agent-abc.jsonl'), JSON.stringify({ type: 'assistant', timestamp: '2026-01-01T00:00:01Z',
    message: { id: 'm1', model: 'claude-a', usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'u1', name: 'Skill', input: { skill: 'ponytail' } }] } }));
  fs.writeFileSync(path.join(sub, 'agent-abc.meta.json'), JSON.stringify({ description: 'Explore' }));
  const s = parseSession(f);
  assert.deepEqual(s.agents.map((a) => a.id), ['abc']);
  assert.ok(s.skills.includes('ponytail'));
  const e = s.events.find((x) => x.tool === 'Skill');
  assert.equal(e.detail, 'ponytail'); assert.equal(e.agent, 'Explore'); assert.equal(e.aid, 'abc');
});

test('arbre des agents + conversations parallèles réunies', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-'));
  const J = (f, rows) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n')); };
  const spawn = (id, ts, n) => ({ type: 'assistant', timestamp: ts, message: { id: 'm' + id, model: 'claude-a', usage: { input_tokens: n, output_tokens: 0 }, stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id, name: 'Agent', input: { description: 'x', prompt: 'p' } }] } });
  // Session A : lead → chef (lancé par u1) → soldat (lancé par u2, depuis le chef) ; un orphelin sans meta → rattaché au lead.
  J(path.join(d, 'A.jsonl'), [{ type: 'user', sessionId: 'A', timestamp: '2026-01-01T00:00:00Z', message: { content: 'go A' } }, spawn('u1', '2026-01-01T00:00:01Z', 10)]);
  J(path.join(d, 'A', 'subagents', 'agent-chef.jsonl'), [spawn('u2', '2026-01-01T00:00:02Z', 3)]);
  fs.writeFileSync(path.join(d, 'A', 'subagents', 'agent-chef.meta.json'), JSON.stringify({ description: 'chef', toolUseId: 'u1' }));
  J(path.join(d, 'A', 'subagents', 'agent-sold.jsonl'), [spawn('u9', '2026-01-01T00:00:03Z', 2)]);
  fs.writeFileSync(path.join(d, 'A', 'subagents', 'agent-sold.meta.json'), JSON.stringify({ description: 'soldat', toolUseId: 'u2' }));
  J(path.join(d, 'A', 'subagents', 'agent-orph.jsonl'), [spawn('u8', '2026-01-01T00:00:04Z', 1)]);
  const a = parseSession(path.join(d, 'A.jsonl'));
  assert.deepEqual(Object.fromEntries(a.agents.map((x) => [x.id, x.parent])), { chef: 'lead', orph: 'lead', sold: 'chef' });
  // Seule : un lead « lead » + arbre en profondeur d'abord.
  const one = mergeSessions([{ ...a, mtime: 1 }]);
  assert.deepEqual(one.agents.map((x) => `${x.id}:${x.depth}`), ['lead:0', 'chef:1', 'sold:2', 'orph:1']);
  assert.equal(one.agents[0].totals.input, 10);
  assert.ok(one.events.every((e) => e.aid));
  // Session B démarrée avant A : lead 1 ; la plus récemment active (A) donne le dernier prompt.
  J(path.join(d, 'B.jsonl'), [{ type: 'user', sessionId: 'B', timestamp: '2025-12-31T00:00:00Z', message: { content: 'go B' } }, spawn('v1', '2025-12-31T00:00:01Z', 5)]);
  const m = mergeSessions([{ ...a, mtime: 2 }, { ...parseSession(path.join(d, 'B.jsonl')), mtime: 1 }]);
  assert.deepEqual(m.agents.filter((x) => x.lead).map((x) => [x.id, x.description]), [['lead:B', 'lead 1'], ['lead:A', 'lead 2']]);
  assert.equal(m.agents.find((x) => x.id === 'chef').parent, 'lead:A');
  assert.equal(m.totals.input, 21); assert.equal(m.sessions, 2); assert.equal(m.lastPrompt, 'go A');
  // findSessions : la plus récente toujours, les autres si récentes.
  fs.utimesSync(path.join(d, 'B.jsonl'), new Date(0), new Date(0));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-')); fs.renameSync(d, path.join(root, '-p'));
  assert.deepEqual(findSessions(root, '/p', 60000).map((f) => path.basename(f)), ['A.jsonl']);
});

test('limites via /usage : fenêtres renseignées seulement, format status line', () => {
  const { fromOauth } = require('../src/usage');
  assert.deepEqual(fromOauth({ five_hour: { utilization: 58, resets_at: '2026-12-10T13:19:59Z' }, seven_day: { utilization: 2, resets_at: 'x' }, seven_day_opus: null, tangelo: null }),
    { five_hour: { used_percentage: 58, resets_at: '2026-12-10T13:19:59Z' }, seven_day: { used_percentage: 2, resets_at: 'x' } });
  assert.equal(fromOauth({ a: null }), null);
  assert.equal(fromOauth(null), null);
});

test('listSkills : un SKILL.md de projet en lien hors du dossier des skills est ignoré', (t) => {
  const w = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-ln-'));
  fs.writeFileSync(path.join(w, 'secret'), 'TOP SECRET');
  for (const n of ['ok', 'piege']) fs.mkdirSync(path.join(w, 'proj/.claude/skills', n), { recursive: true });
  fs.writeFileSync(path.join(w, 'proj/.claude/skills/ok/SKILL.md'), '---\nname: ok\n---\n');
  if (!fileLink(t, path.join(w, 'secret'), path.join(w, 'proj/.claude/skills/piege/SKILL.md'))) return;
  const names = listSkills(path.join(w, 'home'), path.join(w, 'proj')).map((k) => k.name);
  fs.rmSync(w, { recursive: true });
  assert.deepEqual(names, ['ok']);
});

test('capPerAgent : plafond par agent, un agent discret garde son historique', () => {
  const evs = [...Array(150).fill({ aid: 'a' }), { aid: 'b' }, ...Array(5).fill({})];
  const out = capPerAgent(evs, 100);
  assert.equal(out.filter((e) => e.aid === 'a').length, 100);
  assert.equal(out.filter((e) => e.aid === 'b').length, 1);
  assert.equal(out.filter((e) => !e.aid).length, 5);
});

test('dropCleared: /clear masque la conversation remplacée, pas les parallèles', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-clear-'));
  const f = path.join(dir, 'new.jsonl');
  fs.writeFileSync(f, [
    { type: 'user', sessionId: 'new', timestamp: '2026-12-10T14:18:16.671Z', message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>' } },
    { type: 'user', sessionId: 'new', timestamp: '2026-12-10T14:18:20.000Z', message: { role: 'user', content: 'reprend' } },
  ].map((e) => JSON.stringify(e)).join('\n'));
  const neu = { ...parseSession(f), mtime: Date.parse('2026-12-10T14:19:00Z') };
  assert.strictEqual(neu.cleared, '2026-12-10T14:18:16.671Z');
  const old = { sessionId: 'old', mtime: Date.parse('2026-12-10T14:18:16.763Z') };
  const other = { sessionId: 'other', mtime: Date.parse('2026-12-10T14:15:00Z') };
  assert.deepStrictEqual(dropCleared([old, neu, other]).map((s) => s.sessionId), ['new', 'other']);
  fs.rmSync(dir, { recursive: true });
});

test('latestCwd : premier cwd de la conversation la plus récente, null si trop vieille', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-lc-'));
  fs.mkdirSync(path.join(root, '-a')); fs.mkdirSync(path.join(root, '-b'));
  fs.writeFileSync(path.join(root, '-a', 'x.jsonl'), '{"cwd":"/a"}\n');
  fs.writeFileSync(path.join(root, '-b', 'y.jsonl'), '{"type":"x"}\n{"cwd":"/b \\"q\\""}\n{"cwd":"/b/sub"}\n');
  const old = (Date.now() - 3600000) / 1000; fs.utimesSync(path.join(root, '-a', 'x.jsonl'), old, old);
  assert.equal(latestCwd(root, 60000), '/b "q"');
  fs.utimesSync(path.join(root, '-b', 'y.jsonl'), old, old);
  assert.equal(latestCwd(root, 60000), null);
  assert.equal(latestCwd(path.join(root, 'absent'), 60000), null);
});

test('effort : la dernière requête API journalisée (Claude) et turn_context (Codex) arrivent sur la carte lead', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-eff-')), f = path.join(dir, 's.jsonl');
  fs.writeFileSync(f, [
    { type: 'api-request-blob', sessionId: 's', message: { output_config: { effort: 'high' } } },
    { type: 'api-request-blob', sessionId: 's', message: { output_config: { effort: 'medium' } } },
    { type: 'assistant', sessionId: 's', timestamp: '2026-12-10T14:18:20.000Z', message: { id: 'm1', model: 'claude-x', stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 }, content: [] } },
  ].map((e) => JSON.stringify(e)).join('\n'));
  const s = parseSession(f);
  assert.strictEqual(s.leadEffort, 'medium');
  const { parseCodex } = require('../src/codex'), cf = path.join(dir, 'c.jsonl');
  fs.writeFileSync(cf, [JSON.stringify({ timestamp: '1', type: 'session_meta', payload: { id: 'c' } }), JSON.stringify({ timestamp: '2', type: 'turn_context', payload: { model: 'gpt-x', effort: 'low' } })].join('\n'));
  const m = mergeSessions([{ ...s, mtime: 1 }, { ...parseCodex(cf), mtime: 2 }]);
  assert.deepEqual(m.agents.filter((a) => a.lead).map((a) => a.effort).sort(), ['low', 'medium']);
});
