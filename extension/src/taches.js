// Tâches partagées entre agents et passage de relais (docs/conception-relais-taches.md).
// État complet dans ~/.claude/vigie/taches.json, réécrit de façon atomique à chaque changement. Tout est synchrone :
// deux appels du serveur ne peuvent pas s'entrelacer, la prise d'une tâche a un seul gagnant.
// shortcut: une tâche posée depuis le panneau d'une autre fenêtre VS Code écrit sans passer par le serveur ; une course
// avec un agent à la même milliseconde perdrait une écriture. Passer par le serveur HTTP si cela arrive en vrai.
const fs = require('fs');
const path = require('path');
const skillfile = require('./skillfile');

const MAX = 300, HIST = 30;
const file = (home) => path.join(home, '.claude', 'vigie', 'taches.json');
const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
const ETATS = ['a_faire', 'offerte', 'en_cours', 'bloquee', 'faite'];

// strict (écritures) : un fichier illisible n'est jamais pris pour une liste vide, sinon la prochaine écriture effacerait tout.
function load(home, strict) {
  let raw;
  try { raw = fs.readFileSync(file(home), 'utf8'); } catch { return { n: 0, list: [] }; }
  try { const s = JSON.parse(raw); if (s && Array.isArray(s.list)) return { n: Number(s.n) || 0, list: s.list }; } catch { /* illisible */ }
  if (strict) throw new Error(`${file(home)} est illisible : corrige-le ou supprime-le (rien n'a été écrit).`);
  return { n: 0, list: [] };
}
function save(home, s) {
  // Au-delà de MAX : les tâches faites les plus anciennes partent ; une tâche ouverte n'est jamais supprimée.
  while (s.list.length > MAX) { const i = s.list.findIndex((t) => t.etat === 'faite'); if (i < 0) throw new Error(`Plus de ${MAX} tâches ouvertes : finis-en avant d'en créer.`); s.list.splice(i, 1); }
  fs.mkdirSync(path.dirname(file(home)), { recursive: true });
  skillfile.atomic(file(home), JSON.stringify(s));
}

// Entrées du réseau (non fiables) : textes bornés, listes bornées.
const txt = (v, k, max, need) => {
  if (v === undefined || v === null || v === '') { if (need) throw new Error(`« ${k} » est obligatoire.`); return ''; }
  if (typeof v !== 'string' || v.length > max) throw new Error(`« ${k} » : texte de ${max} caractères au plus.`);
  return v.trim();
};
// Nom d'agent : lettres, chiffres, . _ - seulement (il entre dans une commande shell proposée à l'agent pilote).
const who = (v, k) => { const s = txt(v, k, 64, true); if (!/^[\p{L}\p{N}._-]+$/u.test(s) || s === 'tous') throw new Error(`« ${k} » : nom d'agent attendu (lettres, chiffres, . _ -).`); return s; };
const proj = (v) => { if (typeof v !== 'string' || !path.isAbsolute(v.trim())) throw new Error('« projet » : chemin absolu du dossier de travail attendu.'); return path.resolve(v.trim()); };
const list = (v, k, max, each) => { if (v === undefined || v === null) return []; if (!Array.isArray(v) || v.length > max) throw new Error(`« ${k} » : liste de ${max} éléments au plus.`); return v.map(each); };
const files = (v) => list(v, 'fichiers', 50, (f) => txt(f, 'fichiers', 300, true));
const ids = (v) => list(v, 'depend_de', 20, (n) => { if (!Number.isInteger(n) || n < 1) throw new Error('« depend_de » : numéros de tâche attendus.'); return n; });

const same = (t, p) => norm(t.projet) === norm(p);
function get(s, id, p) {
  const t = s.list.find((x) => x.id === Number(id));
  if (!t || !same(t, p)) throw new Error(`Tâche #${id} introuvable dans ce projet. Appelle « taches » pour voir la liste.`);
  return t;
}
const log = (t, qui, quoi) => { t.maj = new Date().toISOString(); t.hist = [...(t.hist || []), { t: t.maj, qui, quoi }].slice(-HIST); };

