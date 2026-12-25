# DP-03 : livraisons webhook d'une app

**Objectif** : l'utilisateur voit ce que son fournisseur a envoyé pour cette app et si cela a lancé un déploiement.

**Prérequis** : une app GitHub. En local, GitHub ne peut pas joindre `localhost` : la liste reste vide, et c'est l'état vide qui est vérifié.

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | Onglet `Deployments`, section `Webhooks` | Bloc `Incoming deliveries`, fournisseur `github` |
| 2 | Lire l'état vide | « No deliveries yet », avec l'ordre des vérifications à faire (secret, URL du webhook, branche suivie) |
| 3 | Lire `Signing secret` | État du secret, bouton `Rotate secret` |

## Sur une instance joignable depuis Internet

Après un push (WH-01), une ligne apparaît avec l'événement, la branche ou le tag, le commit, et la décision : lancé, ignoré (branche, chemins, `[skip ci]`), ou fusionné avec un push plus récent.

## Ne pas faire

Ne pas cliquer `Rotate secret` : le secret en place cesse de valoir après 24 heures.

## Effets de bord

Aucun : lecture seule.
