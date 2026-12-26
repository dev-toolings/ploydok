# PV-02 : activer les previews d'une app

**Objectif** : le propriétaire active les previews de pull requests, choisit leur domaine et leur durée de vie, sans passer par la base.

**Prérequis** : une app GitHub. Relever les trois valeurs de départ (bascule, domaine, durée) pour les remettre à la fin.

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | Ouvrir l'onglet `Previews` de l'app | Carte `Pull request previews` : bascule « Deploy a preview for each pull request », champs `Preview domain` et `Lifetime (days)`, bouton `Save` désactivé |
| 2 | `type` `*.bad.example.com` dans `Preview domain` | Message « Enter a host name such as preview.example.com, without "*." or "https://". », `Save` désactivé |
| 3 | `type` `preview.usecase.test`, `type` `3` dans `Lifetime (days)`, `click` sur la bascule | L'aide dit « Previews are served on pr-<number>.preview.usecase.test », `Save` s'active |
| 4 | `click` sur `Save` | Toast `Preview settings saved`, pastille `On for this app` |
| 5 | Recharger la page | Bascule allumée, domaine et durée conservés |
| 6 | Sur une app dont la source est une image | Bascule et champs désactivés, aide « Previews need a GitHub source. » |

## Critères de réussite

- Après l'étape 5, `GET /apps/<id>` renvoie `previewEnabled: true`, `previewWildcard: "preview.usecase.test"`, `previewTtlDays: 3`.

## Effets de bord

Réglages de l'app modifiés. En local aucune preview ne démarre : GitHub ne joint pas `localhost`.

## Nettoyage

Remettre la bascule, le domaine et la durée relevés au départ, puis `Save`.