// Fichiers annoncés en commun avec d'autres tâches en cours du projet (clé : / partout, casse ignorée sous Windows).
const fkey = (p, f) => norm(path.resolve(p, f)).replace(/\\/g, '/');
function overlaps(s, t) {
  const mine = new Set(t.fichiers.map((f) => fkey(t.projet, f)));
  return s.list.filter((x) => x !== t && x.etat === 'en_cours' && same(x, t.projet))
    .map((x) => ({ id: x.id, tenant: x.tenant, fichiers: x.fichiers.filter((f) => mine.has(fkey(x.projet, f))) })).filter((x) => x.fichiers.length);
}
const warn = (o) => (o.length ? ` ⚠ Fichiers aussi annoncés par d'autres tâches en cours : ${o.map((x) => `#${x.id} (${x.tenant}) ${x.fichiers.join(', ')}`).join(' ; ')}. Coordonne-toi avec eux avant d'éditer.` : '');

// Commande pour réveiller un agent qui n'écoute pas, d'après le préfixe de son nom (consigne 3 des instructions MCP).
function wake(a, id, p) {
  if (/[`$"]/.test(p)) p = '<chemin du projet>'; // jamais de caractère interprété par le shell dans la commande proposée
  const task = `Tu es ${a} (nom Vigie). Prends la tâche #${id} de Vigie avec l'outil « tache_prendre » (moi: ${a}, projet: ${p}), lis son détail et son brief avec « taches », fais ce qu'ils demandent, puis termine par « tache_finir » avec ton bilan, ou par « tache_relayer » si la tâche le demande ou si tu ne peux pas la finir. Ne lance aucun autre agent : passer le relais n'est pas lancer un agent, celui qui t'a lancé relancera le suivant.`;
  const k = a.split(/[-_ ]/)[0].toLowerCase();
  const cmd = k === 'codex' ? `codex exec --skip-git-repo-check -s workspace-write -c model_reasoning_effort=<effort> "${task}"`
    : k === 'claude' ? `claude --effort <effort> --permission-mode acceptEdits --allowedTools mcp__vigie -p "${task}"`
      : k === 'antigravity' || k === 'agy' ? `agy --effort <effort> --mode auto -p "${task}"`
        : k === 'gemini' ? `gemini --approval-mode auto_edit -p "${task}"` : '';
  return cmd ? ` S'il ne travaille pas en ce moment, lance-le dans le dossier du projet : ${cmd}` : ` S'il ne travaille pas en ce moment, lance-le en ligne de commande avec la tâche #${id} dans le prompt.`;
}

const show = (t) => ({ id: t.id, titre: t.titre, etat: t.etat, par: t.par, pour: t.pour || undefined, tenant: t.tenant || undefined, cede_par: t.cede || undefined,
  detail: t.detail || undefined, depend_de: t.depend_de.length ? t.depend_de : undefined, fichiers: t.fichiers.length ? t.fichiers : undefined,
  brief: t.brief || undefined, bilan: t.bilan || undefined, maj: t.maj });

// Chaque action renvoie { text, notes: [{ to, text }] } : les notes partent en messages (mailbox.send) et réveillent qui attend.
function creer(home, a) {
  const de = who(a.de, 'de'), p = proj(a.projet), s = load(home, true);
  const t = { id: ++s.n, projet: p, titre: txt(a.titre, 'titre', 200, true), detail: txt(a.detail, 'detail', 5000), par: de, pour: a.pour ? who(a.pour, 'pour') : '',
    tenant: '', etat: 'a_faire', depend_de: ids(a.depend_de), fichiers: files(a.fichiers), t: new Date().toISOString() };
  for (const d of t.depend_de) get(s, d, p);
  log(t, de, 'créée'); s.list.push(t); save(home, s);
  const notes = t.pour && t.pour !== de ? [{ to: t.pour, text: `Nouvelle tâche #${t.id} pour toi : ${t.titre}. Prends-la avec « tache_prendre ».` }] : [];
  return { text: `Tâche #${t.id} créée.${t.pour && t.pour !== de ? ` ${t.pour} est prévenu par message.` : ''}`, notes, wake: notes.length ? t.pour : '', id: t.id };
}

function prendre(home, a) {
  const moi = who(a.moi, 'moi'), p = proj(a.projet), s = load(home, true), t = get(s, a.id, p), notes = [];
  if (t.etat === 'faite') throw new Error(`Tâche #${t.id} déjà faite.`);
  const open = t.depend_de.filter((d) => s.list.find((x) => x.id === d)?.etat !== 'faite');
  if (open.length) throw new Error(`Tâche #${t.id} bloquée par ${open.map((d) => `#${d}`).join(', ')}, pas encore faite(s).`);
  // Tenue ou offerte à un autre : refus nommé, sauf forcer (l'ancien tenant est prévenu et ne peut plus agir dessus).
  const holder = t.etat === 'offerte' ? (moi === t.cede ? '' : t.pour !== moi ? t.pour : '') : t.tenant ? (t.tenant !== moi ? t.tenant : '') : t.pour && t.pour !== moi ? t.pour : '';
  if (holder && a.forcer !== true) throw new Error(`Tâche #${t.id} ${t.etat === 'offerte' ? 'offerte à' : t.tenant ? 'tenue par' : 'confiée à'} ${holder} (dernière action ${t.maj}). Écris-lui avec « envoyer », ou reprends-la avec forcer: true si elle est abandonnée.`);
  if (holder) notes.push({ to: holder, text: `${moi} a repris la tâche #${t.id} (${t.titre}). Tu ne la tiens plus : ne la modifie plus.` });
  const was = t.etat === 'offerte' && t.cede && t.cede !== moi ? t.cede : '';
  if (was) notes.push({ to: was, text: `${moi} a accepté ton relais de la tâche #${t.id} (${t.titre}).` });
  if (t.etat === 'offerte' && t.cede === moi && t.pour && t.pour !== moi) notes.push({ to: t.pour, text: `${moi} a retiré son relais de la tâche #${t.id} (${t.titre}) : ne la prends pas.` });
  t.tenant = moi; t.pour = moi; t.etat = 'en_cours'; t.cede = ''; delete t.bilan; // le bilan d'un blocage précédent ne vaut plus
  log(t, moi, holder ? `reprise de force à ${holder}` : 'prise'); save(home, s);
  return { text: `Tu tiens la tâche #${t.id}.${warn(overlaps(s, t))}\n${JSON.stringify(show(t))}`, notes };
}

function relayer(home, a) {
  const de = who(a.de, 'de'), to = who(a.a, 'a'), p = proj(a.projet), s = load(home, true);
  if (to === de) throw new Error('« a » : un autre agent que toi.');
  const brief = { fait: txt(a.fait, 'fait', 5000, true), reste: txt(a.reste, 'reste', 5000, true), verifs: txt(a.verifs, 'verifs', 5000) || undefined, pieges: txt(a.pieges, 'pieges', 5000) || undefined };
  let t;
  if (a.id !== undefined && a.id !== null && a.id !== '') {
    t = get(s, a.id, p);
    if (t.etat === 'faite') throw new Error(`Tâche #${t.id} déjà faite.`);
    const own = t.tenant ? t.tenant === de : t.etat === 'offerte' ? t.cede === de : !t.pour || t.pour === de || t.par === de;
    if (!own) throw new Error(`Tâche #${t.id} tenue par ${t.tenant || t.cede || t.pour} : seul son tenant peut la relayer.`);
  } else {
    t = { id: ++s.n, projet: p, titre: txt(a.titre, 'titre', 200, true), detail: '', par: de, depend_de: [], fichiers: [], t: new Date().toISOString() };
    s.list.push(t);
  }
  if (a.fichiers !== undefined) t.fichiers = files(a.fichiers);
  Object.assign(t, { brief, etat: 'offerte', cede: de, pour: to, tenant: '' }); delete t.bilan; log(t, de, `relais offert à ${to}`); save(home, s);
  const lines = [`Relais de ${de} : tâche #${t.id} (${t.titre}). Accepte-la avec « tache_prendre ».`, `Fait : ${brief.fait}`, `Reste : ${brief.reste}`, brief.verifs && `Vérifications : ${brief.verifs}`, brief.pieges && `Pièges : ${brief.pieges}`];
  return { text: `Relais de la tâche #${t.id} offert à ${to}, prévenu par message. Tant qu'il ne l'a pas prise, tu peux la reprendre avec « tache_prendre ».`, notes: [{ to, text: lines.filter(Boolean).join('\n') }], wake: to, id: t.id };
}

function finir(home, a) {
  const moi = who(a.moi, 'moi'), p = proj(a.projet), s = load(home, true), t = get(s, a.id, p);
  const etat = a.etat === undefined ? 'faite' : a.etat;
  if (etat !== 'faite' && etat !== 'bloquee') throw new Error('« etat » : « faite » ou « bloquee ».');
  if (t.tenant !== moi) throw new Error(`Tâche #${t.id} : seul son tenant (${t.tenant || 'personne'}) peut la finir. Prends-la d'abord.`);
  t.bilan = txt(a.bilan, 'bilan', 5000, true); t.etat = etat; if (etat === 'faite') t.tenant = '';
  log(t, moi, etat === 'faite' ? 'faite' : 'bloquée'); save(home, s);
  const notes = t.par !== moi ? [{ to: t.par, text: `Tâche #${t.id} (${t.titre}) ${etat === 'faite' ? 'faite' : 'bloquée'} par ${moi} : ${t.bilan}` }] : [];
  return { text: `Tâche #${t.id} ${etat === 'faite' ? 'faite' : 'marquée bloquée'}.${notes.length ? ` ${t.par} est prévenu.` : ''}`, notes };
}

function lister(home, a) {
  const p = proj(a.projet), pour = a.pour ? who(a.pour, 'pour') : '', etat = a.etat || '';
  if (etat && !ETATS.includes(etat)) throw new Error(`« etat » : ${ETATS.join(', ')}.`);
  return load(home).list.filter((t) => same(t, p) && (etat ? t.etat === etat : t.etat !== 'faite') && (!pour || t.pour === pour || t.tenant === pour)).map(show); // sans état : les tâches ouvertes (les faites gonfleraient le contexte de l'agent)
}

// Panneau : tâches du projet ouvert (dossier ou sous-dossier), les plus récentes d'abord.
// Lecture seule pour le panneau (rafraîchi souvent) : relu seulement si le fichier a changé (taille + date).
let memo = { k: '', s: null };
function cached(home) {
  let k = ''; try { const st = fs.statSync(file(home)); k = `${file(home)}:${st.size}:${st.mtimeMs}`; } catch { /* aucune tâche */ }
  if (k !== memo.k || !memo.s) memo = { k, s: load(home) };
  return memo.s;
}
function forProject(home, dir) {
  const d = norm(path.resolve(dir)), s = cached(home);
  const mine = s.list.filter((t) => norm(t.projet) === d || norm(t.projet).startsWith(d + path.sep)).sort((x, y) => (x.maj < y.maj ? 1 : -1));
  return [...mine.filter((t) => t.etat !== 'faite'), ...mine.filter((t) => t.etat === 'faite').slice(0, 10)] // toutes les ouvertes, les 10 dernières faites
    .map((t) => ({ ...t, hist: undefined, ov: t.etat === 'en_cours' ? overlaps(s, t).map((x) => `#${x.id} (${x.tenant})`) : [] }));
}

module.exports = { creer, prendre, relayer, finir, lister, forProject, overlaps, wake, load, ETATS };
