# PV-01 : onglet Previews, état vide

**Objectif** : l'utilisateur comprend quand une preview de pull request démarre et pourquoi il n'en voit pas.

**Prérequis** : une app GitHub sans preview.

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | Ouvrir l'onglet `Previews` de l'app | Titre `Preview Deployments`, « Automatic deployments for pull requests » |
| 2 | Lire l'état vide | « No preview yet », puis la règle : une preview démarre pour une pull request ouverte depuis ce dépôt vers la branche suivie ; brouillons et forks ignorés |
| 3 | Lire la pastille | `Off for this app` |

## Critères de réussite

- Le texte ne dit nulle part que le traitement des pull requests n'est pas implémenté.

## Limite connue

Les previews ne s'activent pas encore depuis l'interface : aucune route ne modifie `preview_enabled`. Tant que ce réglage n'existe pas, PV-02 (une preview par pull request) ne peut pas être écrit ni joué.

## Effets de bord

Aucun : lecture seule.
