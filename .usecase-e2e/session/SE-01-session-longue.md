# SE-01 : la session tient pendant un parcours long

**Objectif** : l'utilisateur n'est pas déconnecté au milieu d'un parcours qui dure plus que la vie du jeton d'accès (10 minutes).

**Quand le jouer** : seulement sur demande, ou quand on touche à la session, aux cookies ou au rafraîchissement du jeton. Il coûte 11 minutes d'attente : un passage ordinaire le note « non joué ».

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | Ouvrir une session par `dev-login`, noter l'heure | Page chargée |
| 2 | Ne rien faire pendant 11 minutes | |
| 3 | `navigate` vers l'onglet `Deployments` d'une app (rendu côté serveur) | Page chargée, pas de redirection vers `/login` |
| 4 | `click` sur une bascule de `Triggers`, puis la remettre | Toast `Setting updated` deux fois |
| 5 | Lire `GET /me` depuis la page | 200 |

## Critères de réussite

- Aucun toast « Session expired, please sign in again ».

## À surveiller

Ce toast a été vu une fois, le 25/12/2026, après une modification de fichiers de l'API pendant la pause : le serveur de dev s'était rechargé. Le cas rejoué sans rechargement a réussi. Si le toast revient, noter si l'API a redémarré entre les étapes 1 et 4.

## Effets de bord

Une bascule modifiée puis remise.
