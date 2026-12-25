# AP-02 : supprimer l'app de test

**Objectif** : l'utilisateur retire une app et tout ce qu'elle a créé, après une confirmation qui nomme l'app.

**Prérequis** : l'app `usecase-e2e-…` créée par AP-01, et seulement elle.

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | Ouvrir la page de l'app, `click` sur `Delete app` | Dialogue « Delete <nom>? » qui liste conteneurs, images, artefacts, route Caddy et ligne en base ; bouton `Delete app` désactivé |
| 2 | `type` le nom exact dans le champ de confirmation | Le bouton s'active |
| 3 | `click` sur `Delete app` | Retour à `/orgs/<org>/apps`, l'app passe à `Deleting`, « Deletion in progress » |
| 4 | Recharger après une minute | L'app n'est plus dans la liste |

## Ne pas faire

Ne jamais jouer ce cas sur une app qui ne commence pas par `usecase-e2e-`.

## Effets de bord

Suppression définitive de l'app de test, de ses conteneurs et de ses images.
