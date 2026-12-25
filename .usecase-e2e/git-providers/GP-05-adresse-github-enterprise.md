# GP-05 : créer une App sur GitHub Enterprise, contrôle de l'adresse

**Objectif** : l'utilisateur peut viser une instance GitHub Enterprise, et une adresse que le serveur ne doit pas appeler est refusée avant tout départ vers GitHub.

**Prérequis** : aucune GitHub App n'est enregistrée (instance neuve ou étape « Git provider » de `/onboarding`). Sur une instance déjà connectée, la carte de création n'est pas affichée : noter le cas « non joué ».

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | Ouvrir `/settings/git-providers/github` | Carte « No GitHub App configured », boutons `Reconnect an existing app` et `Create an app`, champ `GitHub Enterprise address (optional)` avec l'aide « Leave empty for github.com. » |
| 2 | `type` `http://ghe.example.com` puis `click` sur `Create an app` | Message « Enter an HTTPS address such as https://github.example.com, with nothing after the host. », champ marqué invalide, aucune navigation |
| 3 | Corriger en `https://ghe.example.com` | Le message d'erreur disparaît dès la saisie |
| 4 | À 375 px de large (`emulate` `iphone-se`) | Le champ tient dans la carte, pas de défilement horizontal |

## Ne pas faire

Ne pas cliquer `Create an app` avec une adresse valide ou vide : le navigateur part vers GitHub pour créer une vraie App.

## Effets de bord

Aucun tant que l'étape de création n'est pas confirmée.
