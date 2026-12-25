# GP-01 : voir le compte GitHub connecté

**Objectif** : l'utilisateur voit quel compte GitHub alimente Ploydok et dans quel état est son cache de dépôts.

**Prérequis** : une GitHub App connectée.

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | `navigate` vers `/auth/dev-login?next=/settings/git-providers/github` | Titre « Git provider settings », URL finale `/settings/git-providers/github` |
| 2 | `snapshot` de `main` | Titre `GitHub`, pastille `Connected`, section `GitHub accounts` |
| 3 | Lire la ligne du compte | `@<login>`, type (`Personal account` ou organisation), état du cache (`Fresh` ou `Stale`), « N repos cached · synced … ago » |
| 4 | Lire les boutons | `Sync all`, `Sync`, `More actions for @<login>`, `Connect a GitHub organization` |

## Critères de réussite

- 0 erreur console, 0 requête en échec.
- Le nombre de dépôts affiché est supérieur à 0.

## Effets de bord

Aucun : lecture seule.
