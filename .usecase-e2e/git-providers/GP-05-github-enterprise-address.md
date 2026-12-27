# GP-05 Validate the GitHub Enterprise address during App creation

## Goal

Check that users can specify a GitHub Enterprise instance and that Ploydok rejects an address the server must not contact before redirecting to GitHub.

## Prerequisites

Use a fresh instance or the `Git provider` step of `/onboarding` with no registered GitHub App. If an App is already connected, the creation card is hidden. Mark the case as skipped.

## Steps

| # | Action | Expected result |
|---|---|---|
| 1 | Open `/settings/git-providers/github`. | The setup card shows `Connect a GitHub organization`, `Connect my personal account` and `GitHub Enterprise address (optional)` with the hint `Leave empty for github.com.` |
| 2 | Use `type` to enter `http://ghe.example.com`, then `click` `Connect my personal account`. | The message reads `Enter an HTTPS address such as https://github.example.com, with nothing after the host.` The field is marked invalid and the page stays open. |
| 3 | Correct the address to `https://ghe.example.com`. | The error clears as soon as you enter the correction. |
| 4 | Check the layout at 375 px wide (`emulate` `iphone-se`). | The field fits inside the card without horizontal scrolling. |

## Side effects

None as long as you do not confirm creation.

## Do not

Do not click `Connect my personal account` with a valid or empty address. The browser would open GitHub to create a real App.
