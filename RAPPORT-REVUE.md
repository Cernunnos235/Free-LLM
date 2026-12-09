# Rapport — revue et corrections du Free-LLM Router

Date : 2026-12-09 · Périmètre : `router/` (source, tests, installateurs, doc)
Version examinée : 1.6.2 · MIT · zéro dépendance

## Méthode

- Relecture du cœur (`router.js`, `upstream.js`, `server.js`, `config.js`, `state.js`,
  `catalog.js`, `adapters/*`, `update.js`, `bin/free-llm.js`, `install/*`) et trois revues
  ciblées (routage, sécurité, qualité/installateurs).
- Aucun runtime Node sur la machine de travail : un Node 22.14.0 portable a été récupéré dans
  `/tmp` (archive vérifiée par `SHASUMS256.txt`) pour exécuter réellement la suite. Rien n'a
  été installé sur le système.
- Le dépôt n'est pas un dépôt git : pas d'historique, les modifications sont décrites par
  fichier.
- **Référence avant travaux : 112 tests, 0 échec.**
- **État après travaux : 131 tests, 131 OK, 0 échec, ~8 s.**
- Chaque nouveau test a été rejoué sur une copie où le correctif correspondant est annulé,
  pour vérifier qu'il échoue bien sans lui (voir § 3).

---

## 1. Premier cycle — les deux défauts les plus coûteux

### 1.1 Une déconnexion client ne pénalise plus un provider sain

**Avant.** Quand l'agent presse Esc (ou ferme l'onglet) pendant une réponse, `server.js`
abandonne le `AbortController`, l'erreur remontait dans le `catch` interne de `runChat` qui
enregistrait un échec `network` **avant** le test d'abandon du `catch` externe (lui-même
inatteignable, la branche relançant d'abord un `HttpError`). Le modèle sain partait en
cooldown (30 s → 15 min), la requête était comptée comme échouée, un 502 partait vers un
client déjà absent.

