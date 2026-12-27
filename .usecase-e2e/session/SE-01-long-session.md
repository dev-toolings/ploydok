# SE-01 Stay signed in beyond the access token lifetime

## Goal

Verify that a session stays active during a workflow that lasts longer than the 10-minute access token lifetime.

## When to run

Run only on request or after changes to sessions, cookies or token refresh. The case requires an 11-minute wait. Mark it as skipped during routine runs.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | Sign in using `dev-login` and note the time. | The page loads. |
| 2 | Stay idle for 11 minutes. | 11 minutes pass without interaction. |
| 3 | Use `navigate` to open an app's server-rendered `Deployments` tab. | The page loads without redirecting to `/login`. |
| 4 | `click` a toggle under `Triggers`, then switch it back. | The `Setting updated` toast appears twice. |
| 5 | Check `GET /me` from the page. | HTTP 200. |

## Success criteria

No `Session expired, please sign in again` toast appears.

## What to watch for

This toast appeared once on 25 December 2026 after API file changes triggered a development server reload during the idle period. The case passed on a second run without a reload. If the toast returns, record whether the API restarted between steps 1 and 4.

## Side effects

This case changes one toggle and restores it.
