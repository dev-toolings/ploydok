# AP-01 Create an app from a GitHub repository

## Goal

Choose a repository and branch from GitHub, let Ploydok detect the build method, and create the app.

## Prerequisites

Use a buildable repository from the connected account. A `Dockerfile` at the root is enough. Name the app `usecase-e2e-<repo>` so you can find it during cleanup.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | Use `navigate` to open `/orgs/<org>/apps`, then `click` `New app`. | The `New application` dialog shows `Step 1 of 6 · Repo & branch`. |
| 2 | Use `type` to enter the name in `Application name`. | `Internal URL: <name>` appears below the field. |
| 3 | Use `type` to enter the repository name in the field with the accessible name `Search repositories`, then `click` the button in its row. | The repository appears under `GitHub repository`. `Branch` shows `No branch selected`. |
| 4 | `click` `Choose`. | The `Choose a branch` dialog lists every branch with its short commit SHA. |
| 5 | `click` the branch button, then `Choose this branch`. | `Branch` shows the branch and `Current commit: <sha>`. `Continue` becomes available. |
| 6 | Select `Continue`. | Step 2 shows the detected method (such as `Dockerfile`), confidence level, commands and port. |
| 7 | Select `Continue`. | Step 3 shows database options or `no service to link`. |
| 8 | Select `Continue`. | Step 4 lists variables. A Dockerfile `ARG` without a default blocks `Continue` until you enter a value. |
| 9 | Use `type` to enter the required values, then select `Continue`. | Step 5 suggests a public URL. |
| 10 | `click` `Check domain`, wait for `Hostname is available`, then select `Continue`. | Step 6 summarizes the name, repository, branch, stack, variables and plan. |
| 11 | `click` `Create application`. | The dialog closes and the app appears in the list as `Building`. |

## Success criteria

- Step 4 lists every branch, even for repositories with more than 100 branches.
- The summary in wizard step 6 shows the exact repository and branch you selected.

## Side effects

Ploydok reads the repository, branches and files from GitHub. Creating the app starts a build that reports its result on the GitHub commit (DP-01).

## Cleanup

Run AP-02.
