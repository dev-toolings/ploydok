# DP-02 : déclencheurs de déploiement

**Objectif** : l'utilisateur règle ce qu'un push déclenche, et chaque bascule est enregistrée tout de suite.

**Prérequis** : une app GitHub. Relever l'état des quatre bascules avant de commencer.

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | Ouvrir l'onglet `Deployments` de l'app, descendre à `Triggers` | Bascules `Deploy on push`, `Post status on PR`, `Coalesce rapid pushes`, `Deploy on tag` |
| 2 | `click` sur `Deploy on tag` | La bascule s'allume, toast `Setting updated`, un champ `Tag pattern` (exemple `v* or release-*`) apparaît |
| 3 | Recharger la page | La bascule est toujours allumée |
| 4 | `click` de nouveau sur `Deploy on tag` | Elle s'éteint, toast `Setting updated`, le champ `Tag pattern` disparaît |
| 5 | Recharger la page | État identique à celui relevé au départ |

## Critères de réussite

- Aucun toast « Session expired, please sign in again ».
- L'état après rechargement est celui affiché avant.

## Effets de bord

Réglages de l'app modifiés puis remis : le cas se termine sur l'état de départ.
