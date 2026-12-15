<p align="center">
  <img src="extension/media/icon.png" width="112" alt="">
</p>

<h1 align="center">Vigie</h1>

<p align="center">
  <b>Voir en direct ce que font et consomment tes agents Claude Code, Codex et Antigravity.</b><br>
  Tokens, arbre des agents, skills chargées, messagerie entre agents, et un routeur qui ne charge une skill que quand ton prompt en parle.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-e0895a?style=flat-square&labelColor=161a21" alt="Licence MIT"></a>
  <img src="https://img.shields.io/badge/VS%20Code-%E2%89%A5%201.90-e0895a?style=flat-square&labelColor=161a21" alt="VS Code 1.90 ou plus">
  <img src="https://img.shields.io/badge/donn%C3%A9es-locales-7bc47f?style=flat-square&labelColor=161a21" alt="Données lues en local">
</p>

<p align="center">
  <a href="#ce-que-montre-vigie">Fonctions</a> ·
  <a href="#messagerie-entre-agents">Messagerie</a> ·
  <a href="#routeur-de-skills">Routeur</a> ·
  <a href="#installer">Installer</a> ·
  <a href="#limites">Limites</a>
</p>

<p align="center"><img src="docs/demo.gif" width="100%" alt="Vigie : skills à gauche, agents Claude et Codex en direct avec leurs messages à droite"></p>

<p align="center"><sub>Démo générée par <code>node docs/demo/make-demo.js</code> sur un projet fictif.</sub></p>

Vigie lit les transcripts que Claude Code, Codex et Antigravity (appli ou CLI agy) écrivent déjà sur le disque (`~/.claude/projects/…`, `~/.codex/sessions/…`, `~/.gemini/antigravity*/brain/…`). Elle n'envoie rien ailleurs, à une exception près : pour afficher les limites de ton forfait, elle interroge l'API d'Anthropic avec la connexion que Claude Code a déjà (`~/.claude/.credentials.json`), comme le fait `/usage`.

