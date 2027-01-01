# AGENTS.md - Ploydok

This file is the repo-level agent guide for Codex-style coding agents. Keep it focused on durable, repo-specific instructions: how the codebase is organized, which commands are safe, what must be validated, and which invariants must not be broken.

## Scope And Precedence

- This file applies to the whole repository.
- If a deeper `AGENTS.md` exists in a subdirectory, the deeper file takes precedence for files under that subtree.
- Direct user or system instructions override this file.

## Project Deployments

Before connecting GitHub or GitLab, selecting monorepo services, or deploying
and verifying an application project, read [the Ploydok skill](.agents/skills/ploydok/SKILL.md).
Use `./scripts/ploydok-project` from this repository. Claude and Grok link to
the same skill that Codex and other Agent Skills clients read in `.agents/skills`.

## External References (UX And Feature Parity)

Consult these local reference repositories before designing a feature,
reworking the sidebar or deciding a UX pattern:

- `/tmp/dokploy`: Dokploy (Next.js, tRPC, Drizzle, Docker Swarm). Primary
  reference for sidebar, routes, settings and app/database/Compose flows.
- `/tmp/coolify`: Coolify (Laravel, Livewire, PHP). Reference for notifications,
  destinations, sources, teams, backups, browser terminal and S3 storage.

Never copy code across these licenses and stacks. Read for design inspiration.
Credit an adopted idea in the commit/PR (`Inspired by dokploy/<path>`).
If a clone is missing, recreate it with:

```bash
git clone --depth 1 https://github.com/Dokploy/dokploy.git /tmp/dokploy
git clone --depth 1 https://github.com/coollabsio/coolify.git /tmp/coolify
```

## Repository Shape

- Monorepo layout:
  - `apps/web`: TanStack Start + TanStack Router frontend
  - `apps/api`: API server
  - `packages/*`: shared packages
  - `agent/*`: Rust agent / CLI
  - `infra/*`: local infra and deployment helpers
  - `installer/*`: VPS installer and host descriptors
  - `scripts/*`: one-shot tooling and validation scripts
- Frontend tests:
  - unit/light integration tests live in `apps/web/src/tests`
  - Playwright e2e tests live in `apps/web/e2e`
  - Follow the [browser use case guide](.usecase-e2e/README.md) when writing or running scenarios in `.usecase-e2e/`.
- API tests live in `apps/api/tests`, mirroring `apps/api/src`. Helpers live in `apps/api/tests/helpers`.

## Search And Read Workflow

- Prefer `rg` (ripgrep) over `grep` for repo search.
- Useful commands:
  - `rg "pattern" apps/web`
  - `rg --files apps/web/src`
  - `rg -l "pattern" apps/web/src`

## Non-Negotiable Runtime Rules

- Do not start, restart, or kill long-running dev servers.
- Forbidden examples:
  - `make dev`
  - `bun run dev`
  - `bun run build --watch`
  - `nohup ...`
  - killing the API or web dev process
- The user owns long-running processes. If a restart is needed, tell the user which command to run instead of doing it yourself.
- Safe one-shot commands are allowed: typecheck, unit tests, lint, targeted scripts, migrations, `curl` against an already-running service.

## Local Environment Facts

- Reserved local ports:
  - API: `3335`
  - Web: `5173`
  - Caddy: `8181`, `8543`, `2020`
- Agent socket: `/tmp/ploydok/agent.sock`
- Do not touch ports `80`, `443`, or `3000` on this machine.
- Local dev secrets live in `apps/api/.env.local`.
- Do not regenerate local auth secrets unless the user explicitly asks; that invalidates active JWTs/sessions.

## Local Browser Access For Agents

- To open the local app already signed in, send the browser (Ghostchrome
  `navigate`, Playwright `goto`) to
  `http://localhost:3335/auth/dev-login?next=/dashboard`. One call opens a
  session and redirects to `next`, any path of the web app. Add
  `&email=<address>` for another account; the default is the instance admin.
- From a script: `curl -c <jar> -X POST http://localhost:3335/auth/dev-login`.
- Use `localhost`, never `127.0.0.1`: the cookies belong to the host of
  `WEB_ORIGIN`.
- Do not spend a backup code or go through `/setup` just to get a session:
  backup codes are one-shot and `/setup` creates the instance admin.
- The route answers `404` in production and `403` to any peer that is not
  this machine. `No user found` means an empty database: run `make db-seed`.
