# PV-02 Enable pull request previews for an app

## Goal

As the owner, enable previews and set their domain and lifetime without editing the database.

## Prerequisites

Use an app connected to GitHub. Record the initial toggle state, domain and lifetime so you can restore them afterward.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | Open the app's `Previews` tab. | The `Pull request previews` card shows the `Deploy a preview for each pull request` toggle, `Preview domain` and `Lifetime (days)` fields and a disabled `Save` button. |
| 2 | Use `type` to enter `*.bad.example.com` in `Preview domain`. | The message reads `Enter a host name such as preview.example.com, without "*." or "https://".` The `Save` button stays disabled. |
| 3 | Use `type` to enter `preview.usecase.test` in `Preview domain` and `3` in `Lifetime (days)`, then `click` the toggle. | The hint starts with `Previews are served on pr-<number>.preview.usecase.test.` The `Save` button becomes available. |
| 4 | `click` `Save`. | The `Preview settings saved` toast and `On for this app` badge appear. |
| 5 | Reload the page. | The toggle stays on and the domain and lifetime retain their values. |
| 6 | Open the same tab on an app deployed from a container image. | The toggle and fields are disabled. The hint reads `Previews need a GitHub source.` |

## Success criteria

After step 5, `GET /apps/<id>` returns `previewEnabled: true`, `previewWildcard: "preview.usecase.test"` and `previewTtlDays: 3`.

## Side effects

This case changes the app settings. No preview starts locally because GitHub cannot reach `localhost`.

## Cleanup

Restore the original toggle state, domain and lifetime, then select `Save`.
