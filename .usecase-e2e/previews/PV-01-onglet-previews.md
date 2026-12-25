# PV-01 : onglet Previews, état vide

**Objectif** : l'utilisateur comprend quand une preview de pull request démarre et pourquoi il n'en voit pas.

**Prérequis** : une app GitHub sans preview.

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | Ouvrir l'onglet `Previews` de l'app | Titre `Preview Deployments`, « Automatic deployments for pull requests » |
| 2 | Lire l'état vide | « No preview yet », puis la règle : une preview démarre pour une pull request ouverte depuis ce dépôt vers la branche suivie ; brouillons et forks ignorés |
| 3 | Lire la pastille | `Off for this app` tant que les previews sont désactivées (voir PV-02) |

## Critères de réussite

- Le texte ne dit nulle part que le traitement des pull requests n'est pas implémenté.

## Effets de bord

Aucun : lecture seule.