- Nothing listening on `3335` or `5173`: ask the user to run `make dev`.

## Cloudflare Tests (CLI `cf`)

- Test and check tunnels, DNS and firewall rules with `cf` only: no
  `pvecli cf`, dashboard steps or raw API calls.
- Kevin signs in once, in a browser: `env -u CLOUDFLARE_API_TOKEN cf auth login`.
  `CLOUDFLARE_API_TOKEN` takes priority over that login, so prefix every `cf`
  command with `env -u CLOUDFLARE_API_TOKEN`. Never use another project's profile.
- Set `CLOUDFLARE_ACCOUNT_ID` (several accounts are visible) and pass
  `--zone <domain>` to zone commands. Find a command with
  `cf cli search "<action>"`, without any domain, ID or name in the query.
- Run each write with `--dry-run` first. `cf tunnels config update` replaces
  the whole configuration: read it with `cf tunnels config get` and send back
  every existing route, because `edge-01` also serves other projects.
- `ploydok-hooks.opentoolkit.dev` (production) answers the home network, and
  GitHub on `POST /github/webhook`. This machine is on the allowed network:
  check an outside visitor with `cf request-tracers traces create`.
- On a 403, name the missing right and stop.
- Local development stays on `localhost`, without a public subdomain.

## Auth And SSR Invariants

- Auth cookies:
  - `ploydok_access`: 10 minutes, HttpOnly
  - `ploydok_refresh`: 7 days, HttpOnly
  - `SameSite=Lax`
  - `Secure` only in production
- Refresh flow:
  - frontend auto-retries exactly once on `401` via `/auth/refresh`
  - `/auth/refresh` is exempt from CSRF server-side because it relies on the refresh cookie
- SSR in `apps/web`:
  - `apiFetch` must forward request cookies through `@tanstack/react-start/server`
  - auth decisions in route guards must remain request-scoped in SSR
  - `GET /me` deduplication is allowed on the client, but must not leak across SSR requests
- Route guard semantics:
  - `401` / expired session => auth redirect
  - infra errors (`5xx`, network, malformed response) => surface to error boundaries, not fake-login redirects

## Code Placement And Change Style

- Product fixes must work across repositories and architectures. Never encode an
  example application's name, directory layout or start command as a global
  default. Derive defaults from repository evidence, preserve explicit user
  configuration, and require a choice when several interpretations remain.
- Keep changes local to the subsystem you are modifying.
- Prefer extending existing modules over creating parallel abstractions.
- Do not introduce state management libraries or app-wide context unless there is a clear, demonstrated need.
- For frontend state:
  - prefer local state first
  - use existing query/cache mechanisms before adding new global state
  - use Zustand only if a shared client store is genuinely required
- Remove dead code created by your change. Do not leave behind unused helpers, compatibility shims, or stale tests.

## Typography (mandatory)

- Use locally loaded **Inter Variable** throughout the interface, including
  headings, forms, buttons, navigation, tables, dialogs, and charts.
- Shared font tokens live in `packages/ui/src/styles/globals.css`.
  `font-sans` and `font-heading` must resolve to the same Inter stack.
- Reserve **JetBrains Mono Variable** for code, logs, terminals, secrets, and
  technical identifiers. Ordinary labels, badges, and counters use Inter.
- Do not introduce per-component font stacks or external font CDNs.
- Verify that the font files actually load in the browser.

## Button Loading State (mandatory)

Any button that fires a state-changing request must show an in-button spinner while that request is in flight. A click with no visual feedback is a bug, not a detail.

- Use the shared primitive: `<Button loading={mutation.isPending}>`. `loading` renders the spinner, disables the button, and sets `aria-busy`. Source: `packages/ui/src/components/button.tsx`.
- Applies to: `POST`, `PUT`, `PATCH`, `DELETE`, form submits, and any explicitly user-triggered async action (deploy, sync, revoke, reset, import). Includes actions that end in a redirect: the spinner covers the round trip before the browser navigates.
- Does not apply to: pure navigation (links, tabs, `asChild` anchors), local UI toggles (open a dialog, expand a form), and background refetches the user did not trigger.
- Read-only exception: an explicit "Refresh" button may use `loading={isFetching}`. Automatic polling must never spin a button.
- Do not hand-roll `animate-spin` inside a `Button`. Leave the idle icon in place: the primitive hides every non-spinner icon while loading, so exactly one spinner shows.
- Do not pass `disabled={isPending}` alongside `loading={isPending}`. `loading` already disables. Keep `disabled` for the other reasons only, such as an invalid form.
- Keep or swap the label (`Save` becomes `Saving...`), but never leave the button visually idle.
- `asChild` buttons get no injected spinner (Radix `Slot` accepts a single child). If an anchor-shaped action needs a pending state, render a real `button`.

