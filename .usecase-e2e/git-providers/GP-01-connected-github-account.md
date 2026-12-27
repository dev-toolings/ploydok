# GP-01 View the connected GitHub account

## Goal

Identify the GitHub account connected to Ploydok and check its repository cache.

## Prerequisites

A GitHub App must be connected.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | Use `navigate` to open `/auth/dev-login?next=/settings/git-providers/github`. | The page title is `Git provider settings` and the final URL is `/settings/git-providers/github`. |
| 2 | Take a `snapshot` of `main`. | The page shows the `GitHub` heading, `Connected` badge and `GitHub accounts` section. |
| 3 | Read the account row. | It shows `@<login>`, the account type (`Personal account` or `Organization`), the cache status (`Fresh` or `Stale`) and `1 repo cached · synced … ago` or `N repos cached · synced … ago`. |
| 4 | Read the button labels. | The buttons are `Sync all`, `Sync`, `More actions for @<login>` and `Connect a GitHub organization`. |

## Success criteria

- There are no console errors or failed requests.
- The displayed repository count is greater than zero.

## Side effects

None. This case is read-only.
