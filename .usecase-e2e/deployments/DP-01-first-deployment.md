# DP-01 Verify the first deployment and its GitHub result

## Goal

Verify that the build clones the repository with the installation token, the app responds on its domain and GitHub shows the result on the commit.

## Prerequisites

Run AP-01 immediately before this case. Sign in to `gh` with the repository account to read the result.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | Use `navigate` to open `/orgs/<org>/apps/<id>/deployments`. | One row shows the short commit SHA, `Running`, the build method, `Manual` and the author. |
| 2 | Wait for the build to finish. The first build can take a few minutes. | The row shows `Succeeded` and the duration. The app header no longer shows `Building`. |
| 3 | Run `curl` against the app domain (`http://<slug>-<id>.demo.localhost:8181/`). | HTTP 200. |
| 4 | Run `gh api repos/<repo>/commits/<sha>/check-runs`. | If the installation has the Checks permission, the completed `ploydok/build` check shows `success`. |
| 5 | Otherwise, run `gh api repos/<repo>/commits/<sha>/statuses`. | The `ploydok/build` status shows `success` and its `target_url` opens the page from step 1. |

## Success criteria

- Exactly one of steps 4 and 5 shows the result.
- Opening `target_url` in the browser leads to `/orgs/<org>/apps/<id>/deployments`.

## Side effects

GitHub records a check run or status on the commit. Choose a repository where this permanent record is acceptable.

## Cleanup

Run AP-02.
