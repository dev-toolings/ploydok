# GP-04 : connecter une organisation GitHub, saisies refusées

**Objectif** : l'utilisateur est guidé quand l'identifiant d'organisation est mal formé ou inconnu, sans quitter Ploydok.

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | `click` sur `Connect a GitHub organization` | Un formulaire s'ouvre : champ `GitHub organization`, boutons `Cancel` et `Create the App for this organization` (désactivé) |
| 2 | `type` `../evil` dans le champ | Message « A GitHub login uses letters, digits and hyphens only, 39 characters at most. », bouton toujours désactivé |
| 3 | `type` un identifiant de 42 caractères valides | Même message (la limite de 39 est dite) |
| 4 | `type` `ploydok-no-such-org-9z` et attendre 2 s | Message « No GitHub organization named "ploydok-no-such-org-9z". », bouton désactivé |
| 5 | `click` sur `Cancel` | Le formulaire se referme |

## Critères de réussite

- L'URL ne change jamais : aucune redirection vers GitHub.
- Le message vit dans une zone `aria-live`.

## Ne pas faire

Ne pas saisir une organisation réelle dont on est propriétaire : le bouton s'active et lance la création d'une App sur GitHub.

## Effets de bord

Une recherche en lecture vers l'API publique de GitHub à l'étape 4.
