const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findGeminiSessions, parseGemini } = require('../src/gemini');

const jl = (...l) => l.map((e) => JSON.stringify(e)).join('\n') + '\n';

test('gemini: files conserve les écritures après rejeu', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-gem-')), 's.jsonl');
  fs.writeFileSync(f, jl({ id: 'g', type: 'gemini', toolCalls: [
    { name: 'write_file', args: { file_path: '/a' } }, { name: 'replace', args: { absolute_path: '/b' } },
    { name: 'edit', args: { path: '/a' } }, { name: 'read_file', args: { path: '/c' } },
  ] }, { id: 'x', type: 'gemini', toolCalls: [{ name: 'write_file', args: { path: '/d' } }] }, { $rewindTo: 'x' }));
  assert.deepEqual(parseGemini(f).files, ['/a', '/b']);
});

test('gemini: projet trouvé, journal rejoué, sessions vides marquées, sous-agent rattaché', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-gem-'));
  const cwd = '/x/mon-projet', chats = path.join(home, '.gemini', 'tmp', 'mon-projet', 'chats');
  fs.mkdirSync(path.join(chats, 'abcdef12-0000'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'projects.json'), JSON.stringify({ projects: { [cwd]: 'mon-projet' } }));
  const head = { sessionId: 'abcdef12-0000', projectHash: 'h', startTime: '2026-12-10T10:00:00Z', lastUpdated: '', kind: 'main' };
  const g1 = { id: 'g1', timestamp: '2026-12-10T10:00:02Z', type: 'gemini', content: 'Je lis.', model: 'gemini-3-flash-preview',
    tokens: { input: 1000, output: 100, cached: 400, thoughts: 50, total: 1150 }, toolCalls: [{ id: 't1', name: 'run_shell_command', args: { command: 'ls' }, status: 'executing' }] };
  const main = path.join(chats, 'session-2026-12-10T10-00-abcdef12.jsonl');
  fs.writeFileSync(main, jl(head,
    { id: 'u0', timestamp: '2026-12-10T10:00:00Z', type: 'user', content: [{ text: '<session_context>\nThis is the Gemini CLI.' }] },
    { id: 'u1', timestamp: '2026-12-10T10:00:01Z', type: 'user', content: [{ text: 'liste les fichiers' }] },
    g1,
    { ...g1, toolCalls: [{ ...g1.toolCalls[0], status: 'success', result: [{ functionResponse: { response: { output: 'a b c' } } }] }] }, // ré-écrit : le dernier gagne
    { id: 'u2', timestamp: '2026-12-10T10:00:03Z', type: 'user', content: 'annulé' },
    { $rewindTo: 'u2' },
    { $set: { lastUpdated: '2026-12-10T10:00:04Z' } },
    'pas du json'));
  fs.writeFileSync(path.join(chats, 'session-2026-12-10T10-01-a2a-serv.jsonl'), jl({ ...head, sessionId: 'a2a-server' },
    { id: 'c', timestamp: '2026-12-10T10:01:00Z', type: 'user', content: [{ text: '<session_context>\n…' }] }));
  const sub = path.join(chats, 'abcdef12-0000', 'sub1.jsonl');
  fs.writeFileSync(sub, jl({ ...head, sessionId: 'sub1', kind: 'subagent' }, { id: 's1', type: 'gemini', content: 'ok', model: 'gemini-3-flash-preview', tokens: { input: 10, output: 5 } }));

  const files = findGeminiSessions(home, cwd, 60000);
  assert.strictEqual(files.length, 3);
  const s = parseGemini(main);
  assert.strictEqual(s.kind, 'gemini');
  assert.strictEqual(s.sessionId, 'session-2026-12-10T10-00-abcdef12');
  assert.strictEqual(s.lastPrompt, 'liste les fichiers'); // u2 retiré par $rewindTo, contexte de démarrage ignoré
  assert.deepStrictEqual(s.totals, { input: 600, output: 150, cacheRead: 400, cacheWrite: 0 });
  assert.strictEqual(s.requests, 1);
  assert.strictEqual(s.context, 1000);
  assert.strictEqual(s.done, true); // outil terminé (status success) dans la copie la plus récente
  assert.ok(Math.abs(s.cost - (600 * 0.5 + 150 * 3 + 400 * 0.05) / 1e6) < 1e-12);
  assert.ok(s.events.some((e) => e.tool === 'run_shell_command' && e.detail === 'ls'));
  assert.strictEqual(parseGemini(files.find((f) => f.includes('a2a'))).empty, true);
  assert.strictEqual(parseGemini(sub).parent, s.sessionId);

  // Ancien format : un seul objet JSON avec messages[].
  const legacy = path.join(chats, 'session-old.json');
  fs.writeFileSync(legacy, JSON.stringify({ ...head, messages: [{ id: 'a', type: 'user', content: 'salut' }, { id: 'b', type: 'gemini', content: 'bonjour', model: 'x', tokens: { input: 3, output: 2 } }] }, null, 2));
  const l = parseGemini(legacy);
  assert.strictEqual(l.lastPrompt, 'salut');
  assert.strictEqual(l.priced, false); // modèle inconnu
  fs.rmSync(home, { recursive: true });
});
