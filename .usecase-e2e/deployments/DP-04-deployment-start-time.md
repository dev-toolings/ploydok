# DP-04 Show deployment start times in the browser time zone

## Goal

Read the deployment time in the browser's time zone regardless of how the page opens.

## Prerequisites

Use an app with at least one completed deployment. The browser and web server must use different time zones, for example Europe/Paris and UTC.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | Use `navigate` to open `/orgs/<org>/apps/<id>/deployments` with a full server-rendered page load. | The deployments table appears. |
| 2 | Read `Started` in the first row. | The cell shows a date and time. |
| 3 | Read `Intl.DateTimeFormat().resolvedOptions().timeZone` on the page and find the actual deployment time, for example the GitHub status `created_at` in UTC. | You have the browser time zone and a reference timestamp. |
| 4 | Compare the two times. | The displayed time matches the reference timestamp converted to the browser time zone. |
| 5 | Open another app tab, then return to `Deployments` using client-side navigation. | The time matches step 2. |

## Success criteria

Steps 2 and 5 show the same time in the browser's time zone.

## Known issue and fix

On 25 December 2026, server-side `toLocaleString()` displayed UTC in place of the browser's local time. For example, 18:30:10 UTC on that date corresponds to 19:30:10 in Paris. The server now reads the browser time zone from the `ploydok-tz` cookie (`apps/web/src/lib/time-zone.tsx`). On the first visit without a cookie, the page displays UTC and then adjusts the time once.

## Side effects

None. This case is read-only.
