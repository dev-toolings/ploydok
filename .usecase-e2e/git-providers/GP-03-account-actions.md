# GP-03 Inspect the account actions menu

## Goal

Find the actions to manage the installation on GitHub, revoke it or remove the App from Ploydok.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | `click` `More actions for @<login>`. | The menu lists `Manage on GitHub`, `Revoke installation` and `Remove App from Ploydok`. |
| 2 | Inspect the `Manage on GitHub` link. | For a personal account it points to `https://github.com/settings/installations/<id>`. For GitHub Enterprise it uses the instance address. |
| 3 | `press` `Escape`. | The menu closes and the page stays unchanged. |

## Side effects

None if you only open and close the menu.

## Do not

Do not click `Revoke installation` or `Remove App from Ploydok`. Both actions cut off the instance's access to repositories. Restoring access requires going through GitHub again.
