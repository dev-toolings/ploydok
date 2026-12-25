# WH-01 : un push déclenche un déploiement

**Objectif** : un commit poussé sur la branche suivie lance un build sans action dans Ploydok.

**Prérequis** : ne se joue pas en local. Il faut une instance joignable depuis Internet, dont la GitHub App a une URL de webhook (une App créée depuis `localhost` n'en a pas), une app GitHub avec `Deploy on push` allumé, et le droit de pousser sur un dépôt de test.

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | Pousser un commit vide sur la branche suivie | GitHub affiche la livraison `push` en 200 dans les réglages de l'App |
| 2 | Onglet `Deployments` de l'app | Une nouvelle ligne `Running`, déclenchée par `webhook`, avec le commit poussé |
| 3 | Section `Webhooks`, `Incoming deliveries` | Une ligne `push`, branche et commit, décision « lancé » |
| 4 | Dans GitHub, `Redeliver` sur la même livraison | Réponse 200 `{"ok":true,"dedup":true}`, aucune seconde ligne de build |
| 5 | Pousser un commit dont le message contient `[skip ci]` | Une livraison apparaît, décision « ignoré », aucun build |

## Critères de réussite

- Un push donne exactement un build.
- Une relivraison ne relance rien.

## Effets de bord

Des commits sur le dépôt de test et un statut ou check par build.
