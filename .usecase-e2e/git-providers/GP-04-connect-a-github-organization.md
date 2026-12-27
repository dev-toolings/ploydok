# GP-04 Reject invalid GitHub organization names

## Goal

Check that Ploydok explains malformed or unknown organization names without leaving the page.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | `click` `Connect a GitHub organization`. | The form shows the `GitHub organization` field, `Cancel` and a disabled `Create the App for this organization` button. |
| 2 | Use `type` to enter `../evil`. | The message reads `A GitHub login uses letters, digits and hyphens only, 39 characters at most.` The button stays disabled. |
| 3 | Use `type` to enter a name containing 42 valid characters. | The same message explains the 39-character limit. |
| 4 | Use `type` to enter `ploydok-no-such-org-9z` and wait 2 seconds. | The message reads `No GitHub organization named "ploydok-no-such-org-9z".` The button stays disabled. |
| 5 | `click` `Cancel`. | The form closes. |

## Success criteria

- The URL stays the same throughout. There is no redirect to GitHub.
- The message appears in an `aria-live` region.

## Side effects

Step 4 makes one read-only lookup through the public GitHub API.

## Do not

Do not enter a real organization you own. That enables the button that starts App creation on GitHub.