### Pending state must cover the navigation, not just the mutation

The perceived wait ends when the next page paints, not when the request resolves. A pending flag released at the mutation boundary flashes and is worse than none.

- Use `usePendingAction` (`apps/web/src/lib/hooks/use-pending-action.ts`) for any action that navigates. It floors the pending window at 500ms and lets it run to the end of the navigation: `await run()` does not settle before the floor, so a caller that navigates afterwards inherits the guarantee.
- `keepPendingOnSuccess` for anything that leaves the page (full-page redirect, `router.navigate`): the flag must never fall back to idle before the component unmounts.
- A code path that navigates **without** any mutation still needs a pending state. An early `return` that just routes is the most common source of a dead click.
- An async `onSuccess` callback must be awaited before releasing the pending flag. Firing it with `void` and releasing in `finally` re-enables the button while the app is still working, and lets the user click twice.
- Every client navigation is also covered globally by `NavigationProgress` (`apps/web/src/components/layout/NavigationProgress.tsx`), mounted in `__root.tsx`. It reads `useRouterState({ select: (s) => s.isLoading })`. Do not use `s.isTransitioning`: it exists in the router types but is never set in this build.
- A confirm button inside an `AlertDialog` unmounts with the dialog on click, so its spinner is never seen. Put the pending state on the trigger, which stays on screen.

## i18n (mandatory)

`apps/web` uses i18next for English and French. The `ploydok-locale` cookie selects the language. Catalogs live in `apps/web/src/locales/{en,fr}/*.json`.

- Any **new or changed** user-visible copy (JSX, toasts, aria-labels, placeholders, empty states, nav, command palette) must go through `t()` / `i18n.t()`. Do not leave a hardcoded English or French string in the UI.
- Add the key to **both** `en` and `fr` of the matching namespace in the same change. Identical `{{var}}` interpolations. No empty values.
- Do not translate: env var names, technical tokens (`Dockerfile`, `TOTP`, `OAuth`), raw logs, comments, changelog markdown, unmapped API `error.message`.
- Dialog/Sheet close labels: use the wrappers in `apps/web/src/components/i18n/` (they inject `t("common:close")`). Do not import i18next from `@workspace/ui`.
- After catalog edits, from `apps/web`: `bun test src/lib/i18n/`.

## Validation Commands

- Prefer targeted validation for the area you changed before broader checks.
- Common web commands:
  - `bun test apps/web/src/tests/`
  - `bunx tsc -p apps/web/tsconfig.json --noEmit`
- Common API commands:
  - `bun run test` from `apps/api` (runs `apps/api/tests`, one file per process)
  - `bunx tsc -p apps/api/tsconfig.json --noEmit`
- Monorepo/root commands may exist, but do not run broad expensive suites unless the task warrants it.
- Before any push or PR-style completion, the relevant Definition of Done must be satisfied with real validation, not just inspection.

## Release And Images

- Never push or merge into `main` unless Kevin asks. Every push to `main`
  runs all gates of `release-images.yml`, then publishes signed
  `main-<sha>` and `edge` images. A `v*` tag publishes a release.
- Until the official release, development deployments to Proxmox go through
  Ansible from a clean `main` checkout (see deploy/README.md).
  For VM 237, use `deploy/ansible/pve.yml` by default. Run `--check` first,
  compare the live and target revisions, then let the playbook select the images.
  Keep the release workflows for `main` and `v*` tags intact.
- All four images live at `ghcr.io/dev-toolings/ploydok-{api,web,agent,caddy}`.
  Every image must pass `aquasec/trivy:0.67.2 image --exit-code 1
  --ignore-unfixed --severity CRITICAL`. Do not add vulnerability exclusions.
  Version tags cannot be reused with a different digest.
- Keep API production dependencies free of esbuild; preserve boot migrations.
  API/web/agent runtime stages upgrade OS packages before cleanup.
- Agent compilation in `agent/Dockerfile.prod` uses `$BUILDPLATFORM`, target
  linkers/sysroots and cargo-chef layers compatible with GHA `mode=max`.
  Never reintroduce QEMU-emulated Rust builds. Runtime package setup can still
  require emulation on a single-architecture builder.
