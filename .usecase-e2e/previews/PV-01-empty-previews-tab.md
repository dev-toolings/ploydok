# PV-01 Check the empty Previews tab

## Goal

Understand when pull request previews start and why none are visible.

## Prerequisites

Use an app connected to GitHub with no previews.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | Open the app's `Previews` tab. | The page shows `Preview Deployments` and `Automatic deployments for pull requests`. |
| 2 | Read the empty state. | `No preview yet` explains that a pull request from this repository targeting the tracked branch starts a preview. Drafts and pull requests from forks are skipped. |
| 3 | Read the badge. | It shows `Off for this app` while previews are disabled (see PV-02). |

## Success criteria

No text suggests that pull request handling is unimplemented.

## Side effects

None. This case is read-only.
