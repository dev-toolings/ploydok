# GP-02 Sync an account's repositories

## Goal

Refresh the list of repositories GitHub lets Ploydok access.

## Prerequisites

GP-01 must have passed. The worker must be running as part of `make dev`.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | On `/settings/git-providers/github`, `click` `Sync` in the account row. | The button shows `Syncing...` and becomes disabled. |
| 2 | Wait for the dialog. | The `Sync complete` dialog shows `Imported 1 repo in Xs.` or `Imported N repos in Xs.` The `Imported so far` and `Cache total` counts match. |
| 3 | `click` `Close`. | The dialog closes. |
| 4 | Read the account row again. | It shows `Fresh` and `synced 0s ago` or a few seconds ago. |

## Success criteria

- `Cache total` matches the repository count in the account row.
- No error toast appears.

## Side effects

Ploydok reads from the GitHub API and rewrites the local repository cache.
