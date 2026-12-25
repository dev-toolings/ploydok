# GP-03 : menu d'actions d'un compte

**Objectif** : l'utilisateur trouve où gérer l'installation côté GitHub, la révoquer, ou retirer l'App de Ploydok.

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | `click` sur `More actions for @<login>` | Menu à trois entrées : `Manage on GitHub`, `Revoke installation`, `Remove App from Ploydok` |
| 2 | Lire le lien de `Manage on GitHub` | `https://github.com/settings/installations/<id>` pour un compte personnel (l'adresse de l'instance pour GitHub Enterprise) |
| 3 | `press` `Escape` | Le menu se ferme, la page est inchangée |

## Ne pas faire

Ne cliquer ni `Revoke installation` ni `Remove App from Ploydok` : ces actions coupent l'accès aux dépôts de l'instance et ne se rejouent pas sans repasser par GitHub.

## Effets de bord

Aucun si le menu est seulement ouvert puis fermé.
