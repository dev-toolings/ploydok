# DP-01 : premier déploiement et retour vers GitHub

**Objectif** : après la création, le build clone le dépôt avec le jeton de l'installation, l'app répond sur son domaine, et le commit reçoit le résultat sur GitHub.

**Prérequis** : AP-01 vient d'être joué. `gh` est connecté au compte du dépôt pour lire le résultat.

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | `navigate` vers `/orgs/<org>/apps/<id>/deployments` | Une ligne : commit court, `Running`, méthode, `Manual`, auteur |
| 2 | Attendre la fin (quelques minutes au premier build) | La ligne passe à `Succeeded` avec sa durée ; l'en-tête de l'app n'affiche plus `Building` |
| 3 | `curl` sur le domaine de l'app (`http://<slug>-<id>.demo.localhost:8181/`) | Code 200 |
| 4 | `gh api repos/<dépôt>/commits/<sha>/check-runs` | Un check `ploydok/build` terminé en `success` si l'installation a la permission Checks |
| 5 | Sinon `gh api repos/<dépôt>/commits/<sha>/statuses` | Un statut `ploydok/build` en `success`, dont `target_url` ouvre la page de l'étape 1 |

## Critères de réussite

- Exactement une des étapes 4 et 5 montre le résultat : jamais aucun des deux, jamais deux fois.
- `target_url` ouvert dans le navigateur aboutit à `/orgs/<org>/apps/<id>/deployments`.

## Effets de bord

Un check run ou un statut est écrit sur le commit du dépôt GitHub. Il ne se supprime pas : choisir un dépôt où cette trace est acceptable.

## Nettoyage

AP-02.
