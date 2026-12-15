const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { findAntigravitySessions, parseAntigravity, readSummaries } = require('../src/antigravity');
const mb = require('../src/mailbox');

const jl = (...l) => l.map((e) => JSON.stringify(e)).join('\n') + '\n';

test('antigravity: files décode TargetFile et ignore les lectures et chemins absents', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-agy-')), 's.jsonl');
  fs.writeFileSync(f, jl({ type: 'PLANNER_RESPONSE', tool_calls: [
    { name: 'write_to_file', args: { TargetFile: JSON.stringify('/a b') } },
    { name: 'multi_replace_file_content', args: { TargetFile: '/b' } },
    { name: 'edit', args: { Path: '/a b' } }, { name: 'view_file', args: { Path: '/c' } }, { name: 'write_file' },
  ] }));
  assert.deepEqual(parseAntigravity(f).files, ['/a b', '/b']);
});

test('antigravity: projet trouvé via conversation_summaries.db, transcript analysé, sous-agent rattaché', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-agy-'));
  const cwd = path.join(home, 'mon-projet');
  fs.mkdirSync(cwd, { recursive: true });
  const agy = path.join(home, '.gemini', 'antigravity');
  const idMain = '11111111-2222-3333-4444-555555555555';
  const idSub = '66666666-7777-8888-9999-aaaaaaaaaaaa';
  const idOther = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
  fs.mkdirSync(path.join(agy, 'brain', idMain, '.system_generated', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(agy, 'brain', idSub, '.system_generated', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(agy, 'brain', idOther, '.system_generated', 'logs'), { recursive: true });

  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(agy, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, workspace_uris text NOT NULL, status text NOT NULL DEFAULT "", parent_conversation_id text NOT NULL DEFAULT "", agent_name text NOT NULL DEFAULT "")');
  const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
  ins.run(idMain, JSON.stringify([pathToFileURL(cwd).href]), 'CASCADE_RUN_STATUS_IDLE', '', '');
  ins.run(idSub, JSON.stringify([pathToFileURL(cwd).href]), 'CASCADE_RUN_STATUS_RUNNING', idMain, 'Codebase Researcher');
  ins.run(idOther, JSON.stringify([pathToFileURL(path.join(home, 'autre')).href]), 'CASCADE_RUN_STATUS_IDLE', '', '');
  db.close();

  const mainFile = path.join(agy, 'brain', idMain, '.system_generated', 'logs', 'transcript.jsonl');
  fs.writeFileSync(mainFile, jl(
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-15T19:30:00Z', content: '<USER_REQUEST>\nsalut vigie\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-15T19:30:01Z', model: 'gemini-3-flash', input_tokens: 1000, cache_read_tokens: 500, output_tokens: 200,
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }] },
    { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-12-15T19:30:02Z', content: 'all green' },
    { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-15T19:30:03Z', model: 'gemini-3-flash', input_tokens: 400, cache_read_tokens: 1500, output_tokens: 100, content: 'C\'est bon !' },
    'ligne cassée',
  ));
  const subFile = path.join(agy, 'brain', idSub, '.system_generated', 'logs', 'transcript.jsonl');
  fs.writeFileSync(subFile, jl(
    { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-15T19:30:02Z', model: 'gemini-4-neon-high', input_tokens: 200, cache_read_tokens: 0, output_tokens: 50, tool_calls: [{ name: 'read_file', args: { Path: '"a.js"' } }] },
  ));
  fs.writeFileSync(path.join(agy, 'brain', idOther, '.system_generated', 'logs', 'transcript.jsonl'), jl(
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-15T19:30:00Z', content: 'autre projet' },
  ));

  const files = findAntigravitySessions(home, cwd, 60000);
  assert.strictEqual(files.length, 2);
  const s = parseAntigravity(mainFile);
  assert.strictEqual(s.kind, 'antigravity');
  assert.strictEqual(s.sessionId, idMain);
  assert.strictEqual(s.lastPrompt, 'salut vigie');
  assert.deepStrictEqual(s.totals, { input: 1400, output: 300, cacheRead: 2000, cacheWrite: 0 });
  assert.strictEqual(s.requests, 2);
  assert.strictEqual(s.context, 1900);
  assert.strictEqual(s.done, true);
  assert.strictEqual(s.priced, true);
  assert.ok(s.events.some((e) => e.tool === 'run_command' && e.detail === 'npm test'));
  const sub = parseAntigravity(subFile);
  assert.strictEqual(sub.parent, idMain);
  assert.strictEqual(sub.nickname, 'Codebase Researcher');
  assert.strictEqual(sub.done, false);
  assert.strictEqual(sub.leadEffort, 'high'); // suffixe du modèle
  assert.strictEqual(s.leadEffort, ''); // gemini-3-flash : pas de niveau
  assert.strictEqual(sub.priced, false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('antigravity: nouvelle conversation en mode WAL vue sans checkpoint (cache + repli sans node:sqlite)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-agy-wal-'));
  const cwd = path.join(home, 'mon-projet');
  fs.mkdirSync(cwd, { recursive: true });
  const agy = path.join(home, '.gemini', 'antigravity');
  const id1 = '11111111-2222-3333-4444-555555555555';
  const id2 = '22222222-3333-4444-5555-666666666666';
  for (const id of [id1, id2]) {
    fs.mkdirSync(path.join(agy, 'brain', id, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(agy, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), jl(
      { step_index: 0, type: 'USER_INPUT', created_at: new Date().toISOString(), content: 'salut' },
    ));
  }

  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(agy, 'conversation_summaries.db'));
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, workspace_uris text NOT NULL, status text NOT NULL DEFAULT "", parent_conversation_id text NOT NULL DEFAULT "", agent_name text NOT NULL DEFAULT "")');
    const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
    ins.run(id1, JSON.stringify([pathToFileURL(cwd).href]), 'CASCADE_RUN_STATUS_IDLE', '', '');

    assert.strictEqual(findAntigravitySessions(home, cwd, 60000).length, 1);
    assert.ok(readSummaries(agy, { noSqlite: true }).has(id1));

    // Nouvelle conversation écrite uniquement dans -wal (connexion toujours ouverte, pas de checkpoint).
    ins.run(id2, JSON.stringify([pathToFileURL(cwd).href]), 'CASCADE_RUN_STATUS_RUNNING', '', '');
    assert.strictEqual(findAntigravitySessions(home, cwd, 60000).length, 2);
    const rawMap = readSummaries(agy, { noSqlite: true });
    assert.ok(rawMap.has(id1));
    assert.ok(rawMap.has(id2));
  } finally {
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('antigravity: conversations de la CLI agy (~/.gemini/antigravity-cli) trouvées avec celles de l\'appli', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-agy-cli-'));
  const cwd = path.join(home, 'mon-projet');
  fs.mkdirSync(cwd, { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const ids = { antigravity: 'aaaaaaaa-2222-3333-4444-555555555555', 'antigravity-cli': 'bbbbbbbb-2222-3333-4444-555555555555' };
  try {
    for (const [root, id] of Object.entries(ids)) {
      const agy = path.join(home, '.gemini', root), logs = path.join(agy, 'brain', id, '.system_generated', 'logs');
      fs.mkdirSync(logs, { recursive: true });
      fs.writeFileSync(path.join(logs, 'transcript.jsonl'), jl({ step_index: 0, type: 'USER_INPUT', created_at: new Date().toISOString(), content: 'salut' }));
      const db = new DatabaseSync(path.join(agy, 'conversation_summaries.db'));
      db.exec('CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, workspace_uris text NOT NULL, status text NOT NULL DEFAULT "", parent_conversation_id text NOT NULL DEFAULT "", agent_name text NOT NULL DEFAULT "")');
      db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run(id, JSON.stringify([pathToFileURL(cwd).href]), '', '', '');
      db.close();
    }
    const files = findAntigravitySessions(home, cwd, 60000);
    assert.deepStrictEqual(files.map((f) => f.includes('antigravity-cli')).sort(), [false, true]);
    assert.strictEqual(parseAntigravity(files.find((f) => f.includes('antigravity-cli'))).sessionId, ids['antigravity-cli']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('antigravity MCP: ~/.gemini/config/mcp_config.json créé ou initialisé si vide, réglages gardés', () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'vigie-agy-mcp-'));
  fs.mkdirSync(path.join(h, '.gemini', 'config'), { recursive: true });
  const f = path.join(h, '.gemini', 'config', 'mcp_config.json');
  fs.writeFileSync(f, ''); // fichier vide existant
  assert.ok(mb.install(h).includes('~/.gemini/config/mcp_config.json'));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).mcpServers.vigie, {
    url: 'http://127.0.0.1:47321/mcp',
    headers: { Authorization: `Bearer ${mb.token(h)}` },
  });
  assert.deepStrictEqual(mb.install(h), []); // idempotent
  assert.ok(mb.remove(h).includes('serveur MCP retiré de ~/.gemini/config/mcp_config.json'));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')), {});
  fs.rmSync(h, { recursive: true, force: true });
});
