# WH-02 Preview pull requests from the same repository and skip forks

## Goal

Verify that a pull request from the repository gets a preview and a single comment while a pull request from a fork gets neither.

## Prerequisites

Meet the WH-01 prerequisites, enable previews for the app (PV-02), point a wildcard domain `*.<domain>` at the instance and grant the GitHub App `pull_requests: write` permission.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | Open a pull request from a branch in the same repository targeting the tracked branch. | The `Previews` tab shows a `PR #N` card with its URL. The status changes from `pending` to `running`. |
| 2 | Read the pull request on GitHub. | One `Ploydok preview` comment contains the `Open preview` link. |
| 3 | Push a second commit to the source branch. | The card shows the new commit. Ploydok updates the existing comment without adding another. |
| 4 | Convert the pull request to a draft. | Ploydok removes the preview and the comment reads `Preview environment removed.` |
| 5 | Open a pull request from a fork. | No card, build or comment appears. |
| 6 | Close both pull requests. | No previews remain active. |

## Success criteria

- The fork gets no preview.
- The pull request from the same repository has exactly one comment regardless of how many times you push.

## Side effects

This case creates pull requests and comments in the test repository.
