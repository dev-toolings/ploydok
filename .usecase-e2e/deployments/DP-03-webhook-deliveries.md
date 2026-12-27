# DP-03 View webhook deliveries for an app

## Goal

See what the provider sent for this app and whether each delivery triggered a deployment.

## Prerequisites

Use an app connected to GitHub. GitHub cannot reach `localhost`, so a local run checks the empty state.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | Open `Webhooks` on the `Deployments` tab. | `Incoming deliveries` shows `github` as the provider. |
| 2 | Read the empty state. | `No deliveries yet` lists what to check in order, starting with the signing secret, then the webhook URL and the tracked branch. |
| 3 | Read `Signing secret`. | The secret status and `Rotate secret` button are visible. |

## On an internet-accessible instance

A push (WH-01) adds a row showing the event, branch or tag, commit and decision. The decision shows `Enqueued`, `Other branch`, `Path filtered`, `Skipped by commit` (for `[skip ci]`) or `Coalesced` (combined with a newer push).

## Side effects

None. This case is read-only.

## Do not

Do not click `Rotate secret`. The current secret would expire after 24 hours.
