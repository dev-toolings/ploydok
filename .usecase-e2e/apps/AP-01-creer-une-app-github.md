# AP-01 : créer une app depuis un dépôt GitHub

**Objectif** : l'utilisateur choisit un dépôt et une branche lus sur GitHub, laisse Ploydok détecter la méthode de build, et crée l'app.

**Prérequis** : un dépôt du compte connecté qui se construit (un `Dockerfile` à la racine suffit). Nommer l'app `usecase-e2e-<dépôt>` pour la retrouver au nettoyage.

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | `navigate` vers `/orgs/<org>/apps`, `click` sur `New app` | Dialogue `New application`, « Step 1 of 6 · Repo & branch » |
| 2 | `type` le nom dans `Application name` | « Internal URL: <nom> » sous le champ |
| 3 | `type` le nom du dépôt dans `Search repositories`, `click` sur le bouton de sa ligne | Le dépôt apparaît sous `GitHub repository`, `Branch` affiche « No branch selected » |
| 4 | `click` sur `Choose` | Dialogue `Choose a branch` : toutes les branches du dépôt avec leur commit court |
| 5 | `click` sur le bouton de la branche, puis `Choose this branch` | `Branch` affiche la branche et « Current commit: <sha> », `Continue` s'active |
| 6 | `Continue` | Étape 2 : méthode détectée (`Dockerfile`, confiance), commandes et port |
| 7 | `Continue` | Étape 3 : base de données (ou « no service to link ») |
| 8 | `Continue` | Étape 4 : variables. Un `ARG` du Dockerfile sans valeur par défaut est listé et bloque `Continue` tant qu'il est vide |
| 9 | Remplir les valeurs demandées avec `type`, `Continue` | Étape 5 : URL publique proposée |
| 10 | `click` sur `Check domain`, attendre « Hostname is available », `Continue` | Étape 6 : résumé (nom, dépôt, branche, stack, variables, plan) |
| 11 | `click` sur `Create application` | Le dialogue se ferme, l'app apparaît dans la liste avec l'état `Building` |

## Critères de réussite

- La liste des branches de l'étape 4 est complète, y compris au-delà de 100 branches.
- Le résumé de l'étape 6 reprend exactement le dépôt et la branche choisis.

## Effets de bord

Lectures vers GitHub (dépôt, branches, fichiers). La création lance un build : voir DP-01, qui écrit un statut sur le commit GitHub.

## Nettoyage

AP-02.
