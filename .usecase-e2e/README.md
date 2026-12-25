# Cas d'usage joués dans le navigateur

Des parcours réels de Ploydok, écrits en Markdown et rangés par catégorie. Un
agent (Claude Code, Codex ou autre) les joue dans un vrai navigateur avec
Ghostchrome, contre l'instance locale déjà démarrée. Ce ne sont ni des tests
unitaires ni des scripts : chaque cas décrit ce qu'un utilisateur fait et ce
qu'il doit voir.

## Catégories

| Dossier | Ce qu'il couvre |
|---|---|
| [`git-providers/`](git-providers/) | La page Réglages > Git providers > GitHub : comptes, synchronisation, organisation, GitHub Enterprise |
| [`apps/`](apps/) | Créer puis supprimer une app depuis un dépôt GitHub |
| [`deployments/`](deployments/) | Premier déploiement, retour vers GitHub, déclencheurs, livraisons webhook |
| [`previews/`](previews/) | L'onglet Previews d'une app |
| [`webhooks/`](webhooks/) | Push et pull request reçus de GitHub (instance joignable depuis Internet) |
| [`session/`](session/) | Tenue de la session pendant un parcours long |

## Avant de jouer

- L'utilisateur a lancé `make dev` : API sur `http://localhost:3335`, web sur
  `http://localhost:5173`. L'agent ne démarre ni ne redémarre rien.
- Session : `navigate` vers
  `http://localhost:3335/auth/dev-login?next=<chemin>`. Toujours `localhost`,
  jamais `127.0.0.1`.
- Interface en anglais (cookie `ploydok-locale`) : les libellés cités dans les
  cas sont ceux de cette langue.
- Une GitHub App est connectée et au moins un dépôt est en cache, sauf mention
  contraire dans le cas.

## Jouer un cas avec Ghostchrome

1. Lire le cas en entier, surtout « Effets de bord » et « Ne pas faire ».
2. Suivre les étapes dans l'ordre. Après chaque action, vérifier le résultat
   attendu par un `snapshot` ou une lecture ciblée, pas de mémoire.
3. Reprendre un `snapshot` après toute navigation, ouverture de dialogue ou
   mise à jour : les références `@n` d'avant ne valent plus.
4. Une ligne de liste (dépôt, branche) contient un bouton : cliquer le bouton,
   pas la ligne. Un champ contrôlé se remplit avec `type`, pas par script.
5. Prendre les références dans un `snapshot` de la page entière : celles d'un
   `snapshot` limité par `selector` peuvent désigner un autre élément au
   moment du `click`.
6. Après un `navigate`, attendre que la page réponde avant d'agir : en dev, le
   premier chargement d'un écran peut rester plusieurs secondes en squelettes,
   boutons inertes. Un clic qui ne fait rien à ce moment n'est pas un défaut.
7. Relever les erreurs console et réseau du `snapshot` : un cas échoue s'il en
   apparaît une, même quand l'écran semble correct.
8. Faire le « Nettoyage » même après un échec.

Aller vite : ne pas attendre plus que ce qu'une étape demande. Un cas qui
impose une longue attente le dit dans « Quand le jouer » et se saute par
défaut.

Pour tout jouer : les catégories dans l'ordre du tableau, les cas dans l'ordre
de leur numéro. `apps/` puis `deployments/` s'enchaînent sur la même app de
test.

## Écrire un cas

Un fichier par cas, `<CAT>-<NN>-<sujet>.md`, avec ces rubriques :

- **Objectif** : ce que l'utilisateur obtient, en une phrase.
- **Prérequis** : état de départ, et si le cas ne se joue pas en local.
- **Étapes** : tableau « action / résultat attendu ».
- **Critères de réussite** : ce qui doit être vrai à la fin.
- **Effets de bord** et **Ne pas faire** : tout ce qui écrit hors de Ploydok ou
  détruit quelque chose.
- **Nettoyage** : comment revenir à l'état de départ.

Un nouveau cas doit d'abord échouer pour la bonne raison : le jouer une fois
contre le défaut qu'il doit attraper avant de le croire.

## Résultats

Chaque passage écrit `results/<date>-<heure>.md` (ignoré par Git) : un tableau
cas, résultat (`réussi`, `échec`, `non joué` avec la raison), preuve observée,
puis la liste des défauts trouvés avec le fichier et la ligne quand la cause
est connue.
