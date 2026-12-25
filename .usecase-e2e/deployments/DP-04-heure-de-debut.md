# DP-04 : l'heure de début d'un déploiement est celle de l'utilisateur

**Objectif** : l'utilisateur lit l'heure d'un déploiement dans son fuseau, quelle que soit la façon dont la page a été ouverte.

**Prérequis** : une app avec au moins un déploiement terminé. Le navigateur est dans un fuseau différent de celui du serveur web (par exemple Europe/Paris face à un serveur en UTC).

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | `navigate` vers `/orgs/<org>/apps/<id>/deployments` (chargement complet, rendu côté serveur) | La table des déploiements s'affiche |
| 2 | Lire la colonne `Started` de la première ligne | Une date et une heure |
| 3 | Lire dans la page `Intl.DateTimeFormat().resolvedOptions().timeZone` et l'heure réelle du déploiement (par exemple `created_at` du statut GitHub, en UTC) | Le fuseau du navigateur et l'heure de référence |
| 4 | Comparer | L'heure affichée est l'heure de référence convertie dans le fuseau du navigateur |
| 5 | Aller sur un autre onglet de l'app puis revenir à `Deployments` (navigation côté client) | La même heure qu'à l'étape 2 |

## Critères de réussite

- Les étapes 2 et 5 affichent la même heure, celle du fuseau du navigateur.

## État connu

Échec puis corrigé le 25/12/2026. La colonne affichait l'heure du serveur (18:30:10 en UTC pour 20:30:10 à Paris) parce que `toLocaleString()` s'exécutait pendant le rendu serveur. Le fuseau du navigateur est maintenant gardé dans le cookie `ploydok-tz` et lu au rendu serveur (`apps/web/src/lib/time-zone.tsx`). À la toute première visite, sans cookie, l'heure s'affiche en UTC puis se corrige une fois.

## Effets de bord

Aucun : lecture seule.
