// Règle commune d'intégration : un agent = une entrée ici. Vigie en tire le suivi en direct (find/parse, dossier surveillé),
// les boutons Chat/Terminal (chat, cli) et la messagerie MCP « vigie » (mcp : fichier de config de l'agent).
// Ajouter un agent : son parseur dans src/<kind>.js, puis une entrée ici ; rien d'autre à toucher. Messagerie seule (pas de sessions à lire) : une entrée avec kind, label et mcp suffit.
const path = require('path');
const { parseSession, findSessions } = require('./transcript');
const { parseCodex, findCodexSessions, lastWrite } = require('./codex');
const { parseGemini, findGeminiSessions } = require('./gemini');
const { parseAntigravity, findAntigravitySessions, lastWrite: lastWriteAgy } = require('./antigravity');

// mtime (facultatif) : dernière écriture d'une session quand le mtime du fichier ment (fichier gardé ouvert).
// rules : fichier d'instructions global de l'agent où Vigie tient ses consignes (bloc entre marqueurs), pour les agents qui ignorent celles du MCP.
// mcp.json : objet mis dans mcpServers.vigie d'un fichier JSON ; mcp.toml : bloc entre marqueurs ; create : fichier créé s'il manque (dossier de l'agent présent).
module.exports = [
  { kind: 'claude', label: 'Claude', parse: parseSession,
    find: (h, cwd, within) => findSessions(path.join(h, '.claude', 'projects'), cwd, within), // dossier surveillé à part (par projet)
    mcp: { file: '.claude.json', json: (url, tk) => ({ type: 'http', url, headers: { Authorization: `Bearer ${tk}` } }) } }, // écrit par Claude Code : jamais créé
  { kind: 'codex', label: 'Codex', parse: parseCodex, find: findCodexSessions, mtime: lastWrite, watch: '.codex/sessions',
    cli: 'codex', chat: { ext: 'openai.chatgpt', command: 'chatgpt.openSidebar' }, rules: '.codex/AGENTS.md',
    mcp: { file: '.codex/config.toml', create: true, toml: (url, tk) => `[mcp_servers.vigie]\nurl = "${url}"\nhttp_headers = { "Authorization" = "Bearer ${tk}" }\n# codex exec annule les appels MCP qui demandent une validation : les outils de messagerie sont pré-autorisés.\ndefault_tools_approval_mode = "approve"\n` } },
  { kind: 'gemini', label: 'Gemini', parse: parseGemini, find: findGeminiSessions, watch: '.gemini/tmp',
    cli: 'gemini', chat: { ext: 'google.geminicodeassist', command: 'cloudcode.gemini.chatView.focus' }, rules: '.gemini/GEMINI.md',
    // Gemini CLI et Code Assist lisent ~/.gemini/settings.json ; httpUrl = transport HTTP streamable.
    mcp: { file: '.gemini/settings.json', create: true, json: (url, tk) => ({ httpUrl: url, headers: { Authorization: `Bearer ${tk}` } }) } },
  { kind: 'antigravity', label: 'Antigravity', parse: parseAntigravity, find: findAntigravitySessions, mtime: lastWriteAgy, watch: ['.gemini/antigravity/brain', '.gemini/antigravity-cli/brain'], // appli puis CLI agy
    cli: 'agy', rules: '.gemini/GEMINI.md',
    // Antigravity lit ~/.gemini/config/mcp_config.json ; url = transport HTTP streamable.
    mcp: { file: '.gemini/config/mcp_config.json', create: true, json: (url, tk) => ({ url, headers: { Authorization: `Bearer ${tk}` } }) },
    // agy -p refuse tout outil MCP non autorisé (pas de question possible) : règle limitée aux outils Vigie.
    allow: { file: '.gemini/antigravity-cli/settings.json', rule: 'mcp(vigie/*)' } },
];
