# WH-01 Deploy on push

## Goal

Verify that pushing a commit to the tracked branch starts a build without any action in Ploydok.

## Prerequisites

Skip local runs. Use an internet-accessible instance with a webhook URL configured for its GitHub App. Apps created from `localhost` have no webhook URL. You need a Ploydok app connected to GitHub with `Deploy on push` enabled and permission to push to a test repository.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | Push an empty commit to the tracked branch. | The GitHub App settings show HTTP 200 for the `push` delivery. |
| 2 | Open the app's `Deployments` tab. | A new `Running` row shows the pushed commit and `GitHub` as the trigger source (`webhook:github`). |
| 3 | Open `Incoming deliveries` under `Webhooks`. | A `push` row shows the branch, commit and `Enqueued` decision. |
| 4 | On GitHub, select `Redeliver` for the same delivery. | GitHub receives HTTP 200 with `{"ok":true,"dedup":true}`. No second build row appears. |
| 5 | Push a commit whose message contains `[skip ci]`. | The delivery shows `Skipped by commit` and no build starts. |

## Success criteria

- The first push starts exactly one build.
- Redelivery starts no additional build.

## Side effects

This case adds commits to the test repository and a status or check for each build.