Ce qu'elle modifie chez toi, au premier lancement :
- `~/.claude/settings.json` : sa status line (l'ancienne reste affichée, et si tu la retires Vigie ne la remet pas). Le routeur seulement si tu le demandes.
- `~/.claude.json`, `~/.codex/config.toml` et `~/.gemini/config/mcp_config.json` : le serveur MCP local de la messagerie (bloc entre marqueurs dans le fichier Codex). Le fichier Antigravity n'est créé que si `~/.gemini/config` existe. L'entrée que les versions ≤ 0.1.28 écrivaient dans `~/.gemini/settings.json` est retirée.

Tout est retiré par `Vigie: Retirer le routeur et la status line` ou à la désinstallation.

## Ce que montre Vigie

- **Skills** : l'arbre de toutes les skills installées.
  - En haut, ce qui est **toujours chargé** : les plugins dont un hook SessionStart injecte du texte, avec le coût en tokens par session.
  - En dessous, ce qui est chargé **à la demande**, rangé dans des catégories sur autant de niveaux que tu veux.
  - Les skills hors catégorie sont signalées, avec un bouton pour les faire classer par Claude.
- **En direct** : l'arbre des agents (conversations Claude Code, Codex et Antigravity du projet en parallèle, et leurs sous-agents), ce que chacun fait, son niveau d'effort (Claude, Codex, Antigravity), son coût, les skills qu'il a chargées, d'où vient le contexte, et les limites du forfait.
- **Messages** : les échanges entre agents par la messagerie Vigie ; la pastille « écoute » marque un agent en train d'attendre (« envoyer » lui suffit).
- **Navigateur** : `Vigie: Ouvrir le dashboard dans le navigateur` ouvre la même vue sur une seule page ; un clic sur un agent affiche son historique, un clic sur une skill (ou « + Nouvelle skill ») ouvre l'éditeur dans un tiroir (arbre et tiroir redimensionnables en glissant leur bordure, double-clic pour revenir à la largeur par défaut) : lecture, création, modification et test du routage. Les boutons propres à VS Code (chat, terminaux, SKILL.md brut) y sont masqués.
- **Chronologie** : un onglet par agent, avec ses outils et ses messages.
- **Éditeur de skill** : SKILL.md (nom, description, contenu), la catégorie, la priorité et le mode de routage, plus les fichiers joints de la skill (`references/`, `scripts/`…).

## Messagerie entre agents

Vigie fait tourner un petit serveur MCP local (`127.0.0.1:47321`, protégé par un jeton dans `~/.claude/vigie/`) et le déclare à Claude Code, Codex et Antigravity. Chaque agent y gagne quatre outils :

- `envoyer(de, a, message, projet)` : écrit à un agent nommé, à `tous` (les agents du même projet) ou à `humain` (notification VS Code avec un bouton Répondre) ; la réponse dit si le destinataire attendait et a reçu le message, ou s'il faut le lancer ;
- `lire(moi, projet, historique?)` : récupère ses nouveaux messages ; avec `historique: N`, relit les N derniers échanges du projet sans rien consommer (utile à un agent qui démarre) ;
- `attendre(moi, projet, secondes)` : attend une réponse et la renvoie dès qu'elle arrive (50 s au plus ; l'agent le rappelle tant qu'elle n'est pas venue) ;
- `qui(projet?)` : liste les agents (du projet) avec leur dernière activité et `en_ecoute` (en train d'attendre un message).

`projet` est le dossier de travail de l'agent : le panneau n'affiche que les messages du projet ouvert. Les anciens messages sans projet y apparaissent quand le nom de l'agent contient celui du dossier.

Exemple : « Demande à codex-mon-site une relecture de la page contact, puis attends sa réponse. » Claude envoie puis appelle `attendre`, Codex lit et répond, Claude reçoit la réponse aussitôt, Vigie affiche l'échange. Rien n'est poussé dans une conversation : un agent reçoit ses messages quand il appelle `lire` ou `attendre` (la réponse d'`envoyer` le lui rappelle).

**Brancher un autre agent** (Cursor, Cline, un agent maison, un LLM local avec client MCP…) : déclarez-lui le serveur MCP HTTP `http://127.0.0.1:47321/mcp` avec l'en-tête `Authorization: Bearer <contenu de ~/.claude/vigie/mcp-token>`. Pour que Vigie écrive cette config lui-même, ajoutez une entrée `{ kind, label, mcp }` dans `src/agents.js` (le suivi des sessions est facultatif). Un script sans client MCP peut aussi appeler l'outil directement :

```sh
curl -s http://127.0.0.1:47321/mcp -H "Authorization: Bearer $(cat ~/.claude/vigie/mcp-token)" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"envoyer","arguments":{"de":"script","a":"tous","message":"build OK","projet":"'"$PWD"'"}}}'
```

**Un agent lance les autres.** Les consignes MCP (reprises dans `~/.codex/AGENTS.md` et `~/.gemini/GEMINI.md`) donnent à l'agent sollicité les commandes pour lancer un autre CLI avec son propre niveau d'effort et le droit d'écrire dans le projet : `codex exec --skip-git-repo-check -s workspace-write`, `claude --permission-mode acceptEdits --allowedTools mcp__vigie -p`, `agy --mode auto -p` (en `-p`, `--mode accept-edits` crée des fichiers mais refuse d'en modifier un existant). En mode non interactif, Codex et Antigravity refusent d'office les outils MCP qu'ils ne peuvent pas faire valider : Vigie pré-autorise donc **ses seuls outils** (`default_tools_approval_mode = "approve"` dans le bloc `[mcp_servers.vigie]` de `~/.codex/config.toml`, règle `mcp(vigie/*)` dans `~/.gemini/antigravity-cli/settings.json`), retirés à la désinstallation.

**Tâches partagées et relais.** Cinq outils de plus : `tache_creer` pose une tâche (pour un agent, prévenu par message, ou libre), `tache_prendre` la prend (un seul gagnant ; refusé en nommant le tenant si un autre la tient, `forcer` seulement pour une tâche abandonnée), `tache_finir` la clôt avec un bilan envoyé à son créateur, `taches` liste celles du projet. `tache_relayer` passe le relais : l'agent qui ne peut pas finir (contexte presque plein, autre compétence) offre la tâche à un autre avec un brief (fait, reste, vérifications, pièges) ; le receveur l'accepte avec `tache_prendre`, et tant qu'il ne l'a pas fait le cédant peut la reprendre. Si le destinataire n'écoute pas, la réponse donne la commande CLI prête à lancer. Les fichiers annoncés par une tâche servent d'alerte : celui qui prend une tâche est prévenu si une autre en cours annonce les mêmes. Le panneau montre la carte **Tâches partagées** du projet, où tu peux aussi en poser une.

Les tâches sont dans `~/.claude/vigie/taches.json` (300 au plus, les plus anciennes faites partent d'abord). Les messages sont dans `~/.claude/vigie/mailbox.jsonl` (les 1 000 derniers sont gardés au-delà de 2 Mo). Ce qu'un agent écrit arrive tel quel dans le contexte d'un autre : ne branche dessus que des agents à qui tu fais confiance.

## Routeur de skills

Une skill en mode `routee` est masquée à Claude : elle ne coûte aucun token tant qu'elle ne sert pas. Un hook l'injecte quand un de ses mots-clés apparaît dans le prompt. Une skill en mode `auto` reste visible, et Claude décide seul de la charger.

La configuration est dans `~/.claude/vigie-routing.json`. Un fichier `.claude/vigie-routing.json` dans un projet la complète, et ses valeurs l'emportent :

```json
{
  "categories": { "web": "web & design", "web/seo": "SEO", "web/seo/local": "local & e-commerce" },
  "skills": { "seo-local": { "cat": "web/seo/local", "prio": 2, "mode": "routee", "keywords": ["fiche google", "seo local"] } }
}
```

Les `/` dans l'identifiant d'une catégorie créent les sous-niveaux de l'arbre. Le routeur injecte au plus 2 skills par prompt, et une seule par catégorie.

Pour l'installer : commande `Vigie: Installer le routeur de skills`.

## Installer

```sh
cd extension
npx @vscode/vsce package        # produit vigie-<version>.vsix
code --install-extension vigie-*.vsix
```

Pour développer : ouvrir `extension/` dans VS Code, puis `F5`.

Pour tout retirer de Claude Code : commande `Vigie: Retirer le routeur et la status line`. C'est aussi fait automatiquement quand on désinstalle l'extension. La status line d'avant est remise, les skills routées redeviennent visibles par Claude, et `~/.claude/vigie-routing.json` est gardé.

## Tests

```sh
cd extension && node --test
```

## Limites

- Le format des transcripts de Claude Code n'est pas une API publique. Tout le parsing est regroupé dans `src/transcript.js`.
- Pareil pour les rollouts de Codex (`src/codex.js`) et les sessions Antigravity (`src/antigravity.js`).
- Chaque agent suivi est une entrée de `src/agents.js` : où trouver ses sessions et comment les lire, son CLI et son extension VS Code (boutons Terminal / Chat), et son fichier de config pour la messagerie MCP. Ajouter un agent = écrire son parseur et ajouter une entrée, rien d'autre.
- Les coûts sont des équivalents au tarif de l'API, pas la facture d'un abonnement. Gemini 2.5 Pro et 2.5 Flash ne sont pas chiffrés (tarifs non vérifiés). Pour Codex et Antigravity, l'origine du contexte est estimée d'après la taille des textes.
- Seules les conversations actives dans les 10 dernières minutes sont affichées ; chaque agent garde ses 100 derniers événements.

## Licence

MIT, voir [LICENSE](LICENSE).
