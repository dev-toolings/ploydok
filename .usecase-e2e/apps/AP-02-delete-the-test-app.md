# AP-02 Delete the test app

## Goal

Delete the app and its resources after confirming the app by name.

## Prerequisites

Use only the `usecase-e2e-…` app created in AP-01.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | Open the app page, `click` the `Application actions` button at the bottom right, then `Delete app`. | The `Delete this application?` dialog names the app and lists what is erased: containers, images, artifacts and addresses. `Delete` is disabled. |
| 2 | Use `type` to enter the exact app name in the confirmation field. | The button becomes available. |
| 3 | `click` `Delete`. | The browser returns to `/orgs/<org>/apps`. The app shows `Deleting` and `Deletion in progress`. |
| 4 | Reload after one minute. | The app is gone from the list. |

## Side effects

This permanently deletes the test app, its containers and its images.

## Do not

Never run this case on an app whose name does not start with `usecase-e2e-`.
