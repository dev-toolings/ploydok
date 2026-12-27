# Ploydok browser use cases

Each Markdown file describes a task a user can complete in Ploydok and what
they should see after each step. Use Ghostchrome to run the cases in a real
browser against an instance that is already running.

## Categories

| Directory | Coverage |
| --- | --- |
| [Git providers](git-providers/) | Accounts, repository sync, organizations and GitHub Enterprise under `Settings > Git providers > GitHub` |
| [Apps](apps/) | Create an app from a GitHub repository and delete the test app |
| [Deployments](deployments/) | First deployment, GitHub feedback, triggers and webhook deliveries |
| [Previews](previews/) | The `Previews` tab and its settings |
| [Webhooks](webhooks/) | GitHub pushes and pull requests on an instance reachable from the internet |
| [Session](session/) | Staying signed in during a long session |

## Before you start

- The user has already started `make dev`. The API listens on
  `http://localhost:3335` and the web app on `http://localhost:5173`.
  Leave both processes running without restarting them.
- Use `navigate` with `http://localhost:3335/auth/dev-login?next=<path>`
  to sign in locally. Keep `localhost` in the URL so the session cookie works.
- Set the interface to English (`ploydok-locale=en`) to match the labels in the cases.
- Unless a case says otherwise, a GitHub App must already be connected and
  at least one repository must be cached.

## Run a case with Ghostchrome

1. Read the whole case, especially **Side effects** and **Do not**.
2. Follow the steps in order. Check each expected result with a fresh
   `snapshot` or a targeted read.
3. Take a new `snapshot` whenever you navigate, open a dialog or change the page.
   Previous `@n` references can become stale.
4. For a repository or branch, click the button inside the row.
   Use `type` for controlled fields. Avoid setting values through scripts.
5. Get click references from a full-page `snapshot`. A `selector` can change
   the numbering and cause a later `click` to target the wrong element.
6. After `navigate`, wait for the page to respond. On the first visit in
   development, placeholders may remain visible for several seconds.
   Confirm that the controls are ready before reporting an unresponsive button.
7. Record console and network errors from the `snapshot`. Any such error fails
   the case even if the screen looks correct.
8. Complete **Cleanup** even if a step fails.

Wait only as long as each step requires. Skip long-running cases by default.
Their **When to run** section explains when to include them.

For a full run, follow the category order above and the case numbers within
each category. Keep the app from [AP-01](apps/AP-01-create-an-app-from-github.md)
for the deployment cases. Run [AP-02](apps/AP-02-delete-the-test-app.md)
after the last case that needs that app.

## Write a case

Write all use cases in English by default, including filenames, headings,
steps, expected results and cleanup instructions. Use the English labels
from the interface and keep literal commands, routes and identifiers intact.

Create one file per case named `<CAT>-<NN>-<english-topic>.md`.
Use the following sections where applicable.

- **Goal** describes the outcome for the user in one sentence.
- **Prerequisites** lists the starting conditions and any limits on local runs.
- **When to run** explains any long wait or special timing.
- **Steps** pairs each numbered action with its expected result in a table.
- **Success criteria** states what must be true at the end.
- **Side effects** identifies external writes and destructive changes.
- **Do not** specifies actions to avoid.
- **Cleanup** explains how to restore the starting state.

For a regression case, reproduce the defect first and confirm that the case
fails for the intended reason.

## Results

Record each run in `results/<date>-<time>.md`. Git ignores this directory.
Use a table with the case ID, outcome (`passed`, `failed` or `skipped`
with a reason) and observed evidence. List defects below the table and
include the file and line when you know the cause.