- With explicit authorization for local release builds, run
  `scripts/release-local/release.sh --version 0.1.0-rc.local --platform linux/amd64`.
  Default platforms are the CI pair; repeat `--image <component>` to select
  images. Use `--push` only when registry publication is explicitly authorized.
  It requires caller-managed registry login and all scans passing;
  stable versions require `--allow-stable`. See `scripts/release-local/README.md`.
- Keep the pipeline's exit cleanup intact: remove its images, archives, builder
  cache and Trivy cache on success and failure; report disk usage before/after.
  Never prune shared builders/services or unrelated images.
- Private-image hosts need `docker login ghcr.io` with a token restricted to
  `read:packages`, in the root Docker credential context used by installation.
  Never use a broad personal token or print credentials. Publishing credentials
  need package-write access and belong only on the publishing machine.
- Workflow-signed staging installs use `--version=0.1.0-rc.1`, registry login,
  and a reviewed installer checkout at the workflow's exact commit. Bootstrap
  commit refs also require `PLOYDOK_VERSION` and `PLOYDOK_EXPECTED_COMMIT`.
  Local unsigned images additionally require `PLOYDOK_INSTALL_SKIP_COSIGN=1`
  in the root install environment (staging only). Forks set
  `PLOYDOK_IMAGE_REGISTRY` and `PLOYDOK_COSIGN_IDENTITY_REGEXP` explicitly.
- Staging and production x86-64 hosts need AVX2 (Bun): Proxmox VMs use CPU
  type `host` or `x86-64-v3`, never the default `kvm64`.
- Keep the exact commands in README.md aligned with installer code.

## Database Migrations

- Before introducing schema-dependent code, verify the migration exists, is listed in `packages/db/migrations/meta/_journal.json`, and has a strictly newer `when` than migrations already applied in the target local database.
- After adding or changing migrations, run `bun --env-file=apps/api/.env.local run db:migrate` against the local dev database when the task is meant to be testable locally.
- After migration, verify the real database shape, not only TypeScript schema files. Use `information_schema.columns` / `information_schema.tables` or a targeted query against the new columns/tables.
- If a schema object was added in a migration whose journal `when` is older than already-applied migrations, add a new idempotent drift-repair migration instead of editing history that may already be applied elsewhere.
- For API routes that select whole tables, test at least one real query path after migration; missing columns should be caught before handing back UI work.

## Git Workflow (trunk on `main`)

```text
.--------------------------------------.
|     main: only long-lived branch     |
|  Every push: all gates, edge images  |
'--------+--------------------+--------'
         ^                    ^
         | PR or merge        | PR or merge
         |                    |
.--------+--------.  .--------+--------.
|  Feature branch |  |    Fix branch   |
| feat/DEV-n-slug |  |    fix/<slug>   |
'-----------------'  '-----------------'
```

- `main` is the only long-lived branch. Never commit on it directly. CI runs
  on pull requests to `main`, on pushes to `main` and on `v*` tags.
- Start every task from an up-to-date `main`
  (`git fetch origin && git switch main && git pull --ff-only`), then
  create a dedicated branch.
- Branch names, always created from `main`:
  - OpenTrack issue: `<type>/DEV-<n>-<short-slug>`, e.g.
    `fix/DEV-333-backup-schedule`. Reference the issue in the commit body
    (`Refs DEV-333`).
  - Work without an issue: `<type>/<short-slug>`, e.g. `docs/git-workflow`.
  - `<type>` is the Conventional Commit type: `feat`, `fix`, `chore`,
    `docs`, `refactor`, `test`, `perf`, `ci`.
  - Fix a problem found along the way on the current branch and include it
    in the commit of the current change.
- A merge into `main` publishes images, so local validation comes first.
  Before merging a branch into `main`, run the checks for what it touches
  (see Validation Commands). Run API tests one
  file per process (`bun run test` in `apps/api`), `tsc` for api/web,
  `bun run check:spdx`, `bun run scripts/check-migrations.ts`, `cargo test`
  for `agent/`. Report what ran and what did not.
- Integrate with a pull request into `main`, or with
  `git merge --no-ff <branch>` when Kevin asks for a direct merge. Never
  rebase or force-push a shared branch.
- Pushing: a work branch may be pushed once validated and the user asked to
  push. `main` is pushed only when Kevin asks.
