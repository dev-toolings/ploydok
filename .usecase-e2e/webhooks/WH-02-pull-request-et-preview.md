# WH-02 : une pull request obtient sa preview, pas un fork

**Objectif** : une pull request du dépôt reçoit une preview et un commentaire unique ; une pull request venue d'un fork n'obtient rien.

**Prérequis** : ceux de WH-01, plus les previews activées pour l'app (PV-02), un domaine générique `*.<domaine>` pointé vers l'instance, et la permission `pull_requests: write` acceptée sur la GitHub App.

## Étapes

| # | Action | Résultat attendu |
|---|---|---|
| 1 | Ouvrir une pull request depuis une branche du dépôt vers la branche suivie | Onglet `Previews` : une carte `PR #N` en `pending` puis `running`, avec son URL |
| 2 | Lire la pull request sur GitHub | Un commentaire « Ploydok preview » avec le lien `Open preview` |
| 3 | Pousser un second commit sur la branche | La carte suit le nouveau commit ; le même commentaire est modifié, il n'y en a toujours qu'un |
| 4 | Passer la pull request en brouillon | La preview est retirée, le commentaire dit « Preview environment removed. » |
| 5 | Ouvrir une pull request depuis un fork | Aucune carte, aucun build, aucun commentaire |
| 6 | Fermer les pull requests | Plus aucune preview active |

## Critères de réussite

- 0 preview pour le fork.
- 1 commentaire par pull request, quel que soit le nombre de pushs.

## Effets de bord

Pull requests et commentaires sur le dépôt de test.
