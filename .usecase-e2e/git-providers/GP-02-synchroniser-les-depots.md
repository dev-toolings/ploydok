# GP-02 : synchroniser les dépôts d'un compte

**Objectif** : l'utilisateur rafraîchit la liste des dépôts que GitHub accorde à Ploydok.

**Prérequis** : GP-01 réussi. Le worker tourne (il fait partie de `make dev`).

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | Sur `/settings/git-providers/github`, `click` sur `Sync` dans la ligne du compte | Le bouton passe à `Syncing...` et se désactive |
| 2 | Attendre le dialogue | Titre `Sync complete`, phrase « Imported N repos in Xs », compteurs `Imported so far` et `Cache total` égaux |
| 3 | `click` sur `Close` | Le dialogue se ferme |
| 4 | Relire la ligne du compte | État `Fresh`, « synced 0s ago » ou quelques secondes |

## Critères de réussite

- `Cache total` est égal au nombre de dépôts de la ligne du compte.
- Aucun toast d'erreur.

## Effets de bord

Appels en lecture vers l'API GitHub. Le cache local des dépôts est réécrit.
