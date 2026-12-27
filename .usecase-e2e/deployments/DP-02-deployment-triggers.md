# DP-02 Configure deployment triggers

## Goal

Choose what a push triggers and verify that each toggle saves immediately.

## Prerequisites

Use an app connected to GitHub. Record the initial state of all four toggles.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | Open the app's `Deployments` tab and scroll to `Triggers`. | The toggles are `Deploy on push`, `Post status on PR`, `Coalesce rapid pushes` and `Deploy on tag`. |
| 2 | `click` `Deploy on tag`. | The toggle turns on, a `Setting updated` toast appears and the `Tag pattern` field shows the example `v* or release-*`. |
| 3 | Reload the page. | The toggle stays on. |
| 4 | `click` `Deploy on tag` again. | The toggle turns off, the `Setting updated` toast appears and `Tag pattern` disappears. |
| 5 | Reload the page. | All four toggles match their original states. |

## Success criteria

- No `Session expired, please sign in again` toast appears.
- Each reload preserves the state shown just before it.

## Side effects

The case changes the app settings and restores their original values.
