const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findCodexSessions, parseCodex } = require('../src/codex');
const { mergeSessions } = require('../src/transcript');

const line = (timestamp, type, payload) => JSON.stringify({ timestamp, type, payload });
const tc = (t, i, c, o, last) => line(t, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: i, cached_input_tokens: c, cache_write_input_tokens: 0, output_tokens: o, total_tokens: i + o }, last_token_usage: { input_tokens: last } } });
const rollout = (cwd, id) => [
  line('2026-01-01T10:00:00Z', 'session_meta', { id, timestamp: '2026-01-01T10:00:00Z', cwd }),
  line('2026-01-01T10:00:01Z', 'turn_context', { model: 'gpt-x', effort: 'low' }),
  line('2026-01-01T10:00:01Z', 'event_msg', { type: 'task_started' }),
  line('2026-01-01T10:00:02Z', 'event_msg', { type: 'user_message', message: 'fais le truc' }),
  'pas du json',
  line('2026-01-01T10:00:03Z', 'response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls -la"}', call_id: 'c1' }),
  line('2026-01-01T10:00:04Z', 'response_item', { type: 'function_call_output', call_id: 'c1', output: 'x'.repeat(70) }),
  tc('2026-01-01T10:00:04Z', 1000, 400, 50, 1000),
  line('2026-01-01T10:00:05Z', 'event_msg', { type: 'agent_message', message: 'fini' }),
  tc('2026-01-01T10:00:06Z', 2200, 1500, 120, 1200), // cumulatif : seul le dernier compte
  line('2026-01-01T10:00:07Z', 'event_msg', { type: 'task_complete' }),
].join('\n');

test('codex: files du sous-agent, apply_patch brut et arguments JSON', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-cx-')), f = path.join(d, 'kid.jsonl');
  fs.writeFileSync(f, [
    line('1', 'session_meta', { id: 'kid', parent_thread_id: 'p' }),
    line('2', 'response_item', { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\r\n*** Add File: src/a b.js\r\n+x\r\n*** Delete File: old.js\r\n*** End Patch' }),
    line('3', 'response_item', { type: 'function_call', name: 'edit_file', arguments: { path: 'src/c.js' } }),
    line('4', 'response_item', { type: 'function_call', name: 'apply_patch', arguments: JSON.stringify({ patch: '*** Update File: src/a b.js\n@@\n-x\n+y' }) }),
  ].join('\n'));
  const parent = path.join(d, 'p.jsonl');
  fs.writeFileSync(parent, rollout('/p', 'p'));
  assert.deepEqual(mergeSessions([parseCodex(parent), parseCodex(f)]).agents.map((a) => a.files), [[], ['src/a b.js', 'src/c.js', 'old.js']]);
});

test('codex: filtrage par cwd, totaux cumulatifs, modèle, outil, done', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-cx-'));
  const d = path.join(home, '.codex', 'sessions', '2026', '01', '01');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'rollout-a.jsonl'), rollout('/p/a', 'sa'));
  fs.writeFileSync(path.join(d, 'rollout-b.jsonl'), rollout('/p/b', 'sb'));
  fs.writeFileSync(path.join(d, 'rollout-c.jsonl'), 'illisible');
  const found = findCodexSessions(home, '/p/a', 60000);
  assert.deepEqual(found, [path.join(d, 'rollout-a.jsonl')]);
  assert.deepEqual(findCodexSessions(home, '/p/a', 0), []); // trop ancien pour la fenêtre
  const s = parseCodex(found[0]);
  assert.equal(s.sessionId, 'sa');
  assert.deepEqual(s.totals, { input: 700, output: 120, cacheRead: 1500, cacheWrite: 0 });
  assert.deepEqual(s.leadModels, ['gpt-x']);
  assert.equal(s.priced, false); // modèle inconnu
  assert.equal(s.lastPrompt, 'fais le truc');
  assert.equal(s.context, 1200);
  assert.equal(s.done, true);
  const ev = s.events.find((e) => e.tool === 'exec_command');
  assert.equal(ev.detail, 'ls -la');
  assert.ok(ev.tok >= 20); // sa sortie est comptée
  assert.ok(s.events.some((e) => e.tool === 'prompt') && s.events.some((e) => e.tool === 'texte'));
  assert.deepEqual(parseCodex(path.join(home, 'absent.jsonl')).totals, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test('mergeSessions: Claude + Codex nommés lead et codex', () => {
  const base = { totals: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, byModel: {}, agents: [], skills: [], leadSkills: [], leadModels: [], leadCost: 0, boot: [], todos: [], requests: 1, context: 0, lastPrompt: '', done: true, cost: 0, priced: true, origin: {}, events: [] };
  const m = mergeSessions([{ ...base, sessionId: 'c', start: '1', mtime: 1 }, { ...base, kind: 'codex', sessionId: 'x', start: '2', mtime: 2 }]);
  assert.deepEqual(m.agents.map((a) => a.description), ['lead', 'codex']);
  assert.equal(m.sessionId, 'c'); // l'invite principal reste celui de Claude
  assert.equal(m.totals.input, 2);
});

test('codex: un sous-agent (fork) est rangé sous son parent, pas en conversation', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-cxsub-'));
  const child = [line('2026-01-01T10:01:00Z', 'session_meta', { id: 'kid', parent_thread_id: 'sa', agent_nickname: 'Dalton', cwd: '/p/a' }),
    rollout('/p/a', 'sa')].join('\n'); // le fork recopie l'historique du parent, sa session_meta comprise
  fs.writeFileSync(path.join(d, 'p.jsonl'), rollout('/p/a', 'sa'));
  fs.writeFileSync(path.join(d, 'k.jsonl'), child);
  const k = parseCodex(path.join(d, 'k.jsonl'));
  assert.equal(k.sessionId, 'kid');
  const m = mergeSessions([{ ...parseCodex(path.join(d, 'p.jsonl')), mtime: 1 }, { ...k, mtime: 2 }]);
  assert.deepEqual(m.agents.map((a) => [a.description, a.depth, a.parent]), [['codex', 0, undefined], ['Dalton', 1, 'lead:sa']]);
  assert.equal(m.requests, 4);
});