- After merge, delete the local and the remote branch. Remove temporary
  worktrees.
- Migrations from two branches: when the target already has the same
  `NNNN` index, renumber the incoming migrations after the target's last
  journal entry with a strictly newer `when`, and keep them idempotent.
  Never renumber migrations already merged into `main`.

## Git And Delivery Rules

- Branches follow the Git Workflow above; do not create branches outside it.
- Do not amend existing commits unless explicitly asked.
- Do not revert unrelated user changes.
- Keep the worktree intentional and easy to review.
- If you used a temporary Claude/Codex worktree under `.claude/worktrees/*` for implementation, remove it once the work is finished and no handoff still depends on it.
- If you are preparing code for handoff, summarize exactly what was validated and what was not.

## Cross-Agent Delegation (Claude, Codex, Grok)

Orca 1.4.224 refuses `orca orchestration` from the SSH host CLI
(`forbidden: ... enable "Allow this host's orca CLI to control Orca"`), and
that setting is not exposed in this version. Until it is, use one of two
channels, and pick them in this order:

- **Live terminal first** (below): run `orca terminal list` before any
  delegation. If a Codex session is open on this repository (cwd
  `/home/kev/lab/tools/ploydok` or one of its worktrees), every Codex task
  goes to that terminal, bounded or not, with the worktree path to work in.
  The user watches it there. If a non-interactive run was started before the
  terminal was noticed, stop it and hand its worktree state to the live
  session.
- **Non-interactive run, fallback only**: when no Codex terminal is open on
  this repository, or when it is busy with a task you must not interrupt.
  A fresh context per run, result on stdout or in a file, scriptable and
  parallel in separate worktrees. Launch it as a background command from a worktree on its own
  branch, with the order in a file:
  - Codex: `codex exec -C <worktree> -s workspace-write -o /tmp/<tag>.md "$(cat /tmp/order.txt)"`
  - Claude: `claude -p "$(cat /tmp/order.txt)" --output-format json --permission-mode acceptEdits` (run from the worktree)
  - Grok: `grok --cwd <worktree> --prompt-file /tmp/order.txt --output-format json --always-approve`

  Each run counts as one worker in the subagent budget (at most 5 at once)
  and must not delegate further: say so in the order.

Live terminal procedure:

1. Find the target: `orca terminal list` (the preview shows the Codex, Claude
   or Grok TUI and its cwd).
2. Once the target is idle, send `/clear` (Codex and Grok both support it;
   check that the context counter drops) so every order starts from a fresh
   context. Write the order to a file, then send it:
   `orca terminal send --terminal <handle> --enter --wait-submit 10 --text "$(cat /tmp/order.txt)"`.
   The order states who sends it and on whose behalf, the ordered tasks, the
   rules (Git Workflow above, validations, no push), the report format, and
   ends by asking for a sentinel line such as `FIN-<TAG>`.
3. Wait in the background:
   `orca terminal wait --terminal <handle> --for tui-idle --timeout-ms <ms>`.
4. Read: `orca terminal read --terminal <handle> --limit 1000` and look for
   the sentinel. The screen history is bounded: ask for a compact final
   report, and ask the agent to re-print a section that got cut.
5. Verify before accepting: read the diffs, rerun the validations, then
   integrate and push yourself. The sender stays the only coordinator.

Rules: one transport per task, never a second prompt into a busy agent
(short notices excepted), and tasks run one after another when agents share
this checkout. Never switch branches in a checkout another agent is working
in: use a worktree under `.claude/worktrees/`. Once Orca exposes the setting,
prefer `orca orchestration` (Run, `dispatch --inject`, `worker_done`).

## What Good Agent Work Looks Like Here

- Search the real code before deciding.
- Respect the auth and SSR invariants above.
- Make small, reviewable patches.
- Fix the failure class, not the reported instance. Before proposing a fix,
  check whether the same cause reaches production (`installer/templates/`,
  `agent/Dockerfile.prod`, readiness in `apps/api/src/observability/`) and
  not only the dev compose. Prefer a durable contract (a readiness probe that
  exercises the real dependency, a typed "not ready" state instead of a
  generic error, a migration, a check script) over a wait, an immediate
  retry, a longer timeout or a lower log level. Those are stopgaps: name them
  as such and ship them with the durable fix.
- Add or update regression tests when fixing logic bugs.
- Prefer precise commands and concrete file references over generic advice.