**Après** — `src/router.js:555-561` : test d'abandon en premier (`e.kind === 'aborted' ||
ctx.signal?.aborted`) → log `499 / client disconnected`, puis `return`, sans `recordFailure`.
`logRequest` (`:49-50`) ne compte plus les 499 dans les résultats du jour.

**Effet de bord traité** : ce `return` rend atteignables des écritures SSE sur un socket
mort ; un garde-fou `ctx.signal?.aborted` a été ajouté aux 10 sites de fin de flux
(`adapters/openai.js:37,65,86,101`, `anthropic.js:92,154`, `responses.js:134,205`,
`ollama.js:51,103`).

### 1.2 Les routes `/api/*` sans clé ne répondent plus aux navigateurs

**Avant.** `foreignOrigin()` ne rejetait que les origines non locales : une page servie depuis
un autre port `localhost` (serveur de dev, Jupyter, petite app locale) pouvait appeler
`/api/chat` sans la clé du router, donc consommer les clés et les quotas de l'utilisateur.

**Après** — `src/server.js:68-77` : nouveau prédicat `fromBrowser()` (déclenché par `Origin` ou
`Sec-Fetch-Site`), utilisé par le bypass Ollama (`:415`) et par le fast-path `GET /api/tags`
(`:406`). Les clients natifs n'envoient ni l'un ni l'autre : rien ne change pour eux.

### 1.3 Tests

`a client that hangs up mid-answer does not park the provider`, `the key-less /api/* routes are
for native clients, not for a browser page` (+ le marqueur `HANG` du provider simulé).

---

## 2. Deuxième cycle — flux amont, chaîne install/update, secrets

### 2.1 Un flux provider abandonné est fermé tout de suite (backlog n° 1)

**Avant.** `callChat` exposait `abort()` mais `runChat` ne gardait que `{events, headers}` :
après un timeout de premier token ou une réponse vide, le générateur était abandonné sans
`.return()`, `parseSse` ne faisait jamais `reader.cancel()`, et le `AbortController` + son
écouteur restaient vivants. La connexion ne se fermait qu'au timeout global de 300 s.

**Après.**

| Fichier | Ligne | Changement |
|:---|:---|:---|
| `src/upstream.js` | 227-232 | `abort()` fait `ctrl.abort()` **et** `cleanup()` : tuer la connexion et rendre les timers/écouteurs, même si le générateur n'a jamais démarré. |
| `src/upstream.js` | 352-359 | `parseSse` : `await reader.cancel()` avant `releaseLock()` — c'est l'annulation du corps, pas la libération du verrou, qui rend le socket. |
| `src/router.js` | 496-515 puis `finally` | Le flux amont est retenu (`upstream`, `it`) pour chaque sous-tentative ; un `finally` appelle `abort()` **puis** `await it.return()` sur tous les chemins (succès, échec, `continue`, `break`). |

**Pourquoi cet ordre** : `it.return()` seul attendrait la lecture en cours (jusqu'à 300 s) ;
abandonner d'abord débloque la lecture, `return()` termine immédiatement.

**Test** : `a provider stream abandoned after its headers is closed, not kept open` —
le provider simulé envoie ses en-têtes puis se tait (`STALL`) ; sans le correctif, sa
connexion reste ouverte (le test échoue avec « the abandoned provider stream must be closed
when the router moves on »). Le cas « pas d'en-tête du tout » n'aurait rien prouvé : c'est le
`connectTimeout` de `callChat` qui fermait déjà, ce que la première version du test a montré.

### 2.2 Install/update : somme de contrôle, extraction sûre, remplacement réversible

**Avant.** Node était téléchargé avec SHA-256 vérifié, puis le code du router était pris tel
quel : `tar -xzf` résolu depuis le `PATH`, aucune validation des chemins (un membre `../`
pouvait écrire hors du répertoire), aucune vérification d'intégrité, et `install.sh` faisait
`rm -rf "$APP"` **avant** le `mv` (aucun retour arrière possible).

**Après.**

| Fichier | Changement |
|:---|:---|
| `src/archive.js` (nouveau, 164 l.) | Lecteur/écrivain tar.gz sans dépendance ni `tar` externe : vérifie le checksum de chaque en-tête, gère les en-têtes pax (`path` long) et GNU (`longname`), refuse liens/données spéciales, résout chaque nom (`safeEntryPath` : pas d'absolu, pas de `..`, pas de NUL) et **vérifie que la destination reste sous le répertoire cible avant d'écrire quoi que ce soit**. Plus `sha256`, `digestFrom`, `verifyDigest`. |
| `src/update.js` | N'appelle plus `tar` : `extractTarGz()` en mémoire + `verifyDigest()` contre `FREE_LLM_ARCHIVE_SHA256` ou `<url>.sha256`, avant toute écriture. Digest manquant → avertissement ; `FREE_LLM_REQUIRE_CHECKSUM=1` → refus. Le swap `app → app.old → app` avec rollback existait déjà et est conservé. |
| `install/install.sh` | Vérifie la somme (env ou `.sha256`), refuse une archive dont un membre est absolu, contient `..`, ou est un lien, décompresse dans un répertoire neuf, **installe la nouvelle copie avant de supprimer l'ancienne** (`mv "$APP" "$APP.old.$$"` puis restauration si le `mv` échoue), et nettoie `$TMP` avant les `exec` (le trap `EXIT` ne tournait jamais). |
| `install/install.ps1` | Mêmes contrôles en PowerShell (`Get-FileHash`, `tar -tzf`, swap avec restauration). |

**Décision de conception à connaître** : un digest publié à côté de l'archive protège de la
corruption et d'un téléchargement substitué, pas d'une release compromise (l'attaquant
publierait les deux). Le contrôle vraiment fort est `FREE_LLM_ARCHIVE_SHA256`, obtenu par un
autre canal. C'est pourquoi l'absence de digest est un avertissement par défaut et un arrêt
avec `FREE_LLM_REQUIRE_CHECKSUM=1`, plutôt qu'un blocage qui casserait toutes les
installations le jour où la release n'en publie pas.

**Tests** (`test/archive.test.js`, `test/install.test.js`, + 1 dans `features.test.js`) :
extraction réelle d'un arbre npm, mode exécutable conservé, chemin pax long, refus d'un
membre `../` **sans rien écrire au-dehors**, refus d'un chemin absolu / d'un lien symbolique /
d'un en-tête corrompu, lecture d'un digest ; et pour l'installateur (exécuté pour de vrai avec
`sh`, un `file://` local et un `HOME` jetable) : installation signée vérifiée, somme fausse →
arrêt **et version précédente intacte**, archive piégée refusée, digest absent → avertissement
ou arrêt, seconde installation sans laisser de `app.old`, digest épinglé par l'environnement.

### 2.3 La clé du router hors des journaux, et des secrets réellement protégés

**Avant.** La bannière de démarrage imprimait `API key fllm-…` ; le démon redirige sa sortie
vers `~/.free-llm/router.log` ouvert en 0644. `FREE_LLM_MASTER_KEY` passait par un simple
`sha256`. Les modes de fichiers n'étaient fixés qu'à la création. Rien ne signalait que
`master.key` vit à côté de `config.json`.

**Après.**

| Fichier | Changement |
|:---|:---|
| `src/server.js:494-500` | La bannière n'imprime la clé que sur un terminal (`process.stdout.isTTY`) ; sinon elle renvoie vers le tableau de bord. |
| `bin/free-llm.js:331-338` | `router.log` créé en 0600 **et** `chmod` appliqué s'il existait déjà ; `~/.free-llm` créé en 0700. |
| `src/router.js:59` | `requests.jsonl` créé en 0600. |
| `src/config.js:92-110` | `ensureHome()` durcit une fois par processus le home (0700), `backups` (0700), `master.key`, `config.json` et `requests.jsonl` (0600) si un ancien mode traîne. |
| `src/config.js:112-152` | `FREE_LLM_MASTER_KEY` étiré par **scrypt** (N=16384, r=8, p=1, sel applicatif) au lieu d'un `sha256` ; `decrypt()` retombe sur l'ancienne dérivation quand la nouvelle échoue, donc **les configs existantes continuent de s'ouvrir**. |
| `bin/free-llm.js` (doctor) | Nouvelle ligne « Secrets readable by you only » : signale tout chemin `~/.free-llm` lisible par le groupe/les autres, avec la commande `chmod` à lancer. |
| `router/README.md` | La promesse « chiffré » est reformulée honnêtement (voir 4.3) et les contrôles de téléchargement sont documentés. |

**Tests** (`test/secrets.test.js`) : aller-retour scrypt, **valeur scellée maintenant non
ouvrable avec l'ancienne dérivation seule** (c'est ce qui prouve le KDF), valeur 1.6.2
toujours lisible, autre phrase de passe refusée ; home/`master.key`/`requests.jsonl` laissés
en 0755/0644 resserrés au chargement ; bannière sans la clé quand la sortie est un tuyau, avec
la clé sur un TTY.

---

## 3. Vérification

```bash
export PATH=/tmp/node-verify/node-v22.14.0-linux-x64/bin:$PATH   # Node 22 portable
cd /home/pierre/Free-LLM-router && npm test
```

| Scénario | Résultat |
|:---|:---|
| Suite avant travaux | 112 tests, 0 échec |
| Suite après travaux | **131 tests, 0 échec, ~8 s** |
| Déconnexion client, correctif annulé | échec : `cooling down (network: stream interrupted: This operation was aborted)` |
| Bypass `/api/*`, correctif annulé | échec : `200` au lieu de `401` |
| Flux amont abandonné, correctif annulé | échec : « the abandoned provider stream must be closed » |
| Digest de release (update), correctif annulé | échec du test `upgrade checks the release digest` |
| KDF scrypt, correctif annulé | échec : la valeur scellée redevient ouvrable par un simple SHA-256 |
| Modes de fichiers, correctif annulé | échec du test de resserrement |
| Bannière, correctif annulé | échec : la clé apparaît dans une sortie non-TTY |
| `install.sh` réel (fixture locale, 7 scénarios) | OK |
| `sh -n install.sh` | OK (le dépôt n'a pas de `shellcheck`, donc pas de lint shell) |

---

## 4. Ce qui reste à faire

### 4.1 Priorité haute

1. **Publier les digests de release** (`free-llm.tgz.sha256` à côté de l'archive). Sans cela,
   la vérification ajoutée n'est qu'un avertissement, et `FREE_LLM_REQUIRE_CHECKSUM=1` rend
   l'installation impossible. Ajouter aussi le digest dans le corps de la release GitHub.
2. **Tester `install.ps1` sur Windows** : il a été modifié à l'identique mais aucun PowerShell
   n'existe sur cette machine, donc le fichier est relu, pas exécuté. Idem pour la branche
   Windows de `update.js` (fichiers verrouillés).
3. **Flux avorté en cours de réponse** (`upstream.js`) : un `data:` tronqué est ignoré
   (`catch { return; }`) et le flux se termine en `finish: 'stop'`, puis est enregistré comme
   succès et mis en cache. Exiger `[DONE]` ou un `finish_reason` vu avant de conclure.
4. **Catalogue distant non validé** (`catalog.js:148,220`) : ni schéma, ni signature, ni
   allowlist ; les entrées anonymes ne sont pas épinglées. Un catalogue altéré peut recevoir
   des prompts. Le validateur `archive.js` donne le patron à suivre.
5. **`auto:fusion` et les alias** : alias cycliques → `RangeError` (`router.js:160-165`), et le
   prompt du juge suppose que le dernier message est celui de l'utilisateur (`:680-688`).

### 4.2 Priorité moyenne

6. **CI** (`.github/` ne contient que des templates) : la suite est verte localement et ne
   tourne nulle part ailleurs ; `package.json` liste ses fichiers de test à la main, un
   nouveau fichier est silencieusement ignoré.
7. **`process.exit(0)` à +50 ms** en fin de `router.test.js:77` : masque les fuites de
   serveur/socket, exactement la classe de bugs corrigée en 2.1.
8. **Rate limit appliqué à toute la clé** (`router.js:507`, `state.js:182`) : un `remaining=0`
   par modèle met tous les modèles du provider en pause, et les en-têtes des 429 ne sont pas
   lus.
9. **`free-llm setup --remove` ne restaure pas** les réglages écrasés à l'installation
   (`setup.js:68,108,165`) alors que `~/.free-llm/backups` existe.
10. **Test suite toujours monolithique** : `bin/free-llm.js` (936 l.), `runChat` (230 l.),
    `dashboard.html` (83 Ko) ; aucun lint. À découper au fil de l'eau, pas en big bang.

### 4.3 Réserve sur la formulation « chiffré »

Même après durcissement des modes et le KDF : `master.key` vit **à côté** de `config.json`.
AES-GCM protège donc contre une fuite sélective du seul `config.json` (sauvegarde, copie dans
une issue, commit), pas contre quelqu'un qui lit le home. La README le dit maintenant
explicitement, et `free-llm doctor` vérifie les modes — c'est le maximum atteignable sans
trousseau système, qui demanderait une dépendance.

### 4.4 Points notés, volontairement non modifiés

- `free-llm config` et `free-llm status --json` continuent d'afficher la clé : ce sont des
  commandes explicites lancées par l'utilisateur, pas un journal écrit par le démon.
- `/admin/api/settings` accepte toujours `host`/`port` sans validation (`server.js:300,306`) :
  un appel authentifié peut exposer le router en clair sur le LAN. À valider côté serveur.
- Aucune comptabilité des requêtes en vol : N requêtes concurrentes voient le même ensemble
  « prêt » et dépassent ensemble la limite du palier gratuit.

---

## 5. Limites de ce rapport

- Vérification faite sous Node 22 ; la cible déclarée est `>=18.17`, et la suite n'a pas été
  rejouée sur Node 18 (`?.`, `??`, `structuredClone`, `AbortSignal.timeout` y sont déjà
  utilisés ailleurs dans le code).
- `install.ps1` et la branche Windows de `update.js` : relus, non exécutés.
- Rien n'a été poussé ni publié : les modifications sont locales à ce répertoire.