test('codex: rollout gardé ouvert (mtime figé, Windows) : actif selon l\'heure de sa dernière ligne', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-cx-'));
  const d = path.join(home, '.codex', 'sessions', '2026', '01', '01');
  fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, 'rollout-open.jsonl'), old = new Date(Date.now() - 3600000);
  fs.writeFileSync(f, [line(old.toISOString(), 'session_meta', { id: 'so', cwd: '/p/o' }), line(new Date().toISOString(), 'event_msg', { type: 'task_started' })].join('\n'));
  fs.utimesSync(f, old, old);
  assert.deepEqual(findCodexSessions(home, '/p/o', 60000), [f]);
  fs.writeFileSync(f, line(old.toISOString(), 'session_meta', { id: 'so', cwd: '/p/o' })); // dernière ligne ancienne aussi
  fs.utimesSync(f, old, old);
  assert.deepEqual(findCodexSessions(home, '/p/o', 60000), []);
});

test('codex: FileChange (apply_patch appelé depuis exec) fait foi, chemins complets', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-cx-')), f = path.join(d, 'r.jsonl');
  fs.writeFileSync(f, [
    line('1', 'session_meta', { id: 'r' }),
    line('2', 'response_item', { type: 'custom_tool_call', name: 'exec', input: 'text(await tools.apply_patch("*** Begin Patch\\n*** Add File: a.txt\\n+x\\n*** End Patch"))' }),
    line('3', 'event_msg', { type: 'item_completed', item: { type: 'FileChange', status: 'completed', changes: { 'C:\\p\\a.txt': { type: 'add' } } } }),
    line('4', 'event_msg', { type: 'item_completed', item: { type: 'FileChange', status: 'failed', changes: { 'C:\\p\\refus.txt': { type: 'add' } } } }),
  ].join('\n'));
  assert.deepEqual(parseCodex(f).files, ['C:\\p\\a.txt']);
});

test('codex: quotas de l\'abonnement (rate_limits) au format de la status line, portés par la carte', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-cx-')), f = path.join(d, 'rl.jsonl');
  const rl = (t, p) => line(t, 'event_msg', { type: 'token_count', info: null, rate_limits: { primary: { used_percent: p, window_minutes: 300, resets_at: 1797384232 }, secondary: { used_percent: 1, window_minutes: 10080, resets_at: 1797971032 } } });
  fs.writeFileSync(f, [line('2026-01-01T10:00:00Z', 'session_meta', { id: 'rl' }), rl('2026-01-01T10:00:01Z', 3), rl('2026-01-01T10:00:02Z', 7),
    line('2026-01-01T10:00:03Z', 'event_msg', { type: 'token_count', rate_limits: {} })].join('\n'));
  const s = parseCodex(f);
  assert.deepStrictEqual(s.limits, { at: Date.parse('2026-01-01T10:00:02Z'), five_hour: { used_percentage: 7, resets_at: 1797384232 }, seven_day: { used_percentage: 1, resets_at: 1797971032 } });
  assert.strictEqual(s.requests, 0); // relevé sans usage : pas une requête
  const m = mergeSessions([{ ...s, mtime: 1 }]);
  assert.strictEqual(m.agents[0].kind, 'codex');
  assert.strictEqual(m.agents[0].limits.five_hour.used_percentage, 7);
});
